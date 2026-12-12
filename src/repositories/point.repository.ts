import pool from '../db';

// 충전: 보유 한도(200만) 이하일 때만 원자적 증가. 성공 시 새 잔액, 조건 불충족 시 null
export async function chargePoints(userId: number, amount: number): Promise<number | null> {
  const result = await pool.query(
    'UPDATE users SET points = points + $1 WHERE id = $2 AND points + $1 <= 2000000 RETURNING points',
    [amount, userId],
  );
  return result.rows[0]?.points ?? null;
}

// 사용: 잔액 충분할 때만 원자적 차감. 성공 시 새 잔액, 부족하면 null
export async function usePoints(userId: number, amount: number): Promise<number | null> {
  const result = await pool.query(
    'UPDATE users SET points = points - $1 WHERE id = $2 AND points >= $1 RETURNING points',
    [amount, userId],
  );
  return result.rows[0]?.points ?? null;
}

// 유저 존재 여부 (충전 0건의 원인 구분용: 유저없음 vs 한도초과)
export async function userExists(userId: number): Promise<boolean> {
  const result = await pool.query('SELECT 1 FROM users WHERE id = $1', [userId]);
  return result.rows.length > 0;
}
