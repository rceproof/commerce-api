import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import * as userRepository from '../repositories/user.repository';
import { NotFoundError, UnauthorizedError } from '../errors/AppError';

// 타이밍 공격 방어용 더미 해시: 없는 이메일 로그인 시에도 compare를 수행해
// 응답 시간으로 계정 존재 여부가 노출되지 않게 함
const DUMMY_HASH = bcrypt.hashSync('dummy_password', 12);

// 회원가입 — 비밀번호 해싱 후 저장 (이메일 중복은 DB 제약이 막고 중앙 핸들러가 409)
export async function signup(email: string, password: string) {
  const hashedPassword = await bcrypt.hash(password, 12);
  return userRepository.createUser(email, hashedPassword);
}

// 내 정보 (이메일·보유 포인트)
export async function getProfile(userId: number) {
  const user = await userRepository.findProfile(userId);
  if (!user) {
    throw new NotFoundError('사용자를 찾을 수 없습니다');
  }
  return user;
}

// 로그인 — 검증 성공 시 JWT 반환, 실패 시 401
export async function login(email: string, password: string): Promise<string> {
  const user = await userRepository.findByEmail(email);

  // 이메일이 없어도 더미 해시로 compare를 돌려 응답 시간을 맞춤 (타이밍 공격 방어)
  const hashToCompare = user ? user.password : DUMMY_HASH;
  const isMatch = await bcrypt.compare(password, hashToCompare);

  if (!user || !isMatch) {
    throw new UnauthorizedError('이메일 또는 비밀번호가 올바르지 않습니다');
  }

  return jwt.sign({ userId: user.id }, process.env.JWT_SECRET!, { expiresIn: '1h' });
}
