import { randomUUID } from 'crypto';
import pool from '../db';
import logger from '../logger';
import * as tossClient from '../tossClient';
import { verifyWebhookSignature } from '../tossWebhook';
import * as orderRepository from '../repositories/order.repository';
import * as paymentRepository from '../repositories/payment.repository';
import * as pointRepository from '../repositories/point.repository';
import { assertWithinLimit } from './point.service';
import {
  NotFoundError,
  ConflictError,
  BadRequestError,
  PaymentGatewayError,
  PaymentPendingError,
} from '../errors/AppError';

// 결제 시작 — 서버의 orders.total로만 금액 결정, order_uid 발급
export async function startPayment(userId: number, orderId: number) {
  const order = await paymentRepository.findOrderForPayment(orderId, userId);
  if (!order) {
    throw new NotFoundError('주문을 찾을 수 없습니다');
  }
  if (order.status !== 'active') {
    throw new ConflictError('취소된 주문은 결제할 수 없습니다');
  }
  if (order.payment_method !== 'card') {
    throw new ConflictError('포인트로 이미 결제한 주문입니다');
  }
  if (await paymentRepository.hasDonePayment(orderId)) {
    throw new ConflictError('이미 결제가 완료된 주문입니다');
  }
  const orderUid = randomUUID();
  return paymentRepository.createReady(orderId, orderUid, order.total);
}

interface ConfirmInput {
  paymentKey: string;
  orderId: string; // 토스 orderId = payments.order_uid
  amount: number | string;
}

// 결제 승인(주문 결제·포인트 충전 공용) — 금액 대조 + 멱등성 + 토스 최종 승인을 한 트랜잭션으로
export async function confirmPayment(userId: number, input: ConfirmInput) {
  const { paymentKey, orderId, amount } = input;
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query('BEGIN');

    // 주문 행 먼저 잠금 (같은 주문의 다른 결제·주문 취소와 직렬화). 포인트 충전이면 주문이 없음
    const order = await paymentRepository.lockOrderByPaymentUid(client, orderId, userId);

    // 결제 행 잠금 (중복 승인 직렬화)
    const payment = order
      ? await paymentRepository.lockPaymentByUid(client, orderId, userId)
      : await paymentRepository.lockChargeByUid(client, orderId, userId);
    if (!payment) {
      throw new NotFoundError('결제 정보를 찾을 수 없습니다');
    }
    // 멱등성: 이미 READY가 아니면 토스 재호출 없이 종료
    if (payment.status !== 'READY') {
      throw new ConflictError('이미 처리된 결제입니다');
    }
    if (order) {
      // 결제 시작 후 취소된 주문이면 거부
      if (order.status !== 'active') {
        throw new ConflictError('취소된 주문은 결제할 수 없습니다');
      }
      // 포인트 주문은 카드로 또 결제하지 않음 (한 주문에 결제 수단 하나)
      if (order.payment_method !== 'card') {
        throw new ConflictError('포인트로 이미 결제한 주문입니다');
      }
      // 같은 주문의 다른 결제가 이미 완료됐으면 거부 (토스 호출 전에 차단)
      if (await paymentRepository.hasDonePayment(order.order_id, client)) {
        throw new ConflictError('이미 결제가 완료된 주문입니다');
      }
    } else {
      // 충전 시작 후 잔액이 늘었을 수 있음 → 카드 승인 전에 보유 한도 재확인
      // 유저 행을 잠가 충전 2건이 동시에 승인돼도 합계가 한도를 넘지 않음
      const points = await orderRepository.lockUserPoints(client, userId);
      if (points === null) {
        throw new NotFoundError('사용자를 찾을 수 없습니다');
      }
      assertWithinLimit(points, payment.amount);
    }
    // 금액 대조 (위변조 방어): 클라 금액 ≠ 서버 저장 금액 → 거부 (토스 호출 안 함)
    if (Number(amount) !== payment.amount) {
      throw new BadRequestError('결제 금액이 일치하지 않습니다');
    }

    // 토스 최종 승인 (server-to-server). 클라값 아닌 DB 금액으로 승인
    const tossResult = await tossClient.confirmPayment({
      paymentKey,
      orderId,
      amount: payment.amount,
    });

    // 결과 불명(타임아웃·5xx 등) → 실패로 단정하지 않고 토스 결제 조회로 실제 상태 확인
    let approved = tossResult.ok;
    if (!tossResult.ok && tossResult.unknown) {
      logger.warn({ orderId, reason: tossResult.message }, '토스 승인 결과 불명 → 결제 조회');
      const lookup = await tossClient.getPayment(paymentKey);
      // 주문번호·금액까지 일치해야 이 결제의 승인으로 인정
      const matches =
        lookup.ok &&
        lookup.payment.orderId === orderId &&
        lookup.payment.totalAmount === payment.amount;
      if (matches && lookup.payment.status === 'DONE') {
        approved = true;
      } else if (!(matches && ['ABORTED', 'EXPIRED'].includes(lookup.payment.status))) {
        // 여전히 모름 → READY 유지, 같은 요청으로 재시도하면 같은 멱등키로 다시 확인
        // 결제 키는 저장해 둠 → 재시도하지 않고 주문을 취소해도 실제 승인 여부를 확인해 환불
        if (!lookup.ok || matches) {
          await paymentRepository.savePaymentKey(client, payment.id, paymentKey);
          await client.query('COMMIT');
          committed = true;
        }
        throw new PaymentPendingError();
      }
    }

    if (!approved) {
      // 토스 거부(또는 조회 결과 승인 실패·만료) → 실패로 기록하고 커밋 후 502 (커밋했으니 롤백 안 함)
      await paymentRepository.markFailed(client, payment.id);
      await client.query('COMMIT');
      committed = true;
      throw new PaymentGatewayError(tossResult.ok ? undefined : tossResult.message);
    }

    // 승인 성공 → DONE + 멱등성 키 + 승인 시각
    await paymentRepository.markDone(client, payment.id, paymentKey);
    // 포인트 충전이면 같은 트랜잭션에서 지급 (DONE 기록과 지급이 항상 함께 저장됨)
    const points = order
      ? undefined
      : await pointRepository.addPoints(client, userId, payment.amount);
    await client.query('COMMIT');
    committed = true;

    return { status: 'DONE', orderId, amount: payment.amount, points }; // points = 충전 후 잔액
  } catch (err) {
    if (!committed) await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// 토스 상태 → 우리 상태 + 바꿔도 되는 현재 상태. 취소(CANCELED)에서 되돌아가는 길은 없음
const WEBHOOK_TRANSITIONS: Record<string, { to: string; from: string[] }> = {
  DONE: { to: 'DONE', from: ['READY'] },
  CANCELED: { to: 'CANCELED', from: ['READY', 'DONE'] },
  ABORTED: { to: 'FAILED', from: ['READY'] }, // 승인 실패
  EXPIRED: { to: 'FAILED', from: ['READY'] }, // 결제 유효 시간 만료
};

// 웹훅으로 확인한 상태 반영. READY → DONE으로 바뀐 충전 결제는 같은 트랜잭션에서 포인트 지급
// 승인 처리(confirmPayment)가 먼저 DONE으로 바꿨으면 변경되지 않으므로 포인트는 한 번만 지급됨
async function applyStatus(orderUid: string, from: string[], to: string, paymentKey: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      const changed = await paymentRepository.changeStatus(client, orderUid, from, to, paymentKey);
      if (changed?.charge_user_id && to === 'DONE') {
        await pointRepository.addPoints(client, changed.charge_user_id, changed.amount);
      }
      await client.query('COMMIT');
      return changed;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    client.release();
  }
}

// 토스 웹훅 — 알림은 "확인해보라"는 신호로만 쓰고, 실제 상태는 토스에 조회해서 반영
// (늦게 오거나 순서가 바뀐 알림이 현재 상태를 덮어쓰지 않도록). 서명 유효 여부 반환(false=401)
export async function handleTossWebhook(
  rawBody: Buffer,
  headers: { signature?: string; transmissionTime?: string },
  body: { eventType?: string; data?: { orderId?: string; paymentKey?: string } },
): Promise<boolean> {
  // ① 서명 검증 (위조·재전송 차단)
  const valid = verifyWebhookSignature(rawBody, headers, process.env.TOSS_WEBHOOK_SECRET!);
  if (!valid) return false;

  // ② 우리 결제의 상태 변경 이벤트만 처리
  const { eventType, data } = body ?? {};
  if (eventType !== 'PAYMENT_STATUS_CHANGED' || !data?.orderId || !data.paymentKey) return true;
  const { orderId, paymentKey } = data;
  const payment = await paymentRepository.findByUid(orderId);
  if (!payment) return true;

  // ③ 토스에 실제 상태 조회. 실패하면 503 → 토스가 나중에 웹훅을 다시 보냄
  const lookup = await tossClient.getPayment(paymentKey, tossClient.WEBHOOK_LOOKUP_TIMEOUT_MS);
  if (!lookup.ok) {
    logger.warn({ orderId, reason: lookup.message }, '웹훅 확인용 결제 조회 실패');
    throw new PaymentPendingError();
  }
  const { status, totalAmount } = lookup.payment;
  if (lookup.payment.orderId !== orderId || totalAmount !== payment.amount) {
    logger.error({ orderId, totalAmount }, '웹훅 결제의 주문번호·금액 불일치 → 반영 안 함');
    return true;
  }

  // ④ 허용된 방향으로만 변경
  const transition = WEBHOOK_TRANSITIONS[status];
  if (!transition || payment.status === transition.to) return true; // 처리할 것 없음
  const { to, from } = transition;
  const changed = await applyStatus(orderId, from, to, paymentKey);
  if (changed) {
    logger.info({ orderId, from: payment.status, to }, '웹훅으로 결제 상태 변경');
    if (to === 'DONE' && (await paymentRepository.isCardNotExpected(orderId))) {
      logger.error({ orderId }, '취소됐거나 포인트로 낸 주문의 카드 결제가 승인됨 → 수동 환불 필요');
    }
    if (to === 'CANCELED' && payment.status === 'DONE' && changed.charge_user_id) {
      logger.error({ orderId }, '포인트 충전 결제가 토스에서 취소됨 → 포인트 수동 회수 필요');
    }
  } else {
    logger.warn({ orderId, current: payment.status, toss: status }, '허용되지 않은 상태 변경 → 무시');
  }
  return true;
}
