import type { PoolClient } from 'pg';
import pool from '../db';
import logger from '../logger';
import * as tossClient from '../tossClient';
import * as orderRepository from '../repositories/order.repository';
import * as paymentRepository from '../repositories/payment.repository';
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

// 주문 생성 — 포인트 차감과 주문 INSERT를 한 트랜잭션으로 (원자성 보장)
export async function createOrder(userId: number, productId: number, quantity: number) {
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
      if (points < total) {
        throw new BadRequestError('포인트가 부족합니다');
      }

      await orderRepository.deductPoints(client, userId, total);
      const order = await orderRepository.insertOrder(
        client,
        userId,
        productId,
        product.name,
        quantity,
        total,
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

// 카드로 결제한 주문이면 토스에 전액 취소 요청. 환불한 카드 금액 반환 (카드 결제가 없으면 0)
// 취소가 확인되지 않으면 예외 → 주문 취소도 롤백 (주문만 취소되고 카드 돈은 안 돌아오는 상황 방지)
async function refundCard(client: PoolClient, orderId: number): Promise<number> {
  const payment = await paymentRepository.findDonePayment(client, orderId);
  if (!payment) return 0;
  if (!payment.payment_key) {
    logger.error({ orderId }, '결제 키가 없는 완료 결제 → 자동 환불 불가');
    throw new ConflictError('자동으로 환불할 수 없는 결제입니다. 고객센터로 문의해주세요');
  }

  const result = await tossClient.cancelPayment(payment.payment_key, '고객 주문 취소');
  if (!result.ok) {
    // 응답을 못 받았거나 "이미 취소됨"이면 실제로는 취소됐을 수 있음 → 토스 조회로 확인
    logger.warn({ orderId, reason: result.reason }, '토스 취소 실패 → 결제 조회');
    const lookup = await tossClient.getPayment(payment.payment_key);
    if (!lookup.ok || lookup.payment.orderId !== payment.order_uid) {
      throw new PaymentPendingError('환불 결과를 확인하지 못했습니다. 잠시 후 다시 시도해주세요');
    }
    if (lookup.payment.status !== 'CANCELED') {
      throw new PaymentGatewayError(
        result.message,
        '카드 환불에 실패해 주문을 취소하지 않았습니다. 잠시 후 다시 시도해주세요',
      );
    }
  }
  await paymentRepository.markCanceled(client, payment.id);
  return payment.amount;
}

// 주문 취소(환불) — 카드 환불, 주문 취소, 포인트 환불을 한 트랜잭션으로. 환불 금액 반환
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
      await orderRepository.refundPoints(client, userId, order.total);

      await client.query('COMMIT');
      return { refunded: order.total, cardRefunded };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    client.release();
  }
}
