import cluster from 'cluster';
import rateLimit from 'express-rate-limit';
import { ClusterMemoryStoreWorker } from '@express-rate-limit/cluster-memory-store';
import ms from 'ms';

// 워커끼리 횟수 공유 — 기본 저장소는 워커마다 따로 세서 제한이 워커 수만큼 늘어남 (5회 × 4 = 20회)
// prefix로 제한 종류를 구분. 워커가 아닌 환경(테스트)은 undefined → 기본 메모리 저장소
export const sharedStore = (prefix: string) =>
  cluster.isWorker ? new ClusterMemoryStoreWorker({ prefix }) : undefined;

export const loginLimiter = rateLimit({
  windowMs: ms('15m'), // 15분
  max: 5, // IP당 15분에 5회까지
  store: sharedStore('login'),
  message: { error: '로그인 시도가 너무 많습니다. 잠시 후 다시 시도해주세요' },
  standardHeaders: true,
  legacyHeaders: false,
  // 테스트에선 기본 skip (블록마다 유저 생성 시 제한 누적 방지), 전용 테스트만 opt-in
  skip: () => process.env.NODE_ENV === 'test' && process.env.RATE_LIMIT_IN_TEST !== 'true',
});

export const signupLimiter = rateLimit({
  windowMs: ms('1h'), // 1시간
  max: 10, // 1시간에 10회
  store: sharedStore('signup'),
  message: { error: '회원가입 시도가 너무 많습니다. 잠시 후 다시 시도해주세요' },
  standardHeaders: true,
  legacyHeaders: false,
});
