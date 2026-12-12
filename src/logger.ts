import pino from 'pino';

const isProd = process.env.NODE_ENV === 'production';
const isTest = process.env.NODE_ENV === 'test';

const logger = pino({
  // 테스트는 조용히(jest 노이즈 방지), 운영 info, 개발 debug (LOG_LEVEL로 덮어쓰기 가능)
  level: isTest ? 'silent' : (process.env.LOG_LEVEL ?? (isProd ? 'info' : 'debug')),
  // 개발에서만 사람이 읽기 좋게(pino-pretty). 운영은 JSON 그대로 stdout → 수집기로
  transport:
    !isProd && !isTest
      ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } }
      : undefined,
  // 민감정보 마스킹 — 토큰·쿠키가 로그에 남지 않도록 (info disclosure 방어)
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie'],
    remove: true,
  },
});

export default logger;
