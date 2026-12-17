import pool from '../db';

// users 테이블 행
export interface User {
  id: number;
  email: string;
  password: string;
  points: number;
  created_at: Date;
}

// 가입: 신규 유저 삽입 후 공개 필드 반환 (이메일 중복이면 DB가 23505 에러 → 중앙 핸들러가 409)
export async function createUser(email: string, hashedPassword: string) {
  const result = await pool.query(
    'INSERT INTO users (email, password) VALUES ($1, $2) RETURNING id, email, created_at',
    [email, hashedPassword],
  );
  return result.rows[0];
}

// 내 정보 (없으면 null) — 비밀번호는 조회하지 않음
export async function findProfile(
  userId: number,
): Promise<{ userId: number; email: string; points: number } | null> {
  const result = await pool.query('SELECT id AS "userId", email, points FROM users WHERE id = $1', [
    userId,
  ]);
  return result.rows[0] ?? null;
}

// 이메일로 유저 조회 (없으면 null) — 로그인 검증용(password 포함)
export async function findByEmail(email: string): Promise<User | null> {
  const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
  return result.rows[0] ?? null;
}
