import * as pointRepository from '../repositories/point.repository';
import { NotFoundError, ConflictError, BadRequestError } from '../errors/AppError';

// 포인트 충전 — 한도 체크는 repository SQL에서 원자적으로 처리
export async function chargePoints(userId: number, amount: number): Promise<number> {
  const points = await pointRepository.chargePoints(userId, amount);
  if (points !== null) return points;

  // 0건: 유저 없음(404) vs 한도 초과(409) 구분
  const exists = await pointRepository.userExists(userId);
  if (!exists) {
    throw new NotFoundError('사용자를 찾을 수 없습니다');
  }
  throw new ConflictError('충전 후 보유 한도(200만)를 초과했습니다');
}

// 포인트 사용 — 잔액 부족 시 400
export async function usePoints(userId: number, amount: number): Promise<number> {
  const points = await pointRepository.usePoints(userId, amount);
  if (points === null) {
    throw new BadRequestError('포인트가 부족합니다');
  }
  return points;
}
