import pool from '../db';
import type { Pool, PoolClient } from 'pg';

// ── 결제 시작 (트랜잭션 불필요) ──

// 본인 주문의 금액·상태 (IDOR 방어). 결제 금액은 서버 orders.total에서만 — 클라 값 불신
export async function findOrderForPayment(
  orderId: number,
  userId: number,
): Promise<{ total: number; status: string; payment_method: string } | null> {
  const result = await pool.query(
    'SELECT total, status, payment_method FROM orders WHERE order_id = $1 AND user_id = $2',
    [orderId, userId],
  );
  return result.rows[0] ?? null;
}

// 이미 결제완료(DONE)된 주문인지 (중복 결제 차단). 트랜잭션 안에서는 client를 넘겨 같은 연결로 조회
export async function hasDonePayment(
  orderId: number,
  db: Pool | PoolClient = pool,
): Promise<boolean> {
  const result = await db.query(
    "SELECT 1 FROM payments WHERE order_id = $1 AND status = 'DONE'",
    [orderId],
  );
  return result.rows.length > 0;
}

// 결제 READY 행 생성 (order_uid = 추측 불가 토스 주문번호)
export async function createReady(orderId: number, orderUid: string, amount: number) {
  const result = await pool.query(
    "INSERT INTO payments (order_id, order_uid, amount, status) VALUES ($1, $2, $3, 'READY') RETURNING id, order_uid, amount, status",
    [orderId, orderUid, amount],
  );
  return result.rows[0];
}

// 포인트 충전 결제 READY 행 생성 (주문 없이 충전받을 회원만 기록)
export async function createChargeReady(userId: number, orderUid: string, amount: number) {
  const result = await pool.query(
    "INSERT INTO payments (charge_user_id, order_uid, amount, status) VALUES ($1, $2, $3, 'READY') RETURNING id, order_uid, amount, status",
    [userId, orderUid, amount],
  );
  return result.rows[0];
}

// ── 결제 승인 (트랜잭션 내 실행) ──

// 결제가 속한 주문 행 잠금 — 같은 주문의 결제가 여러 개여도 승인을 한 번에 하나씩만 처리
export async function lockOrderByPaymentUid(
  client: PoolClient,
  orderUid: string,
  userId: number,
): Promise<{ order_id: number; status: string; payment_method: string } | null> {
  const result = await client.query(
    `SELECT o.order_id, o.status, o.payment_method
       FROM orders o
       JOIN payments p ON p.order_id = o.order_id
      WHERE p.order_uid = $1 AND o.user_id = $2
      FOR UPDATE OF o`,
    [orderUid, userId],
  );
  return result.rows[0] ?? null;
}

// 결제 행 조회 + 잠금 (IDOR: 본인 주문 결제만, FOR UPDATE OF p로 confirm 직렬화)
export async function lockPaymentByUid(
  client: PoolClient,
  orderUid: string,
  userId: number,
): Promise<{ id: number; amount: number; status: string } | null> {
  const result = await client.query(
    `SELECT p.id, p.amount, p.status
       FROM payments p
       JOIN orders o ON o.order_id = p.order_id
      WHERE p.order_uid = $1 AND o.user_id = $2
      FOR UPDATE OF p`,
    [orderUid, userId],
  );
  return result.rows[0] ?? null;
}

// 포인트 충전 결제 행 조회 + 잠금 (IDOR: 본인 충전만)
export async function lockChargeByUid(
  client: PoolClient,
  orderUid: string,
  userId: number,
): Promise<{ id: number; amount: number; status: string } | null> {
  const result = await client.query(
    'SELECT id, amount, status FROM payments WHERE order_uid = $1 AND charge_user_id = $2 FOR UPDATE',
    [orderUid, userId],
  );
  return result.rows[0] ?? null;
}

// 승인 실패 기록
export async function markFailed(client: PoolClient, paymentId: number): Promise<void> {
  await client.query("UPDATE payments SET status = 'FAILED' WHERE id = $1", [paymentId]);
}

// 승인 성공 기록 (DONE + payment_key 멱등성 키 + 승인 시각)
export async function markDone(
  client: PoolClient,
  paymentId: number,
  paymentKey: string,
): Promise<void> {
  await client.query(
    "UPDATE payments SET status = 'DONE', payment_key = $1, approved_at = now() WHERE id = $2",
    [paymentKey, paymentId],
  );
}

// 승인 결과를 모를 때 결제 키만 저장 (READY 유지) → 주문을 취소할 때 이 키로 실제 승인 여부를 확인
export async function savePaymentKey(
  client: PoolClient,
  paymentId: number,
  paymentKey: string,
): Promise<void> {
  await client.query('UPDATE payments SET payment_key = $1 WHERE id = $2', [paymentKey, paymentId]);
}

// ── 주문 취소 시 카드 환불 (트랜잭션 내 실행) ──

export interface RefundTarget {
  id: number;
  order_uid: string;
  payment_key: string | null;
  amount: number;
  status: 'DONE' | 'READY';
}

// 실제로 카드값이 나갔을 수 있는 결제 — 완료된 결제 + 승인 결과를 몰랐던 결제(READY인데 결제 키가 있음)
export async function findRefundTargets(
  client: PoolClient,
  orderId: number,
): Promise<RefundTarget[]> {
  const result = await client.query(
    `SELECT id, order_uid, payment_key, amount, status
       FROM payments
      WHERE order_id = $1
        AND (status = 'DONE' OR (status = 'READY' AND payment_key IS NOT NULL))
      ORDER BY id`,
    [orderId],
  );
  return result.rows;
}

// 카드 결제 취소 기록
export async function markCanceled(client: PoolClient, paymentId: number): Promise<void> {
  await client.query("UPDATE payments SET status = 'CANCELED' WHERE id = $1", [paymentId]);
}

// ── 웹훅 ──

// 웹훅이 가리키는 결제 조회
export async function findByUid(
  orderUid: string,
): Promise<{ amount: number; status: string } | null> {
  const result = await pool.query('SELECT amount, status FROM payments WHERE order_uid = $1', [
    orderUid,
  ]);
  return result.rows[0] ?? null;
}

// 카드값이 나가면 안 되는 주문인지 (취소됐거나 이미 포인트로 결제함)
export async function isCardNotExpected(orderUid: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM orders o
       JOIN payments p ON p.order_id = o.order_id
      WHERE p.order_uid = $1 AND (o.status = 'cancelled' OR o.payment_method = 'point')`,
    [orderUid],
  );
  return result.rows.length > 0;
}

// 현재 상태가 from 중 하나일 때만 to로 변경 (검사와 변경을 UPDATE 한 번에 → 동시에 승인 중이어도 안전)
// 변경했으면 그 결제를 반환 (charge_user_id가 있으면 포인트 충전 결제), 아니면 null
export async function changeStatus(
  client: PoolClient,
  orderUid: string,
  from: string[],
  to: string,
  paymentKey: string,
): Promise<{ amount: number; charge_user_id: number | null } | null> {
  const result = await client.query(
    `UPDATE payments
        SET status = $1::varchar,
            payment_key = COALESCE(payment_key, $2),
            approved_at = CASE WHEN $1::varchar = 'DONE' THEN now() ELSE approved_at END
      WHERE order_uid = $3 AND status = ANY($4)
      RETURNING amount, charge_user_id`,
    [to, paymentKey, orderUid, from],
  );
  return result.rows[0] ?? null;
}
