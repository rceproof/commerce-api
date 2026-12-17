import pool from '../db';
import type { PoolClient } from 'pg';

// 보유 포인트 (없는 유저면 null)
export async function findPoints(userId: number): Promise<number | null> {
  const result = await pool.query('SELECT points FROM users WHERE id = $1', [userId]);
  return result.rows[0]?.points ?? null;
}

// 충전 결제가 승인된 뒤 포인트 지급 (결제 상태 변경과 같은 트랜잭션에서 실행). 새 잔액 반환
export async function addPoints(
  client: PoolClient,
  userId: number,
  amount: number,
): Promise<number> {
  const result = await client.query(
    'UPDATE users SET points = points + $1 WHERE id = $2 RETURNING points',
    [amount, userId],
  );
  return result.rows[0].points;
}

// 사용: 잔액 충분할 때만 원자적 차감. 성공 시 새 잔액, 부족하면 null
export async function usePoints(userId: number, amount: number): Promise<number | null> {
  const result = await pool.query(
    'UPDATE users SET points = points - $1 WHERE id = $2 AND points >= $1 RETURNING points',
    [amount, userId],
  );
  return result.rows[0]?.points ?? null;
}
