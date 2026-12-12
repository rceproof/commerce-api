import pool from '../db';
import * as orderRepository from '../repositories/order.repository';
import { NotFoundError, BadRequestError } from '../errors/AppError';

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

// 주문 취소(환불) — 취소와 포인트 환불을 한 트랜잭션으로. 환불 금액 반환
export async function cancelOrder(orderId: number, userId: number): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      // 본인 + active 주문만 잠그고 가져옴 (이미 취소된 건 안 잡힘 → 이중환불 방어)
      const order = await orderRepository.lockActiveOrder(client, orderId, userId);
      if (!order) {
        throw new NotFoundError('취소할 주문을 찾을 수 없습니다');
      }
      await orderRepository.markCancelled(client, orderId);
      await orderRepository.refundPoints(client, userId, order.total);

      await client.query('COMMIT');
      return order.total;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    client.release();
  }
}
