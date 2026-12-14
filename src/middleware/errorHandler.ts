import { Request, Response, NextFunction } from 'express';
import { DatabaseError } from 'pg';
import { AppError, PaymentGatewayError } from '../errors/AppError';
import { maskEmail } from '../utils/maskEmail';

// 중앙 에러 핸들러 — 모든 라우트의 에러가 next(err)로 여기 모임
export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction) {
  // 도메인 에러(AppError) — 상태코드+메시지 그대로. 502(토스 거부)는 detail도 포함
  if (err instanceof AppError) {
    const body: { error: string; detail?: string } = { error: err.message };
    if (err instanceof PaymentGatewayError) {
      body.detail = err.detail;
    }
    return res.status(err.status).json(body);
  }

  // JSON 파싱 실패 (클라이언트 요청 오류) — 서버 에러 로그 없이 400 반환
  if (
    typeof err === 'object' &&
    err !== null &&
    'type' in err &&
    err.type === 'entity.parse.failed'
  ) {
    return res.status(400).json({ error: '잘못된 JSON 형식입니다' });
  }
  // 본문 크기 초과 (대용량 payload 방어) - 서버 에러 로그 없이 413 반환
  if (typeof err === 'object' && err !== null && 'type' in err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: '요청 본문이 너무 큽니다' });
  }
  // UNIQUE 제약 위반(23505) — 어떤 제약인지 보고 메시지를 구분
  if (err instanceof DatabaseError && err.code === '23505') {
    // 이메일 중복 (예상된 상황) — 평문 대신 마스킹하여 기록 후 409 반환
    if (err.constraint?.startsWith('users_email')) {
      req.log.warn({ email: maskEmail(req.body?.email) }, '중복 이메일 가입 시도');
      return res.status(409).json({ error: '이미 가입된 이메일입니다' });
    }
    // 그 외 중복(결제 등) — 앱 검사를 지나 DB가 막은 상황이라 error로 기록
    req.log.error({ constraint: err.constraint }, 'DB UNIQUE 제약이 중복 저장을 차단');
    return res.status(409).json({ error: '이미 처리된 요청입니다' });
  }
  // 그 외 예기치 못한 서버 오류만 전체 로깅(req_id 포함) 후 500 반환
  req.log.error({ err }, '처리되지 않은 서버 오류');
  res.status(500).json({ error: '서버 오류가 발생했습니다' });
}
