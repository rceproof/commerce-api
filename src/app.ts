import express, { Request } from 'express';
import pool from './db';
import { body, param, query, validationResult } from 'express-validator';
import swaggerUi from 'swagger-ui-express';
import swaggerJsdoc from 'swagger-jsdoc';
import { randomUUID } from 'crypto';
import * as tossClient from './tossClient';
import { verifyWebhookSignature } from './tossWebhook';
import { authenticateToken } from './middleware/auth';
import { asyncHandler } from './middleware/asyncHandler';
import { errorHandler } from './middleware/errorHandler';
import uploadsRouter from './routes/uploads.routes';
import productsRouter from './routes/products.routes';
import pointsRouter from './routes/points.routes';
import authRouter from './routes/auth.routes';
import ordersRouter from './routes/orders.routes';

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
  console.error(`필수 환경변수가 설정되지 않았습니다: ${missingEnv.join(', ')}`);
  process.exit(1);
}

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

// 인증 도메인 (routes/service/repository로 분리)
app.use(authRouter);


// 상품 도메인 (routes/service/repository로 분리)
app.use(productsRouter);

// 주문 도메인 (routes/service/repository로 분리, 트랜잭션은 service가 소유)
app.use(ordersRouter);



/**
 * @swagger
 * /payments:
 *  post:
 *    summary: 결제 시작 (토스 주문번호 발급)
 *    tags: [결제]
 *    security:
 *      - bearerAuth: []
 *    requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: object
 *            required: [orderId]
 *            properties:
 *              orderId:
 *                type: integer
 *                example: 10
 *    responses:
 *      201:
 *        description: 결제 생성 성공 (order_uid, amount 반환 - 프론트엔드 토스 SDK로 전달)
 *      400:
 *        description: 입력값 검증 실패
 *      404:
 *        description: 주문 없음 (타인 주문 포함 - IDOR 방어)
 *      409:
 *        description: 이미 결제 완료된 주문
 */

app.post(
  '/payments',
  authenticateToken,
  body('orderId').isInt({ min: 1 }).withMessage('orderId는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { orderId } = req.body;
    const userId = req.user.userId;

    // 주문 조회 (IDOR 방어: 본인 주문만). 결제 금액은 오직 서버의 orders.total에서만 가져옴
    // - 클라이언트가 보낸 금액은 절대 신뢰하지 않음 (위변조 방어의 출발점)
    const orderResult = await pool.query(
      'SELECT total FROM orders WHERE order_id = $1 AND user_id = $2',
      [orderId, userId],
    );
    if (orderResult.rows.length === 0) {
      return res.status(404).json({ error: '주문을 찾을 수 없습니다' });
    }
    const amount = orderResult.rows[0].total;

    // 이미 결제 완료(DONE) 된 주문이면 중복 결제 차단
    const paid = await pool.query(
      "SELECT 1 FROM payments WHERE order_id = $1 AND status = 'DONE'",
      [orderId],
    );
    if (paid.rows.length > 0) {
      return res.status(409).json({ error: '이미 결제가 완료된 주문입니다' });
    }

    // 결제 시도마다 추측 불가한 토스 주문번호 발급 (UUID = 36자, VARCHAR(64)에 들어감)
    const orderUid = randomUUID();

    const result = await pool.query(
      "INSERT INTO payments (order_id, order_uid, amount, status) VALUES ($1, $2, $3, 'READY') RETURNING id, order_uid, amount, status",
      [orderId, orderUid, amount],
    );

    // 프론트엔드 토스 SDK에 넘길 값: order_uid(토스 orderId) + amount
    res.status(201).json(result.rows[0]);
  }),
);

/**
 * @swagger
 * /payments/confirm:
 *  post:
 *    summary: 결제 승인 (금액 대조 + 토스 최종 승인)
 *    description: "paymentKey는 토스 결제창에서 발급되어 Swagger로는 직접 성공 호출이 불가합니다. 전체 플로우는 [결제 데모](/checkout.html)에서 테스트하세요. (금액 대조·멱등성 방어는 서버에서 강제됩니다)"
 *    tags: [결제]
 *    security:
 *      - bearerAuth: []
 *    requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: object
 *            required: [paymentKey, orderId, amount]
 *            properties:
 *              paymentKey:
 *                type: string
 *              orderId:
 *                type: string
 *                description: 결제 시작 때 발급한 order_uid (토스가 orderId라 부름)
 *              amount:
 *                type: integer
 *    responses:
 *      200:
 *        description: 결제 승인 성공
 *      400:
 *        description: 입력 검증 실패 또는 금액 불일치
 *      404:
 *        description: 결제 정보 없음
 *      409:
 *        description: 이미 처리된 결제
 *      502:
 *        description: 토스 승인 거부
 */

app.post(
  '/payments/confirm',
  authenticateToken,
  body('paymentKey').isString().notEmpty().withMessage('paymentKey는 필수입니다'),
  body('orderId').isString().notEmpty().withMessage('orderId는 필수입니다'), // 토스 orderId = payments.order_uid
  body('amount').isInt({ min: 1 }).withMessage('amount는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { paymentKey, orderId, amount } = req.body;
    const userId = req.user.userId;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 결제 행 조회 + 잠금 (IDOR: orders와 조인해 본인 주문의 결제만)
      // FOR UPDATE OF p: 동시에 들어온 confirm 요청을 이 행에서 직렬화 + 중복 승인 방어
      const payRes = await client.query(
        `SELECT p.id, p.amount, p.status
          FROM payments p
          JOIN orders o ON o.order_id = p.order_id
         WHERE p.order_uid = $1 AND o.user_id = $2
         FOR UPDATE OF p`,
        [orderId, userId],
      );
      if (payRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: '결제 정보를 찾을 수 없습니다' });
      }
      const payment = payRes.rows[0];

      // 멱등성 : 이미 READY가 아니면(DONE/FAILED) 토스 재호출 없이 종료
      if (payment.status !== 'READY') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '이미 처리된 결제입니다' });
      }

      // 금액 대조 (위변조 방어): 클라이언트가 보낸 금액 ≠ 서버 저장 금액 → 거부 (토스 호출 안 함)
      if (Number(amount) !== payment.amount) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '결제 금액이 일치하지 않습니다' });
      }

      // 토스 최종 승인 (server-to-server). 호출 세부는 tossClient로 격리
      const tossResult = await tossClient.confirmPayment({
        paymentKey,
        orderId,
        amount: payment.amount, // 클라이언트값 아닌 DB값으로 승인
      });

      if (!tossResult.ok) {
        // 토스가 승인 거부 → 이 시도는 실패로 기록하고 종료
        await client.query("UPDATE payments SET status = 'FAILED' WHERE id = $1", [payment.id]);
        await client.query('COMMIT');
        return res.status(502).json({ error: '결제 승인 실패', detail: tossResult.message });
      }

      // 승인 성공 → DONE + payment_key(멱등성 키) + 승인 시각 기록
      await client.query(
        "UPDATE payments SET status = 'DONE', payment_key = $1, approved_at = now() WHERE id = $2",
        [paymentKey, payment.id],
      );
      await client.query('COMMIT');

      res.json({ status: 'DONE', orderId, amount: payment.amount });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }),
);

/**
 * @swagger
 * /webhooks/toss:
 *   post:
 *     summary: 토스 결제 webhook 수신 (서버 간 호출 — 토스가 호출)
 *     description: "토스 서버가 호출하는 server-to-server 엔드포인트입니다. 서명(tosspayments-webhook-signature) 검증이 포함되어 직접 호출 테스트 대상이 아니며, 검증 로직은 자동 테스트(tossWebhook.test.ts)로 검증됩니다."
 *     tags: [webhook]
 *     responses:
 *       200:
 *         description: 수신 완료
 *       400:
 *         description: 원본 바디 없음
 *       401:
 *         description: 유효하지 않은 서명
 */

app.post(
  '/webhooks/toss',
  asyncHandler(async (req, res) => {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (!rawBody) return res.status(400).end();

    // ① 서명 검증 (위조·재전송 차단)
    const valid = verifyWebhookSignature(
      rawBody,
      {
        signature: req.header('tosspayments-webhook-signature'),
        transmissionTime: req.header('tosspayments-webhook-transmission-time'),
      },
      process.env.TOSS_WEBHOOK_SECRET!,
    );
    if (!valid) return res.status(401).json({ error: '유효하지 않은 서명' });

    // ② 결제 상태 이벤트만 처리 (스키마가 허용하는 상태로만 동기화)
    const { eventType, data } = req.body ?? {};
    const allowed = ['DONE', 'CANCELED', 'FAILED'];
    if (eventType === 'PAYMENT_STATUS_CHANGED' && data?.orderId && allowed.includes(data?.status)) {
      await pool.query('UPDATE payments SET status = $1 WHERE order_uid = $2', [
        data.status,
        data.orderId,
      ]);
    }

    // ③ 10초 내 200 반환 (안 주면 토스가 최대 7회 재시도)
    res.status(200).json({ received: true });
  }),
);

// 업로드 도메인 (routes/services로 분리)
app.use(uploadsRouter);


// 포인트 도메인 (routes/service/repository로 분리)
app.use(pointsRouter);

app.use((req, res) => {
  res.status(404).json({ error: '요청하신 경로를 찾을 수 없습니다' });
});

app.use(errorHandler);

export default app;
