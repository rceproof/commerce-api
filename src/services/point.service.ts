import { randomUUID } from 'crypto';
import * as pointRepository from '../repositories/point.repository';
import * as paymentRepository from '../repositories/payment.repository';
import { NotFoundError, ConflictError, BadRequestError } from '../errors/AppError';

const POINT_LIMIT = 2_000_000; // 보유 한도

// 충전하면 보유 한도를 넘는지 검사 — 카드 결제 전에 막아야 돈만 나가는 일이 없음
export function assertWithinLimit(points: number, amount: number): void {
  if (points + amount > POINT_LIMIT) {
    throw new ConflictError('포인트는 200만까지만 보유할 수 있습니다');
  }
}

// 포인트 충전 시작 — 토스에 넘길 결제만 만듦. 포인트는 결제가 승인된 뒤에 지급
export async function startCharge(userId: number, amount: number) {
  const points = await pointRepository.findPoints(userId);
  if (points === null) {
    throw new NotFoundError('사용자를 찾을 수 없습니다');
  }
  assertWithinLimit(points, amount);
  return paymentRepository.createChargeReady(userId, randomUUID(), amount);
}

// 포인트 사용 — 잔액 부족 시 400
export async function usePoints(userId: number, amount: number): Promise<number> {
  const points = await pointRepository.usePoints(userId, amount);
  if (points === null) {
    throw new BadRequestError('포인트가 부족합니다');
  }
  return points;
}
