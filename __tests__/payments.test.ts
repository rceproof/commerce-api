import request from 'supertest';
import { createHmac, randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

jest.mock('../src/tossClient'); // 토스 호출을 가짜(대역)로 — — 실제 PG 대신 대역으로 테스트
import app from '../src/app';
import pool from '../src/db';
import * as tossClient from '../src/tossClient';

interface OrderRow {
  order_id: number;
  paid: boolean;
}

const mockedConfirm = jest.mocked(tossClient.confirmPayment); // 타입 있는 목 핸들

async function createTestUser(email: string, password = 'password123#') {
  await pool.query('DELETE FROM users WHERE email = $1', [email]);
  const hash = await bcrypt.hash(password, 12);
  const { rows } = await pool.query(
    'INSERT INTO users (email, password) VALUES ($1, $2) RETURNING id',
    [email, hash],
  );
  const token = jwt.sign({ userId: rows[0].id }, process.env.JWT_SECRET!, { expiresIn: '1h' });
  return { userId: rows[0].id, token };
}

// READY 결제 하나 생성 (주문 생성 → 결제 시작) → { orderUid, amount }
async function createReadyPayment(token: string) {
  const orderRes = await request(app)
    .post('/orders')
    .set('Authorization', `Bearer ${token}`)
    .send({ productId: 2, quantity: 1, paymentMethod: 'card' }); // 마우스 25000
  const payRes = await request(app)
    .post('/payments')
    .set('Authorization', `Bearer ${token}`)
    .send({ orderId: orderRes.body.order_id });
  return { orderUid: payRes.body.order_uid, amount: payRes.body.amount };
}

// 토스처럼 서명해서 웹훅 전송
const sendWebhook = (orderUid: string, status: string, secret?: string) => {
  const body = JSON.stringify({
    eventType: 'PAYMENT_STATUS_CHANGED',
    data: { orderId: orderUid, status, paymentKey: `pk-${orderUid}` },
  });
  const sentAt = new Date().toISOString();
  const signature = createHmac('sha256', secret ?? process.env.TOSS_WEBHOOK_SECRET!)
    .update(`${body}:${sentAt}`)
    .digest('base64');
  return request(app)
    .post('/webhooks/toss')
    .set('Content-Type', 'application/json')
    .set('tosspayments-webhook-transmission-time', sentAt)
    .set('tosspayments-webhook-signature', `v1:${signature}`)
    .send(body);
};

describe('POST /payments/confirm (결제 승인 — 토스 목킹)', () => {
  let token: string;

  beforeAll(async () => {
    const u = await createTestUser('payment-confirm@example.com');
    token = u.token;
  });

  beforeEach(() => {
    mockedConfirm.mockReset(); // 각 테스트마다 대역 초기화
  });

  it('토스 승인 성공 → 200 DONE', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    mockedConfirm.mockResolvedValue({ ok: true, data: {} }); // "토스가 승인했다 치고"

    const res = await request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey: randomUUID(), orderId: orderUid, amount });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('DONE');
    expect(mockedConfirm).toHaveBeenCalledTimes(1); // 토스 호출됨
  });

  it('금액 불일치 → 400 (변조 방어, 토스 호출 전 차단)', async () => {
    const { orderUid, amount } = await createReadyPayment(token);

    const res = await request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey: randomUUID(), orderId: orderUid, amount: amount + 1 }); // 변조

    expect(res.status).toBe(400);
    expect(mockedConfirm).not.toHaveBeenCalled(); // 변조는 토스 호출 전에 막힘
  });

  it('이미 승인된 결제 재요청 → 409 (멱등성)', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    mockedConfirm.mockResolvedValue({ ok: true, data: {} });
    const key = randomUUID();

    // 1차 승인 → DONE
    await request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey: key, orderId: orderUid, amount });

    // 2차 재요청 → 409 (토스 재호출 없이 상태에서 차단)
    const res = await request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey: key, orderId: orderUid, amount });

    expect(res.status).toBe(409);
    expect(mockedConfirm).toHaveBeenCalledTimes(1); // 1차만 호출
  });

  it('존재하지 않는 주문 → 404', async () => {
    const res = await request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey: randomUUID(), orderId: randomUUID(), amount: 25000 });

    expect(res.status).toBe(404);
  });

  it('토스 승인 거부 → 502', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    mockedConfirm.mockResolvedValue({ ok: false, message: '승인 거부' }); // "토스가 거부했다 치고"

    const res = await request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey: randomUUID(), orderId: orderUid, amount });

    expect(res.status).toBe(502);
  });
});

describe('GET /orders (결제완료 여부 paid)', () => {
  let token: string;

  beforeAll(async () => {
    const u = await createTestUser('orders-paid@example.com');
    token = u.token;
  });

  it('GET /orders가 결제완료 여부(paid)를 올바르게 반환한다', async () => {
    // 주문 생성 → 아직 미결제
    const orderRes = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ productId: 2, quantity: 1, paymentMethod: 'card' });
    const orderId = orderRes.body.order_id;

    // DONE 결제 1건 직접 삽입 (paid 플래그만 격리 검증)
    await pool.query(
      "INSERT INTO payments (order_id, order_uid, amount, status) VALUES ($1, $2, 25000, 'DONE')",
      [orderId, randomUUID()],
    );

    const res = await request(app).get('/orders?limit=100').set('Authorization', `Bearer ${token}`);

    const found = (res.body.data as OrderRow[]).find((o) => o.order_id === orderId);
    expect(found?.paid).toBe(true); // DONE 결제 있으니 true
  });

  it('결제 없는 카드 주문은 paid가 false', async () => {
    const orderRes = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ productId: 2, quantity: 1, paymentMethod: 'card' });

    const res = await request(app).get('/orders?limit=100').set('Authorization', `Bearer ${token}`);

    const found = (res.body.data as OrderRow[]).find((o) => o.order_id === orderRes.body.order_id);
    expect(found?.paid).toBe(false); // 결제 없으니 false
  });
});

// 같은 주문에 READY 결제 2개 생성 (탭 두 개에서 결제 시작한 상황)
async function createTwoReadyPayments(token: string) {
  const orderRes = await request(app)
    .post('/orders')
    .set('Authorization', `Bearer ${token}`)
    .send({ productId: 2, quantity: 1, paymentMethod: 'card' }); // 마우스 25000
  const orderId: number = orderRes.body.order_id;

  const start = () =>
    request(app).post('/payments').set('Authorization', `Bearer ${token}`).send({ orderId });
  const first = await start();
  const second = await start();

  return {
    orderId,
    amount: first.body.amount as number,
    uids: [first.body.order_uid, second.body.order_uid] as string[],
  };
}

describe('같은 주문의 결제가 2개일 때 이중 승인 방어', () => {
  let token: string;

  const confirm = (orderUid: string, amount: number) =>
    request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey: randomUUID(), orderId: orderUid, amount });

  const countDone = async (orderId: number) => {
    const { rows } = await pool.query(
      "SELECT COUNT(*)::int AS count FROM payments WHERE order_id = $1 AND status = 'DONE'",
      [orderId],
    );
    return rows[0].count as number;
  };

  beforeAll(async () => {
    const u = await createTestUser('payment-double@example.com');
    token = u.token;
  });

  beforeEach(() => {
    mockedConfirm.mockReset();
  });

  it('차례로 승인 → 두 번째는 409, 토스는 1번만 호출', async () => {
    const { orderId, amount, uids } = await createTwoReadyPayments(token);
    mockedConfirm.mockResolvedValue({ ok: true, data: {} });

    const first = await confirm(uids[0], amount);
    const second = await confirm(uids[1], amount);

    expect([first.status, second.status]).toEqual([200, 409]);
    expect(mockedConfirm).toHaveBeenCalledTimes(1);
    expect(await countDone(orderId)).toBe(1);
  });

  it('동시에 승인 → 하나만 성공, 토스는 1번만 호출', async () => {
    const { orderId, amount, uids } = await createTwoReadyPayments(token);
    // 토스 응답을 늦춰 두 요청이 겹치게 만듦
    mockedConfirm.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { ok: true, data: {} };
    });

    const results = await Promise.all(uids.map((uid) => confirm(uid, amount)));

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(mockedConfirm).toHaveBeenCalledTimes(1);
    expect(await countDone(orderId)).toBe(1);
  });

  it('취소된 주문은 결제를 시작할 수 없다 → 409', async () => {
    const { orderId } = await createTwoReadyPayments(token);
    await request(app).delete(`/orders/${orderId}`).set('Authorization', `Bearer ${token}`);

    const res = await request(app)
      .post('/payments')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId });

    expect(res.status).toBe(409);
  });

  it('결제 시작 후 취소된 주문은 승인할 수 없다 → 409, 토스 호출 안 함', async () => {
    const { orderId, amount, uids } = await createTwoReadyPayments(token);
    await request(app).delete(`/orders/${orderId}`).set('Authorization', `Bearer ${token}`);

    const res = await confirm(uids[0], amount);

    expect(res.status).toBe(409);
    expect(mockedConfirm).not.toHaveBeenCalled();
  });

  it('앱을 거치지 않아도 DB가 같은 주문의 두 번째 DONE을 거부한다', async () => {
    const { orderId, uids } = await createTwoReadyPayments(token);
    const markDone = (uid: string) =>
      pool.query("UPDATE payments SET status = 'DONE' WHERE order_uid = $1", [uid]);

    await markDone(uids[0]);

    await expect(markDone(uids[1])).rejects.toMatchObject({
      code: '23505',
      constraint: 'payments_one_done_per_order_idx',
    });
    expect(await countDone(orderId)).toBe(1);
  });

  it('이미 쓴 paymentKey 재사용 → 409, 이메일 중복 메시지가 아님', async () => {
    const first = await createReadyPayment(token);
    const second = await createReadyPayment(token);
    mockedConfirm.mockResolvedValue({ ok: true, data: {} });
    const paymentKey = randomUUID();

    const send = (orderUid: string, amount: number) =>
      request(app)
        .post('/payments/confirm')
        .set('Authorization', `Bearer ${token}`)
        .send({ paymentKey, orderId: orderUid, amount });

    await send(first.orderUid, first.amount);
    const res = await send(second.orderUid, second.amount);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('이미 처리된 요청입니다');
  });
});

describe('토스 승인 결과를 모를 때 (타임아웃·5xx)', () => {
  let token: string;
  const mockedGetPayment = jest.mocked(tossClient.getPayment);
  const unknown = { ok: false as const, unknown: true as const, message: 'TimeoutError' };

  const confirm = (orderUid: string, amount: number, paymentKey: string) =>
    request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey, orderId: orderUid, amount });

  const statusOf = async (orderUid: string) => {
    const { rows } = await pool.query('SELECT status FROM payments WHERE order_uid = $1', [
      orderUid,
    ]);
    return rows[0].status as string;
  };

  beforeAll(async () => {
    const u = await createTestUser('payment-unknown@example.com');
    token = u.token;
  });

  beforeEach(() => {
    mockedConfirm.mockReset();
    mockedGetPayment.mockReset();
  });

  it('조회해보니 승인됨(DONE) → 200 DONE, 실패로 기록하지 않음', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    mockedConfirm.mockResolvedValue(unknown);
    mockedGetPayment.mockResolvedValue({
      ok: true,
      payment: { orderId: orderUid, status: 'DONE', totalAmount: amount },
    });

    const res = await confirm(orderUid, amount, randomUUID());

    expect(res.status).toBe(200);
    expect(await statusOf(orderUid)).toBe('DONE');
  });

  it('조회도 실패 → 503, READY 유지 → 같은 요청 재시도로 승인', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    const paymentKey = randomUUID();
    mockedConfirm.mockResolvedValueOnce(unknown);
    mockedGetPayment.mockResolvedValue({ ok: false, message: 'TimeoutError' });

    const first = await confirm(orderUid, amount, paymentKey);
    expect(first.status).toBe(503);
    expect(await statusOf(orderUid)).toBe('READY');

    mockedConfirm.mockResolvedValueOnce({ ok: true, data: {} });
    const retry = await confirm(orderUid, amount, paymentKey);
    expect(retry.status).toBe(200);
    expect(await statusOf(orderUid)).toBe('DONE');
  });

  it('조회해보니 승인 실패(ABORTED) → 502, FAILED 기록', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    mockedConfirm.mockResolvedValue(unknown);
    mockedGetPayment.mockResolvedValue({
      ok: true,
      payment: { orderId: orderUid, status: 'ABORTED', totalAmount: amount },
    });

    const res = await confirm(orderUid, amount, randomUUID());

    expect(res.status).toBe(502);
    expect(await statusOf(orderUid)).toBe('FAILED');
  });

  it('조회 결과의 금액이 다르면 승인으로 인정하지 않음 → 503, READY 유지', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    mockedConfirm.mockResolvedValue(unknown);
    mockedGetPayment.mockResolvedValue({
      ok: true,
      payment: { orderId: orderUid, status: 'DONE', totalAmount: amount + 1 },
    });

    const res = await confirm(orderUid, amount, randomUUID());

    expect(res.status).toBe(503);
    expect(await statusOf(orderUid)).toBe('READY');
  });
});

describe('POST /webhooks/toss (알림은 신호로만 쓰고, 상태는 토스 조회로 확인)', () => {
  let token: string;
  const mockedGetPayment = jest.mocked(tossClient.getPayment);

  // 토스에 조회하면 나오는 실제 상태
  const tossSays = (orderUid: string, status: string, totalAmount: number) =>
    mockedGetPayment.mockResolvedValue({
      ok: true,
      payment: { orderId: orderUid, status, totalAmount },
    });

  const setStatus = (orderUid: string, status: string) =>
    pool.query('UPDATE payments SET status = $1 WHERE order_uid = $2', [status, orderUid]);

  const find = async (orderUid: string) => {
    const { rows } = await pool.query(
      'SELECT status, payment_key, approved_at FROM payments WHERE order_uid = $1',
      [orderUid],
    );
    return rows[0];
  };

  beforeAll(async () => {
    const u = await createTestUser('payment-webhook@example.com');
    token = u.token;
  });

  beforeEach(() => {
    mockedGetPayment.mockReset();
  });

  it('취소된 뒤 늦게 온 "완료" 알림 → 취소 유지', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    await setStatus(orderUid, 'CANCELED');
    tossSays(orderUid, 'CANCELED', amount);

    const res = await sendWebhook(orderUid, 'DONE');

    expect(res.status).toBe(200);
    expect((await find(orderUid)).status).toBe('CANCELED');
  });

  it('승인 결과를 못 받은 결제의 "완료" 알림 → DONE, 결제 키·승인 시각 기록', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    tossSays(orderUid, 'DONE', amount);

    const res = await sendWebhook(orderUid, 'DONE');

    expect(res.status).toBe(200);
    const payment = await find(orderUid);
    expect(payment.status).toBe('DONE');
    expect(payment.payment_key).toBe(`pk-${orderUid}`);
    expect(payment.approved_at).not.toBeNull();
  });

  it('조회한 금액이 다르면 반영하지 않음', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    tossSays(orderUid, 'DONE', amount + 1);

    const res = await sendWebhook(orderUid, 'DONE');

    expect(res.status).toBe(200);
    expect((await find(orderUid)).status).toBe('READY');
  });

  it('결제 만료(EXPIRED) → FAILED', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    tossSays(orderUid, 'EXPIRED', amount);

    const res = await sendWebhook(orderUid, 'EXPIRED');

    expect(res.status).toBe(200);
    expect((await find(orderUid)).status).toBe('FAILED');
  });

  it('완료된 결제의 취소 → CANCELED', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    await setStatus(orderUid, 'DONE');
    tossSays(orderUid, 'CANCELED', amount);

    const res = await sendWebhook(orderUid, 'CANCELED');

    expect(res.status).toBe(200);
    expect((await find(orderUid)).status).toBe('CANCELED');
  });

  it('토스 조회 실패 → 503(토스가 나중에 다시 보냄), 상태 유지', async () => {
    const { orderUid } = await createReadyPayment(token);
    mockedGetPayment.mockResolvedValue({ ok: false, message: 'TimeoutError' });

    const res = await sendWebhook(orderUid, 'DONE');

    expect(res.status).toBe(503);
    expect((await find(orderUid)).status).toBe('READY');
  });

  it('위조 서명 → 401, 토스 조회도 하지 않음', async () => {
    const { orderUid } = await createReadyPayment(token);

    const res = await sendWebhook(orderUid, 'DONE', 'wrong-secret');

    expect(res.status).toBe(401);
    expect(mockedGetPayment).not.toHaveBeenCalled();
    expect((await find(orderUid)).status).toBe('READY');
  });
});

describe('DELETE /orders/:id (카드로 결제한 주문 취소 → 카드 환불)', () => {
  let token: string;
  let userId: number;
  const mockedCancel = jest.mocked(tossClient.cancelPayment);
  const mockedGetPayment = jest.mocked(tossClient.getPayment);

  // 주문 생성 → 카드 결제까지 완료된 주문
  async function createPaidOrder() {
    const { orderUid, amount } = await createReadyPayment(token);
    const paymentKey = randomUUID();
    mockedConfirm.mockResolvedValueOnce({ ok: true, data: {} });
    await request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey, orderId: orderUid, amount });
    const { rows } = await pool.query('SELECT order_id FROM payments WHERE order_uid = $1', [
      orderUid,
    ]);
    return { orderId: rows[0].order_id as number, orderUid, amount, paymentKey };
  }

  const cancelOrder = (orderId: number) =>
    request(app).delete(`/orders/${orderId}`).set('Authorization', `Bearer ${token}`);

  const getPoints = async () => {
    const { rows } = await pool.query('SELECT points FROM users WHERE id = $1', [userId]);
    return rows[0].points as number;
  };

  const statusOf = async (orderId: number) => {
    const { rows } = await pool.query(
      `SELECT o.status AS "order", p.status AS payment
         FROM orders o JOIN payments p ON p.order_id = o.order_id
        WHERE o.order_id = $1`,
      [orderId],
    );
    return rows[0];
  };

  beforeAll(async () => {
    const u = await createTestUser('payment-refund@example.com');
    token = u.token;
    userId = u.userId;
    await pool.query('UPDATE users SET points = 300000 WHERE id = $1', [userId]);
  });

  beforeEach(() => {
    mockedConfirm.mockReset();
    mockedCancel.mockReset();
    mockedGetPayment.mockReset();
  });

  it('토스에 취소를 요청하고 결제·주문 취소 (포인트는 안 냈으니 그대로)', async () => {
    const { orderId, amount, paymentKey } = await createPaidOrder();
    const before = await getPoints();
    mockedCancel.mockResolvedValue({ ok: true });

    const res = await cancelOrder(orderId);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ refunded: 0, cardRefunded: amount });
    expect(mockedCancel).toHaveBeenCalledTimes(1);
    expect(mockedCancel.mock.calls[0][0]).toBe(paymentKey);
    expect(await statusOf(orderId)).toEqual({ order: 'cancelled', payment: 'CANCELED' });
    expect(await getPoints()).toBe(before);
  });

  it('포인트 주문은 포인트만 돌려주고 토스를 호출하지 않음', async () => {
    const before = await getPoints();
    const order = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ productId: 2, quantity: 1, paymentMethod: 'point' });

    const res = await cancelOrder(order.body.order_id);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ refunded: 25000, cardRefunded: 0 });
    expect(await getPoints()).toBe(before);
    expect(mockedCancel).not.toHaveBeenCalled();
  });

  it('토스가 취소를 거절 → 502, 주문·결제·포인트 그대로', async () => {
    const { orderId, orderUid, amount } = await createPaidOrder();
    const before = await getPoints();
    mockedCancel.mockResolvedValue({
      ok: false,
      message: '취소 할 수 없는 결제 입니다.',
      reason: 'NOT_CANCELABLE_PAYMENT',
    });
    mockedGetPayment.mockResolvedValue({
      ok: true,
      payment: { orderId: orderUid, status: 'DONE', totalAmount: amount },
    });

    const res = await cancelOrder(orderId);

    expect(res.status).toBe(502);
    expect(await statusOf(orderId)).toEqual({ order: 'active', payment: 'DONE' });
    expect(await getPoints()).toBe(before);
  });

  it('취소 응답을 못 받았지만 조회해보니 취소됨 → 주문도 취소', async () => {
    const { orderId, orderUid, amount } = await createPaidOrder();
    mockedCancel.mockResolvedValue({ ok: false, reason: 'TimeoutError' });
    mockedGetPayment.mockResolvedValue({
      ok: true,
      payment: { orderId: orderUid, status: 'CANCELED', totalAmount: amount },
    });

    const res = await cancelOrder(orderId);

    expect(res.status).toBe(200);
    expect(await statusOf(orderId)).toEqual({ order: 'cancelled', payment: 'CANCELED' });
  });

  it('취소도 조회도 실패 → 503, 그대로 유지 → 재시도하면 취소', async () => {
    const { orderId } = await createPaidOrder();
    mockedCancel.mockResolvedValueOnce({ ok: false, reason: 'TimeoutError' });
    mockedGetPayment.mockResolvedValue({ ok: false, message: 'TimeoutError' });

    expect((await cancelOrder(orderId)).status).toBe(503);
    expect(await statusOf(orderId)).toEqual({ order: 'active', payment: 'DONE' });

    mockedCancel.mockResolvedValueOnce({ ok: true });
    expect((await cancelOrder(orderId)).status).toBe(200);
    expect(await statusOf(orderId)).toEqual({ order: 'cancelled', payment: 'CANCELED' });
  });

  it('포인트와 카드를 둘 다 냈던 옛 주문을 동시에 두 번 취소 → 각각 한 번씩만 환불', async () => {
    const { orderId, amount } = await createPaidOrder();
    await pool.query("UPDATE orders SET payment_method = 'point' WHERE order_id = $1", [orderId]);
    const before = await getPoints();
    mockedCancel.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100)); // 토스 응답 지연
      return { ok: true };
    });

    const results = await Promise.all([cancelOrder(orderId), cancelOrder(orderId)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(mockedCancel).toHaveBeenCalledTimes(1);
    expect(await getPoints()).toBe(before + amount);
  });

  // 승인 요청 후 응답도 조회도 실패해 READY로 남은 주문
  async function createUnknownOrder() {
    const { orderUid, amount } = await createReadyPayment(token);
    mockedConfirm.mockResolvedValueOnce({ ok: false, unknown: true, message: 'TimeoutError' });
    mockedGetPayment.mockResolvedValueOnce({ ok: false, message: 'TimeoutError' });
    const res = await request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey: randomUUID(), orderId: orderUid, amount });
    expect(res.status).toBe(503);
    const { rows } = await pool.query('SELECT order_id FROM payments WHERE order_uid = $1', [
      orderUid,
    ]);
    return { orderId: rows[0].order_id as number, orderUid, amount };
  }

  it('승인 결과를 모르는 주문 취소 → 조회해보니 승인됨 → 카드 환불', async () => {
    const { orderId, orderUid, amount } = await createUnknownOrder();
    mockedGetPayment.mockResolvedValue({
      ok: true,
      payment: { orderId: orderUid, status: 'DONE', totalAmount: amount },
    });
    mockedCancel.mockResolvedValue({ ok: true });

    const res = await cancelOrder(orderId);

    expect(res.status).toBe(200);
    expect(res.body.cardRefunded).toBe(amount);
    expect(mockedCancel).toHaveBeenCalledTimes(1);
    expect(await statusOf(orderId)).toEqual({ order: 'cancelled', payment: 'CANCELED' });
  });

  it('승인 결과를 모르는 주문 취소 → 승인 안 됨(만료) → 환불 없이 취소', async () => {
    const { orderId, orderUid, amount } = await createUnknownOrder();
    mockedGetPayment.mockResolvedValue({
      ok: true,
      payment: { orderId: orderUid, status: 'EXPIRED', totalAmount: amount },
    });

    const res = await cancelOrder(orderId);

    expect(res.status).toBe(200);
    expect(res.body.cardRefunded).toBe(0);
    expect(mockedCancel).not.toHaveBeenCalled();
  });

  it('승인 결과를 모르는 주문 취소 → 아직 승인 처리 중 → 503, 주문 유지', async () => {
    const { orderId, orderUid, amount } = await createUnknownOrder();
    mockedGetPayment.mockResolvedValue({
      ok: true,
      payment: { orderId: orderUid, status: 'IN_PROGRESS', totalAmount: amount },
    });

    expect((await cancelOrder(orderId)).status).toBe(503);
    expect(await statusOf(orderId)).toEqual({ order: 'active', payment: 'READY' });
  });
});

describe('POST /orders (결제 수단은 포인트와 카드 중 하나)', () => {
  let token: string;
  let userId: number;

  const createOrder = (paymentMethod?: unknown) =>
    request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ productId: 2, quantity: 1, paymentMethod });

  const setPoints = (points: number) =>
    pool.query('UPDATE users SET points = $1 WHERE id = $2', [points, userId]);

  const getPoints = async () => {
    const { rows } = await pool.query('SELECT points FROM users WHERE id = $1', [userId]);
    return rows[0].points as number;
  };

  const isPaid = async (orderId: number) => {
    const res = await request(app).get('/orders?limit=100').set('Authorization', `Bearer ${token}`);
    return (res.body.data as OrderRow[]).find((o) => o.order_id === orderId)?.paid;
  };

  beforeAll(async () => {
    const u = await createTestUser('order-method@example.com');
    token = u.token;
    userId = u.userId;
  });

  beforeEach(() => {
    mockedConfirm.mockReset();
  });

  it('포인트가 0이어도 카드 주문은 가능, 카드로 결제하기 전엔 미결제', async () => {
    await setPoints(0);

    const res = await createOrder('card');

    expect(res.status).toBe(201);
    expect(res.body.payment_method).toBe('card');
    expect(await getPoints()).toBe(0);
    expect(await isPaid(res.body.order_id)).toBe(false);
  });

  it('포인트가 부족하면 포인트 주문은 400', async () => {
    await setPoints(24999); // 마우스 25000

    const res = await createOrder('point');

    expect(res.status).toBe(400);
    expect(await getPoints()).toBe(24999);
  });

  it('포인트 주문은 바로 결제 완료, 카드로 또 결제할 수 없음 → 409', async () => {
    await setPoints(25000);
    const order = await createOrder('point');
    expect(await getPoints()).toBe(0);
    expect(await isPaid(order.body.order_id)).toBe(true);

    const res = await request(app)
      .post('/payments')
      .set('Authorization', `Bearer ${token}`)
      .send({ orderId: order.body.order_id });

    expect(res.status).toBe(409);
  });

  it('이미 시작된 카드 결제라도 포인트 주문이면 승인하지 않음 → 409, 토스 호출 안 함', async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    await pool.query(
      `UPDATE orders SET payment_method = 'point'
        WHERE order_id = (SELECT order_id FROM payments WHERE order_uid = $1)`,
      [orderUid],
    );

    const res = await request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey: randomUUID(), orderId: orderUid, amount });

    expect(res.status).toBe(409);
    expect(mockedConfirm).not.toHaveBeenCalled();
  });

  it.each([['cash'], [['card']], [1]])('잘못된 결제 수단 %j → 400', async (paymentMethod) => {
    expect((await createOrder(paymentMethod)).status).toBe(400);
  });
});

describe('POST /orders/:id/point-payment (미결제 주문을 포인트로 결제)', () => {
  const mockedLookup = jest.mocked(tossClient.getPayment);
  let token: string;
  let userId: number;

  const payWithPoints = (orderId: number, as = token) =>
    request(app).post(`/orders/${orderId}/point-payment`).set('Authorization', `Bearer ${as}`);

  const confirm = (orderUid: string, amount: number) =>
    request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ paymentKey: randomUUID(), orderId: orderUid, amount });

  const setPoints = (points: number) =>
    pool.query('UPDATE users SET points = $1 WHERE id = $2', [points, userId]);

  const getPoints = async () => {
    const { rows } = await pool.query('SELECT points FROM users WHERE id = $1', [userId]);
    return rows[0].points as number;
  };

  const getMethod = async (orderId: number) => {
    const { rows } = await pool.query('SELECT payment_method FROM orders WHERE order_id = $1', [
      orderId,
    ]);
    return rows[0].payment_method as string;
  };

  // 미결제 주문 + 시작만 해둔 카드 결제 (마우스 25000)
  const createUnpaid = async () => {
    const { orderUid, amount } = await createReadyPayment(token);
    const { rows } = await pool.query('SELECT order_id FROM payments WHERE order_uid = $1', [
      orderUid,
    ]);
    return { orderId: rows[0].order_id as number, orderUid, amount };
  };

  beforeAll(async () => {
    const u = await createTestUser('point-payment@example.com');
    token = u.token;
    userId = u.userId;
  });

  beforeEach(() => {
    mockedConfirm.mockReset();
    mockedLookup.mockReset();
  });

  it('포인트 차감 + 결제 완료, 먼저 시작해둔 카드 결제는 승인 안 됨 → 409', async () => {
    const { orderId, orderUid, amount } = await createUnpaid();
    await setPoints(30000);

    const res = await payWithPoints(orderId);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ paid: 25000, points: 5000 });
    expect(await getPoints()).toBe(5000);
    expect(await getMethod(orderId)).toBe('point');
    expect((await confirm(orderUid, amount)).status).toBe(409);
    expect(mockedConfirm).not.toHaveBeenCalled();
  });

  it('포인트 부족 → 400, 포인트·주문 그대로', async () => {
    const { orderId } = await createUnpaid();
    await setPoints(24999);

    expect((await payWithPoints(orderId)).status).toBe(400);
    expect(await getPoints()).toBe(24999);
    expect(await getMethod(orderId)).toBe('card');
  });

  it('동시에 두 번 결제 → 한 번만 차감', async () => {
    const { orderId } = await createUnpaid();
    await setPoints(100000);

    const results = await Promise.all([payWithPoints(orderId), payWithPoints(orderId)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await getPoints()).toBe(75000);
  });

  it('카드 승인과 포인트 결제가 동시에 → 하나로만 결제', async () => {
    const { orderId, orderUid, amount } = await createUnpaid();
    await setPoints(25000);
    mockedConfirm.mockResolvedValue({ ok: true, data: {} });

    const [card, point] = await Promise.all([confirm(orderUid, amount), payWithPoints(orderId)]);

    expect([card.status, point.status].sort()).toEqual([200, 409]);
    expect(await getPoints()).toBe(point.status === 200 ? 0 : 25000);
    expect(mockedConfirm).toHaveBeenCalledTimes(card.status === 200 ? 1 : 0);
  });

  it('이미 카드로 결제한 주문 → 409, 포인트 그대로', async () => {
    const { orderId, orderUid, amount } = await createUnpaid();
    await setPoints(25000);
    mockedConfirm.mockResolvedValue({ ok: true, data: {} });
    await confirm(orderUid, amount);

    expect((await payWithPoints(orderId)).status).toBe(409);
    expect(await getPoints()).toBe(25000);
  });

  it('카드 승인 결과를 모르는 주문 → 조회 실패면 503, 승인됐으면 409, 만료됐으면 포인트 결제 가능', async () => {
    const { orderId, orderUid, amount } = await createUnpaid();
    await setPoints(25000);
    mockedConfirm.mockResolvedValue({ ok: false, unknown: true, message: 'TimeoutError' });
    mockedLookup.mockResolvedValue({ ok: false, message: 'TimeoutError' });
    await confirm(orderUid, amount); // 결과 불명 → 결제 키만 저장

    expect((await payWithPoints(orderId)).status).toBe(503);

    const payment = { orderId: orderUid, totalAmount: amount };
    mockedLookup.mockResolvedValue({ ok: true, payment: { ...payment, status: 'DONE' } });
    expect((await payWithPoints(orderId)).status).toBe(409);
    expect(await getPoints()).toBe(25000);

    mockedLookup.mockResolvedValue({ ok: true, payment: { ...payment, status: 'EXPIRED' } });
    expect((await payWithPoints(orderId)).status).toBe(200);
    expect(await getPoints()).toBe(0);
  });

  it('남의 주문·취소된 주문 → 404', async () => {
    const { orderId } = await createUnpaid();
    const other = await createTestUser('point-payment-other@example.com');
    expect((await payWithPoints(orderId, other.token)).status).toBe(404);

    await request(app).delete(`/orders/${orderId}`).set('Authorization', `Bearer ${token}`);
    expect((await payWithPoints(orderId)).status).toBe(404);
  });
});

describe('포인트 카드 충전 (승인된 뒤에만, 한 번만 지급)', () => {
  const mockedLookup = jest.mocked(tossClient.getPayment);
  let token: string;
  let userId: number;

  const startCharge = async (amount: number) => {
    const res = await request(app)
      .post('/points/charge')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount });
    return res.body.order_uid as string;
  };

  const confirm = (orderUid: string, amount: number, as = token) =>
    request(app)
      .post('/payments/confirm')
      .set('Authorization', `Bearer ${as}`)
      .send({ paymentKey: `pk-${orderUid}`, orderId: orderUid, amount });

  const setPoints = (points: number) =>
    pool.query('UPDATE users SET points = $1 WHERE id = $2', [points, userId]);

  const getPoints = async () => {
    const { rows } = await pool.query('SELECT points FROM users WHERE id = $1', [userId]);
    return rows[0].points as number;
  };

  const statusOf = async (orderUid: string) => {
    const { rows } = await pool.query('SELECT status FROM payments WHERE order_uid = $1', [
      orderUid,
    ]);
    return rows[0].status as string;
  };

  const tossSays = (orderUid: string, status: string, totalAmount: number) =>
    mockedLookup.mockResolvedValue({
      ok: true,
      payment: { orderId: orderUid, status, totalAmount },
    });

  beforeAll(async () => {
    const u = await createTestUser('point-charge@example.com');
    token = u.token;
    userId = u.userId;
  });

  beforeEach(async () => {
    mockedConfirm.mockReset();
    mockedLookup.mockReset();
    await setPoints(0);
  });

  it('시작만 하면 그대로, 승인되면 결제한 만큼 지급', async () => {
    const uid = await startCharge(50000);
    expect(await getPoints()).toBe(0);
    mockedConfirm.mockResolvedValue({ ok: true, data: {} });

    const res = await confirm(uid, 50000);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'DONE', amount: 50000, points: 50000 });
    expect(await getPoints()).toBe(50000);
  });

  it('같은 승인 요청이 동시에 두 번 → 한 번만 지급, 토스도 1번만 호출', async () => {
    const uid = await startCharge(50000);
    mockedConfirm.mockResolvedValue({ ok: true, data: {} });

    const results = await Promise.all([confirm(uid, 50000), confirm(uid, 50000)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await getPoints()).toBe(50000);
    expect(mockedConfirm).toHaveBeenCalledTimes(1);
  });

  it('토스가 거절 → 502, 포인트 없음', async () => {
    const uid = await startCharge(50000);
    mockedConfirm.mockResolvedValue({ ok: false, message: '한도 초과' });

    expect((await confirm(uid, 50000)).status).toBe(502);
    expect(await statusOf(uid)).toBe('FAILED');
    expect(await getPoints()).toBe(0);
  });

  it('금액을 바꿔 승인 요청 → 400, 남의 충전 → 404 (토스 호출 안 함)', async () => {
    const uid = await startCharge(1000);
    const other = await createTestUser('point-charge-other@example.com');

    expect((await confirm(uid, 1000000)).status).toBe(400);
    expect((await confirm(uid, 1000, other.token)).status).toBe(404);
    expect(mockedConfirm).not.toHaveBeenCalled();
    expect(await getPoints()).toBe(0);
  });

  it('충전 2건을 동시에 승인해 합계가 한도를 넘음 → 하나만 성공, 나머지는 카드 승인 전에 409', async () => {
    const first = await startCharge(1500000);
    const second = await startCharge(1500000);
    mockedConfirm.mockResolvedValue({ ok: true, data: {} });

    const results = await Promise.all([confirm(first, 1500000), confirm(second, 1500000)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await getPoints()).toBe(1500000);
    expect(mockedConfirm).toHaveBeenCalledTimes(1); // 거부된 쪽은 카드값이 나가지 않음
  });

  it('승인 응답을 못 받아도 웹훅으로 지급, 웹훅이 또 와도 한 번만', async () => {
    const uid = await startCharge(50000);
    mockedConfirm.mockResolvedValue({ ok: false, unknown: true, message: 'TimeoutError' });
    mockedLookup.mockResolvedValue({ ok: false, message: 'TimeoutError' });
    expect((await confirm(uid, 50000)).status).toBe(503);
    expect(await getPoints()).toBe(0);

    tossSays(uid, 'DONE', 50000);
    await sendWebhook(uid, 'DONE');
    expect(await statusOf(uid)).toBe('DONE');
    expect(await getPoints()).toBe(50000);

    await sendWebhook(uid, 'DONE');
    expect((await confirm(uid, 50000)).status).toBe(409);
    expect(await getPoints()).toBe(50000);
  });

  it('승인 처리 중에 웹훅이 먼저 도착해도 한 번만 지급', async () => {
    const uid = await startCharge(50000);
    tossSays(uid, 'DONE', 50000);
    let webhook: Promise<unknown> | undefined;
    mockedConfirm.mockImplementation(async () => {
      webhook = sendWebhook(uid, 'DONE').then((r) => r.status); // 토스 승인 직후 웹훅 도착
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { ok: true, data: {} };
    });

    const res = await confirm(uid, 50000);

    expect(res.status).toBe(200);
    expect(await webhook).toBe(200);
    expect(await getPoints()).toBe(50000);
  });
});

describe('tossClient (fetch 대역으로 실제 모듈 검증)', () => {
  const real = jest.requireActual<typeof tossClient>('../src/tossClient');
  const params = { paymentKey: 'pk_test', orderId: 'order-uid-1', amount: 25000 };
  const jsonResponse = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status });
  let fetchSpy: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('승인 요청에 주문별 멱등키와 타임아웃을 붙인다', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(200, { status: 'DONE' }));

    await real.confirmPayment(params);

    const init = fetchSpy.mock.calls[0][1]!;
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('confirm-order-uid-1');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('타임아웃·네트워크 오류 → 결과 불명', async () => {
    fetchSpy.mockRejectedValue(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));

    expect(await real.confirmPayment(params)).toEqual({
      ok: false,
      unknown: true,
      message: 'TimeoutError',
    });
  });

  it('5xx·이미 처리된 결제 → 결과 불명, 카드 거절 같은 4xx → 거절', async () => {
    fetchSpy
      .mockResolvedValueOnce(jsonResponse(500, { code: 'FAILED_INTERNAL_SYSTEM_PROCESSING' }))
      .mockResolvedValueOnce(jsonResponse(400, { code: 'ALREADY_PROCESSED_PAYMENT' }))
      .mockResolvedValueOnce(
        jsonResponse(403, { code: 'REJECT_CARD_COMPANY', message: '카드사 거절' }),
      );

    expect(await real.confirmPayment(params)).toMatchObject({ ok: false, unknown: true });
    expect(await real.confirmPayment(params)).toMatchObject({ ok: false, unknown: true });
    expect(await real.confirmPayment(params)).toEqual({ ok: false, message: '카드사 거절' });
  });

  it('취소는 금액 없이 보내 전액 취소, 실패하면 사유와 코드를 돌려줌', async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(200, { status: 'CANCELED' })).mockResolvedValueOnce(
      jsonResponse(400, {
        code: 'ALREADY_CANCELED_PAYMENT',
        message: '이미 취소된 결제 입니다.',
      }),
    );

    expect(await real.cancelPayment('pk_test', '고객 주문 취소')).toEqual({ ok: true });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://api.tosspayments.com/v1/payments/pk_test/cancel');
    expect(JSON.parse(init!.body as string)).toEqual({ cancelReason: '고객 주문 취소' });

    expect(await real.cancelPayment('pk_test', '고객 주문 취소')).toEqual({
      ok: false,
      message: '이미 취소된 결제 입니다.',
      reason: 'ALREADY_CANCELED_PAYMENT',
    });
  });
});

afterAll(async () => {
  await pool.end();
});
