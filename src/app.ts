import express from 'express';
import pinoHttp from 'pino-http';
import { randomUUID } from 'crypto';
import swaggerUi from 'swagger-ui-express';
import swaggerJsdoc from 'swagger-jsdoc';
import logger from './logger';
import { errorHandler } from './middleware/errorHandler';
import uploadsRouter from './routes/uploads.routes';
import productsRouter from './routes/products.routes';
import pointsRouter from './routes/points.routes';
import authRouter from './routes/auth.routes';
import ordersRouter from './routes/orders.routes';
import paymentsRouter from './routes/payments.routes';

const app = express();

app.disable('x-powered-by'); // X-Powered-By: Express 헤더 제거 (프레임워크 노출 차단)

// nginx 리버스 프록시 뒤 - X-Forwarded-For로 실제 클라이언트 IP 신뢰
// 설정 안 하면 모든 요청이 nginx IP로 집계 → rate limiter가 IP별로 작동 못 함
app.set('trust proxy', 1);

// 필수 환경변수 검증 (없으면 즉시 종료 - fail fast)
const REQUIRED_ENV = [
  'JWT_SECRET',
  'DB_HOST',
  'DB_USER',
  'DB_PASSWORD',
  'DB_NAME',
  'TOSS_SECRET_KEY',
  'TOSS_WEBHOOK_SECRET',
];
const missingEnv = REQUIRED_ENV.filter((key) => !process.env[key]);
if (missingEnv.length > 0) {
  logger.fatal(`필수 환경변수가 설정되지 않았습니다: ${missingEnv.join(', ')}`);
  process.exit(1);
}

// 요청 로깅 — 요청마다 req_id 부여, 완료 시 method·url·status·응답시간·userId 기록
app.use(
  pinoHttp({
    logger,
    // nginx/LB가 넘긴 correlation id가 있으면 이어받고, 없으면 새로 발급
    genReqId: (req) => (req.headers['x-request-id'] as string) || randomUUID(),
    // 인증된 요청이면 userId도 함께 (auth 미들웨어가 req.user 세팅 후 응답 시점에 읽힘)
    customProps: (req) => ({
      userId: (req as unknown as { user?: { userId: number } }).user?.userId,
    }),
    // swagger UI 정적 에셋 요청은 로그 노이즈라 제외
    autoLogging: {
      ignore: (req) => req.url?.startsWith('/api-docs') === true || req.url === '/favicon.ico',
    },
  }),
);

app.use(
  express.json({
    limit: '10kb',
    verify: (req, _res, buf) => {
      (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
    },
  }),
);
app.use(express.static('public'));

const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Commerce API',
      version: '1.0.0',
      description: [
        '주문·결제·포인트를 처리하는 커머스 백엔드 API입니다.',
        '',
        '### 🔐 인증이 필요한 API 사용법',
        '1. `POST /login`에서 **Try it out** → 예시에 테스트 계정이 미리 입력돼 있음 → **Execute**',
        '2. 응답의 `token` 값 복사',
        '3. 우측 상단 **Authorize** 버튼 클릭 → 토큰 붙여넣기 → Authorize',
        '4. 이제 🔒 표시된 API를 바로 호출 가능',
        '',
        '### 💳 결제 데모 (브라우저)',
        '토스 결제창은 Swagger로 테스트할 수 없어 별도 페이지로 제공합니다.',
        '➡️ **[결제 데모 페이지 열기](/checkout.html)** — 로그인 → 주문 선택 → 테스트 결제까지 한 번에',
      ].join('\n'),
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    },
    // 태그(API 그룹) 표시 순서 고정 — 파일 분리(glob 스캔) 후에도 문서 순서 유지
    tags: [
      { name: '인증' },
      { name: '상품' },
      { name: '주문' },
      { name: '결제' },
      { name: 'webhook' },
      { name: '업로드' },
      { name: '포인트' },
    ],
  },
  apis: [process.env.NODE_ENV === 'production' ? './dist/src/**/*.js' : './src/**/*.ts'],
});

// 포트폴리오: 운영에서도 API 문서 공개 (ENABLE_DOCS=false면 끔)
if (process.env.ENABLE_DOCS !== 'false') {
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));
}

app.get('/', (req, res) => {
  res.send('환영합니다! Commerce API 입니다');
});

// 도메인별 라우터 (각 routes → service → repository로 분리, 트랜잭션·멱등성은 service가 소유)
app.use(authRouter);
app.use(productsRouter);
app.use(ordersRouter);
app.use(paymentsRouter);
app.use(uploadsRouter);
app.use(pointsRouter);

app.use((req, res) => {
  res.status(404).json({ error: '요청하신 경로를 찾을 수 없습니다' });
});

app.use(errorHandler);

export default app;
