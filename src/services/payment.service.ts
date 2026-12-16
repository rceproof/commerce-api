import { randomUUID } from 'crypto';
import pool from '../db';
import logger from '../logger';
import * as tossClient from '../tossClient';
import { verifyWebhookSignature } from '../tossWebhook';
import * as paymentRepository from '../repositories/payment.repository';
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

// 결제 승인 — 금액 대조 + 멱등성 + 토스 최종 승인을 한 트랜잭션으로
export async function confirmPayment(userId: number, input: ConfirmInput) {
  const { paymentKey, orderId, amount } = input;
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query('BEGIN');

    // 주문 행 먼저 잠금 (같은 주문의 다른 결제·주문 취소와 직렬화)
    const order = await paymentRepository.lockOrderByPaymentUid(client, orderId, userId);
    if (!order) {
      throw new NotFoundError('결제 정보를 찾을 수 없습니다');
    }

    // 결제 행 잠금 (중복 승인 직렬화)
    const payment = await paymentRepository.lockPaymentByUid(client, orderId, userId);
    if (!payment) {
      throw new NotFoundError('결제 정보를 찾을 수 없습니다');
    }
    // 멱등성: 이미 READY가 아니면 토스 재호출 없이 종료
    if (payment.status !== 'READY') {
      throw new ConflictError('이미 처리된 결제입니다');
    }
    // 결제 시작 후 취소된 주문이면 거부
    if (order.status !== 'active') {
      throw new ConflictError('취소된 주문은 결제할 수 없습니다');
    }
    // 같은 주문의 다른 결제가 이미 완료됐으면 거부 (토스 호출 전에 차단)
    if (await paymentRepository.hasDonePayment(order.order_id, client)) {
      throw new ConflictError('이미 결제가 완료된 주문입니다');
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
        // 여전히 모름 → READY 유지(롤백), 같은 요청으로 재시도하면 같은 멱등키로 다시 확인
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
    await client.query('COMMIT');
    committed = true;

    return { status: 'DONE', orderId, amount: payment.amount };
  } catch (err) {
    if (!committed) await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// 토스 웹훅 — 서명 검증 후 허용 상태만 동기화. 서명 유효 여부 반환(false=401)
export async function handleTossWebhook(
  rawBody: Buffer,
  headers: { signature?: string; transmissionTime?: string },
  body: { eventType?: string; data?: { orderId?: string; status?: string } },
): Promise<boolean> {
  // ① 서명 검증 (위조·재전송 차단)
  const valid = verifyWebhookSignature(rawBody, headers, process.env.TOSS_WEBHOOK_SECRET!);
  if (!valid) return false;

  // ② 결제 상태 이벤트만 처리 (스키마가 허용하는 상태로만 동기화)
  const { eventType, data } = body ?? {};
  const allowed = ['DONE', 'CANCELED', 'FAILED'];
  if (
    eventType === 'PAYMENT_STATUS_CHANGED' &&
    data?.orderId &&
    data?.status &&
    allowed.includes(data.status)
  ) {
    await paymentRepository.updateStatusByUid(data.orderId, data.status);
  }
  return true;
}
