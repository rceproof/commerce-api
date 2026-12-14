import request from 'supertest';
import { randomUUID } from 'crypto';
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
    .send({ productId: 2, quantity: 1 }); // 마우스 25000
  const payRes = await request(app)
    .post('/payments')
    .set('Authorization', `Bearer ${token}`)
    .send({ orderId: orderRes.body.order_id });
  return { orderUid: payRes.body.order_uid, amount: payRes.body.amount };
}

describe('POST /payments/confirm (결제 승인 — 토스 목킹)', () => {
  let token: string;

  beforeAll(async () => {
    const u = await createTestUser('payment-confirm@example.com');
    token = u.token;
    await request(app)
      .post('/points/charge')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 500000 }); // 주문 여러 건 결제할 포인트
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
    // 주문 생성에 포인트가 필요해서 충전
    await request(app)
      .post('/points/charge')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 100000 });
  });

  it('GET /orders가 결제완료 여부(paid)를 올바르게 반환한다', async () => {
    // 주문 생성 → 아직 미결제
    const orderRes = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ productId: 2, quantity: 1 });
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

  it('결제 없는 주문은 paid가 false', async () => {
    const orderRes = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ productId: 2, quantity: 1 });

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
    .send({ productId: 2, quantity: 1 }); // 마우스 25000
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
    await request(app)
      .post('/points/charge')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 200000 });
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

afterAll(async () => {
  await pool.end();
});
