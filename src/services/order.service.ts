import type { PoolClient } from 'pg';
import pool from '../db';
import logger from '../logger';
import * as tossClient from '../tossClient';
import * as orderRepository from '../repositories/order.repository';
import type { PaymentMethod } from '../repositories/order.repository';
import * as paymentRepository from '../repositories/payment.repository';
import type { RefundTarget } from '../repositories/payment.repository';
import {
  NotFoundError,
  BadRequestError,
  ConflictError,
  PaymentGatewayError,
  PaymentPendingError,
} from '../errors/AppError';

// 주문 목록 (페이지네이션 + 페이지 메타)
export async function listOrders(userId: number, page: number, limit: number) {
  const offset = (page - 1) * limit;
  const total = await orderRepository.countByUser(userId);
  const data = await orderRepository.findPageByUser(userId, limit, offset);
  return { data, page, limit, total, totalPages: Math.ceil(total / limit) };
}

// 주문 상세 (본인 것만, 없으면 404)
export async function getOrder(orderId: number, userId: number) {
  const order = await orderRepository.findByIdAndUser(orderId, userId);
  if (!order) {
    throw new NotFoundError('주문을 찾을 수 없습니다');
  }
  return order;
}

// 주문 생성 — 결제 수단은 하나만
// point: 포인트 차감과 주문 INSERT를 한 트랜잭션으로 (주문과 동시에 결제 완료)
// card: 포인트는 안 씀. 미결제 주문으로 만들고 토스 승인(/payments)이 끝나면 결제 완료
export async function createOrder(
  userId: number,
  productId: number,
  quantity: number,
  paymentMethod: PaymentMethod,
) {
  const client = await pool.connect();
  try {
    // 상품 조회는 BEGIN 전(트랜잭션 밖) — 없으면 바로 404
    const product = await orderRepository.getProduct(client, productId);
    if (!product) {
      throw new NotFoundError('상품을 찾을 수 없습니다');
    }
    const total = product.price * quantity;

    await client.query('BEGIN');
    try {
      // 포인트 행 잠금 + 잔액 확인 (레이스컨디션 방어)
      const points = await orderRepository.lockUserPoints(client, userId);
      if (points === null) {
        throw new NotFoundError('사용자를 찾을 수 없습니다');
      }
      if (paymentMethod === 'point') {
        if (points < total) {
          throw new BadRequestError('포인트가 부족합니다');
        }
        await orderRepository.deductPoints(client, userId, total);
      }
      const order = await orderRepository.insertOrder(
        client,
        userId,
        productId,
        product.name,
        quantity,
        total,
        paymentMethod,
      );

      await client.query('COMMIT');
      return order;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    client.release();
  }
}

// 미결제 주문을 포인트로 결제 — 차감과 결제 수단 변경을 한 트랜잭션으로. 남은 포인트 반환
// 주문 행을 먼저 잠가 카드 승인·주문 취소와 한 번에 하나씩만 처리 (두 수단으로 동시에 결제되지 않음)
export async function payWithPoints(
  orderId: number,
  userId: number,
): Promise<{ paid: number; points: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      const order = await orderRepository.lockActiveOrder(client, orderId, userId);
      if (!order) {
        throw new NotFoundError('결제할 주문을 찾을 수 없습니다');
      }
      if (order.payment_method === 'point') {
        throw new ConflictError('이미 결제가 완료된 주문입니다');
      }
      // 카드로 이미 결제됐거나, 승인 결과를 몰랐지만 조회해보니 승인된 주문이면 거부
      for (const payment of await paymentRepository.findRefundTargets(client, orderId)) {
        if (
          payment.status === 'DONE' ||
          !payment.payment_key ||
          (await wasApproved(payment, payment.payment_key, CARD_PENDING_MESSAGE))
        ) {
          throw new ConflictError('이미 카드로 결제한 주문입니다');
        }
      }

      const points = await orderRepository.lockUserPoints(client, userId);
      if (points === null) {
        throw new NotFoundError('사용자를 찾을 수 없습니다');
      }
      if (points < order.total) {
        throw new BadRequestError('포인트가 부족합니다');
      }
      await orderRepository.deductPoints(client, userId, order.total);
      await orderRepository.markPaidByPoints(client, orderId);

      await client.query('COMMIT');
      return { paid: order.total, points: points - order.total };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    client.release();
  }
}

const CARD_PENDING_MESSAGE = '카드 결제 결과를 확인하지 못했습니다. 잠시 후 다시 시도해주세요';
const REFUND_PENDING_MESSAGE = '환불 결과를 확인하지 못했습니다. 잠시 후 다시 시도해주세요';

// 주문의 카드 결제를 모두 환불. 환불한 카드 금액 반환 (카드 결제가 없으면 0)
// 환불이 확인되지 않으면 예외 → 주문 취소도 롤백 (주문만 취소되고 카드 돈은 안 돌아오는 상황 방지)
async function refundCard(client: PoolClient, orderId: number): Promise<number> {
  let refunded = 0;
  for (const payment of await paymentRepository.findRefundTargets(client, orderId)) {
    if (!payment.payment_key) {
      logger.error({ orderId }, '결제 키가 없는 완료 결제 → 자동 환불 불가');
      throw new ConflictError('자동으로 환불할 수 없는 결제입니다. 고객센터로 문의해주세요');
    }
    // 승인 결과를 몰랐던 결제 → 실제로 승인됐을 때만 환불
    if (
      payment.status === 'READY' &&
      !(await wasApproved(payment, payment.payment_key, REFUND_PENDING_MESSAGE))
    ) {
      continue;
    }

    await cancelCardPayment(payment, payment.payment_key);
    await paymentRepository.markCanceled(client, payment.id);
    refunded += payment.amount;
  }
  return refunded;
}

// 승인 결과를 몰랐던 결제가 토스에서는 승인됐는지 확인
async function wasApproved(
  payment: RefundTarget,
  paymentKey: string,
  pendingMessage: string,
): Promise<boolean> {
  const lookup = await tossClient.getPayment(paymentKey);
  if (!lookup.ok) {
    if (lookup.notFound) return false; // 토스에 없는 결제 = 승인된 적 없음
    throw new PaymentPendingError(pendingMessage);
  }
  if (lookup.payment.orderId !== payment.order_uid) return false;
  // 아직 승인 처리 중일 수 있음 → 끝날 때까지 보류 (승인 안 되면 토스가 10분 뒤 만료 처리)
  if (lookup.payment.status === 'IN_PROGRESS') {
    throw new PaymentPendingError(pendingMessage);
  }
  return ['DONE', 'CANCELED', 'PARTIAL_CANCELED'].includes(lookup.payment.status);
}

// 토스에 전액 취소 요청. 정상 반환 = 취소 확인됨
async function cancelCardPayment(payment: RefundTarget, paymentKey: string): Promise<void> {
  const result = await tossClient.cancelPayment(paymentKey, '고객 주문 취소');
  if (result.ok) return;

  // 응답을 못 받았거나 "이미 취소됨"이면 실제로는 취소됐을 수 있음 → 토스 조회로 확인
  logger.warn({ orderUid: payment.order_uid, reason: result.reason }, '토스 취소 실패 → 결제 조회');
  const lookup = await tossClient.getPayment(paymentKey);
  if (!lookup.ok || lookup.payment.orderId !== payment.order_uid) {
    throw new PaymentPendingError(REFUND_PENDING_MESSAGE);
  }
  if (lookup.payment.status !== 'CANCELED') {
    throw new PaymentGatewayError(
      result.message,
      '카드 환불에 실패해 주문을 취소하지 않았습니다. 잠시 후 다시 시도해주세요',
    );
  }
}

// 주문 취소(환불) — 낸 수단으로 환불. 포인트·카드 환불 금액 반환
// (결제 수단이 나뉘기 전의 옛 주문은 포인트와 카드를 둘 다 냈을 수 있어 둘 다 확인)
export async function cancelOrder(
  orderId: number,
  userId: number,
): Promise<{ refunded: number; cardRefunded: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      // 본인 + active 주문만 잠그고 가져옴 (이미 취소된 건 안 잡힘 → 이중환불 방어)
      const order = await orderRepository.lockActiveOrder(client, orderId, userId);
      if (!order) {
        throw new NotFoundError('취소할 주문을 찾을 수 없습니다');
      }
      // 카드 환불 먼저 — 실패하면 아래는 실행되지 않고 전부 롤백
      // 토스 취소 후 DB 저장이 실패해도, 다시 취소하면 조회로 "취소됨"을 확인해 이어서 처리됨
      const cardRefunded = await refundCard(client, orderId);
      await orderRepository.markCancelled(client, orderId);
      const refunded = order.payment_method === 'point' ? order.total : 0;
      if (refunded > 0) await orderRepository.refundPoints(client, userId, refunded);

      await client.query('COMMIT');
      return { refunded, cardRefunded };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    client.release();
  }
}
