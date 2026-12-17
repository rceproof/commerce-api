import pool from '../db';
import type { PoolClient } from 'pg';

export type PaymentMethod = 'point' | 'card';

// ── 읽기 (트랜잭션 불필요: pool 직접) ──

// 유저의 주문 총 개수
export async function countByUser(userId: number): Promise<number> {
  const result = await pool.query('SELECT COUNT(*) FROM orders WHERE user_id = $1', [userId]);
  return Number(result.rows[0].count);
}

// 유저의 주문 한 페이지 (IDOR 방어: user_id 조건)
// paid = 결제완료 여부 — 포인트 주문은 주문과 동시에 결제됨, 카드 주문은 완료된 카드 결제가 있어야 함
export async function findPageByUser(userId: number, limit: number, offset: number) {
  const result = await pool.query(
    `SELECT *,
            (payment_method = 'point' OR EXISTS (
              SELECT 1 FROM payments p
              WHERE p.order_id = orders.order_id AND p.status = 'DONE'
            )) AS paid
       FROM orders WHERE user_id = $1 ORDER BY order_id LIMIT $2 OFFSET $3`,
    [userId, limit, offset],
  );
  return result.rows;
}

// 본인 소유 주문 1개 (없거나 타인 것이면 null — IDOR 방어)
export async function findByIdAndUser(orderId: number, userId: number) {
  const result = await pool.query('SELECT * FROM orders WHERE order_id = $1 AND user_id = $2', [
    orderId,
    userId,
  ]);
  return result.rows[0] ?? null;
}

// ── 트랜잭션 내 실행 (호출자가 BEGIN한 client를 넘김) ──

// 주문 생성용 상품 조회 (name, price)
export async function getProduct(
  client: PoolClient,
  productId: number,
): Promise<{ name: string; price: number } | null> {
  const result = await client.query('SELECT name, price FROM products WHERE id = $1', [productId]);
  return result.rows[0] ?? null;
}

// 포인트 행 잠금 + 현재 잔액 (FOR UPDATE — 동시 결제 직렬화)
export async function lockUserPoints(client: PoolClient, userId: number): Promise<number | null> {
  const result = await client.query('SELECT points FROM users WHERE id = $1 FOR UPDATE', [userId]);
  return result.rows[0]?.points ?? null;
}

// 포인트 차감 (주문 결제)
export async function deductPoints(
  client: PoolClient,
  userId: number,
  amount: number,
): Promise<void> {
  await client.query('UPDATE users SET points = points - $1 WHERE id = $2', [amount, userId]);
}

// 주문 INSERT 후 생성된 행 반환
export async function insertOrder(
  client: PoolClient,
  userId: number,
  productId: number,
  product: string,
  quantity: number,
  total: number,
  paymentMethod: PaymentMethod,
) {
  const result = await client.query(
    'INSERT INTO orders (user_id, product_id, product, quantity, total, payment_method) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
    [userId, productId, product, quantity, total, paymentMethod],
  );
  return result.rows[0];
}

// 취소 대상 조회 + 잠금: 본인 + active만 (이미 취소된 건 안 잡힘 → 이중환불 방어)
export async function lockActiveOrder(
  client: PoolClient,
  orderId: number,
  userId: number,
): Promise<{ total: number; payment_method: PaymentMethod } | null> {
  const result = await client.query(
    "SELECT total, payment_method FROM orders WHERE order_id = $1 AND user_id = $2 AND status = 'active' FOR UPDATE",
    [orderId, userId],
  );
  return result.rows[0] ?? null;
}

// 미결제 주문을 포인트 결제로 전환 (= 결제 완료. 이후 카드 결제는 시작·승인 모두 차단됨)
export async function markPaidByPoints(client: PoolClient, orderId: number): Promise<void> {
  await client.query("UPDATE orders SET payment_method = 'point' WHERE order_id = $1", [orderId]);
}

// 주문 취소 (soft delete)
export async function markCancelled(client: PoolClient, orderId: number): Promise<void> {
  await client.query("UPDATE orders SET status = 'cancelled' WHERE order_id = $1", [orderId]);
}

// 포인트 환불 (취소 시 — 보유 한도 없음)
export async function refundPoints(
  client: PoolClient,
  userId: number,
  amount: number,
): Promise<void> {
  await client.query('UPDATE users SET points = points + $1 WHERE id = $2', [amount, userId]);
}
