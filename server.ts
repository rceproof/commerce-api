import cluster, { type Worker } from 'cluster';
import express, { Request, Response, NextFunction, RequestHandler } from 'express';
import pool from './db';
import { DatabaseError } from 'pg';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import ms from 'ms';
import { body, param, query, validationResult } from 'express-validator';
import swaggerUi from 'swagger-ui-express';
import swaggerJsdoc from 'swagger-jsdoc';
import { randomUUID } from 'crypto';
import * as tossClient from './tossClient';
import { verifyWebhookSignature } from './tossWebhook';
import multer from 'multer';
import { uploadImage, uploadLimiter, detectImageExt, reencodeImage } from './upload';
import { storage } from './storage/storageService';

declare global {
  namespace Express {
    interface Request {
      user: { userId: number };
    }
  }
}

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

// 타이밍 공격 방어용 더미 해시: 없는 이메일 로그인 시에도 compare를 수행해
// 응답 시간으로 계정 존재 여부가 노출되지 않게 함
const DUMMY_HASH = bcrypt.hashSync('dummy_password', 12);

function authenticateToken(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: '인증 토큰이 필요합니다' });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET!, { algorithms: ['HS256'] }) as {
      userId: number;
    };
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(403).json({ error: '유효하지 않은 토큰입니다' });
  }
}

const loginLimiter = rateLimit({
  windowMs: ms('15m'), // 15분
  max: 5, // IP당 15분에 5회까지
  message: { error: '로그인 시도가 너무 많습니다. 잠시 후 다시 시도해주세요' },
  standardHeaders: true,
  legacyHeaders: false,
  // 테스트에선 기본 skip (블록마다 유저 생성 시 제한 누적 방지), 전용 테스트만 opt-in
  skip: () => process.env.NODE_ENV === 'test' && process.env.RATE_LIMIT_IN_TEST !== 'true',
});

const signupLimiter = rateLimit({
  windowMs: ms('1h'), // 1시간
  max: 10, // 1시간에 10회
  message: { error: '회원가입 시도가 너무 많습니다. 잠시 후 다시 시도해주세요' },
  standardHeaders: true,
  legacyHeaders: false,
});

const asyncHandler =
  (fn: RequestHandler): RequestHandler =>
  (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);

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
  apis: [process.env.NODE_ENV === 'production' ? './dist/server.js' : './server.ts'],
});

// 포트폴리오: 운영에서도 API 문서 공개 (ENABLE_DOCS=false면 끔)
if (process.env.ENABLE_DOCS !== 'false') {
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));
}

app.get('/', (req, res) => {
  res.send('환영합니다! Commerce API 입니다');
});

/**
 * @swagger
 * /signup:
 *   post:
 *    summary: 회원 가입
 *    tags: [인증]
 *    requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: object
 *            required: [email, password]
 *            properties:
 *              email:
 *                type: string
 *                example: test@example.com
 *              password:
 *                type: string
 *                example: test1234
 *    responses:
 *     201:
 *       description: 회원가입 성공
 *     400:
 *       description: 입력값 검증 실패
 *     409:
 *       description: 이미 존재하는 이메일
 */

app.post(
  '/signup',
  signupLimiter,
  // 대소문자·공백 정규화로 중복 계정 방지
  body('email').isEmail().withMessage('올바른 이메일 형식이 아닙니다').normalizeEmail(),
  body('password').isLength({ min: 8 }).withMessage('비밀번호는 8자 이상이어야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const { email, password } = req.body;

    const hashedPassword = await bcrypt.hash(password, 12);

    const result = await pool.query(
      'INSERT INTO users (email, password) VALUES ($1, $2) RETURNING id, email, created_at',
      [email, hashedPassword],
    );
    res.status(201).json(result.rows[0]);
  }),
);

/**
 * @swagger
 * /login:
 *   post:
 *     summary: 로그인
 *     tags: [인증]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:
 *                 type: string
 *                 example: test@example.com
 *               password:
 *                 type: string
 *                 example: test1234
 *     responses:
 *       200:
 *         description: 로그인 성공
 *       400:
 *         description: 입력값 검증 실패
 *       401:
 *         description: 인증 실패
 */

app.post(
  '/login',
  loginLimiter,
  // 저장된 이메일이 정규화돼 있으므로 조회 이메일도 동일하게 정규화
  body('email').notEmpty().withMessage('email은 필수입니다').normalizeEmail(),
  body('password').notEmpty().withMessage('password는 필수입니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { email, password } = req.body;

    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    const user = result.rows[0];

    // 이메일이 없어도 더미 해시로 compare를 돌려 응답 시간을 맞춤 (타이밍 공격 방어)
    const hashToCompare = user ? user.password : DUMMY_HASH;
    const isMatch = await bcrypt.compare(password, hashToCompare);

    if (!user || !isMatch) {
      return res.status(401).json({ error: '이메일 또는 비밀번호가 올바르지 않습니다' });
    }
    const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET!, {
      expiresIn: '1h',
    });

    res.json({ token });
  }),
);

/**
 * @swagger
 * /me:
 *   get:
 *    summary: 내 정보 조회
 *    tags: [인증]
 *    security:
 *      - bearerAuth: []
 *    responses:
 *      200:
 *        description: 사용자 정보 반환
 *      401:
 *        description: 토큰 없음
 *      403:
 *        description: 토큰 검증 실패
 */

app.get('/me', authenticateToken, (req, res) => {
  res.json({ user: req.user });
});

/**
 * @swagger
 * /products:
 *  get:
 *   summary: 상품 목록 조회
 *   tags: [상품]
 *   responses:
 *     200:
 *       description: 상품 목록 반환
 */

app.get(
  '/products',
  asyncHandler(async (req, res) => {
    const result = await pool.query('SELECT * FROM products ORDER BY id');
    res.json(result.rows);
  }),
);

/**
 * @swagger
 * /products/{id}:
 *    get:
 *      summary: 상품 상세 조회
 *      tags: [상품]
 *      parameters:
 *        - in: path
 *          name: id
 *          required: true
 *          schema:
 *            type: integer
 *          description: 상품 ID
 *      responses:
 *        200:
 *          description: 상품 정보 반환
 *        400:
 *          description: 잘못된 ID 형식
 *        404:
 *          description: 상품 없음
 */

app.get(
  '/products/:id',
  param('id').isInt({ min: 1 }).withMessage('id는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const id = Number(req.params.id);

    const result = await pool.query('SELECT * FROM products WHERE id = $1', [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: '상품을 찾을 수 없습니다' });
    }

    res.json(result.rows[0]);
  }),
);

/**
 * @swagger
 * /orders:
 *   get:
 *    summary: 내 주문 목록 조회 (페이지네이션)
 *    tags: [주문]
 *    security:
 *      - bearerAuth: []
 *    parameters:
 *      - in: query
 *        name: page
 *        schema:
 *          type: integer
 *          default: 1
 *        description: 페이지 번호 (1부터)
 *      - in: query
 *        name: limit
 *        schema:
 *          type: integer
 *          default: 20
 *          maximum: 100
 *        description: 페이지당 개수 (최대 100)
 *    responses:
 *      200:
 *        description: 주문 목록 + 페이지 메타(total, totalPages) 반환
 *      401:
 *        description: 토큰 없음
 *      403:
 *        description: 토큰 검증 실패
 */

app.get(
  '/orders',
  authenticateToken,
  query('page').optional().isInt({ min: 1 }).withMessage('page는 1 이상의 정수여야 합니다').toInt(),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 })
    .withMessage('limit은 1~100 사이의 정수여야 합니다')
    .toInt(),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const offset = (page - 1) * limit;
    const userId = req.user.userId;

    // 전체 개수 ( 전체 페이지 수 계산용)
    const countResult = await pool.query('SELECT COUNT(*) FROM orders WHERE user_id = $1', [
      userId,
    ]);
    const total = Number(countResult.rows[0].count);

    // 해당 페이지 데이터만 (IDOR 방어: userId는 토큰에서)
    // paid: 이 주문에 DONE 결제가 있는지 — payments 테이블 EXISTS 조회로 결제완료 여부 계산
    const result = await pool.query(
      `SELECT *,
              EXISTS (
                SELECT 1 FROM payments p
                WHERE p.order_id = orders.order_id AND p.status = 'DONE'
              ) AS paid
         FROM orders WHERE user_id = $1 ORDER BY order_id LIMIT $2 OFFSET $3`,
      [userId, limit, offset],
    );

    res.json({
      data: result.rows,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    });
  }),
);

/**
 * @swagger
 * /orders/{id}:
 *   get:
 *    summary: 주문 상세 조회
 *    tags: [주문]
 *    security:
 *      - bearerAuth: []
 *    parameters:
 *      - in: path
 *        name: id
 *        required: true
 *        schema:
 *          type: integer
 *        description: 주문 ID
 *    responses:
 *      200:
 *        description: 주문 정보 반환
 *      401:
 *        description: 토큰 없음
 *      403:
 *        description: 토큰 검증 실패
 *      404:
 *        description: 주문 없음 (타인 주문도 404 - IDOR 방어)
 */

app.get(
  '/orders/:id',
  authenticateToken,
  param('id').isInt({ min: 1 }).withMessage('id는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const orderId = Number(req.params.id);

    // IDOR 방어: 본인 소유의 주문만 조회
    const result = await pool.query('SELECT * FROM orders WHERE order_id = $1 AND user_id = $2', [
      orderId,
      req.user.userId,
    ]);

    if (result.rows.length === 0) {
      // 본인 소유가 아니거나 존재하지 않는 주문은 404 반환 (403이면 주문 존재 여부를 확인할 수 있음)
      return res.status(404).json({ error: '주문을 찾을 수 없습니다' });
    }

    res.json(result.rows[0]);
  }),
);

/**
 * @swagger
 * /orders:
 *   post:
 *      summary: 주문 생성 (결제)
 *      tags: [주문]
 *      security:
 *        - bearerAuth: []
 *      requestBody:
 *        required: true
 *        content:
 *          application/json:
 *            schema:
 *              type: object
 *              required: [productId, quantity]
 *              properties:
 *                productId:
 *                  type: integer
 *                  example: 2
 *                quantity:
 *                  type: integer
 *                  example: 1
 *      responses:
 *        201:
 *          description: 주문 생성 성공
 *        400:
 *          description: 입력값 검증 실패 또는 포인트 부족
 *        401:
 *          description: 토큰 없음
 *        403:
 *          description: 토큰 검증 실패
 *        404:
 *          description: 상품 없음
 */

app.post(
  '/orders',
  authenticateToken,
  body('productId').isInt({ min: 1 }).withMessage('productId는 1 이상의 정수여야 합니다'),
  body('quantity')
    .isInt({ min: 1, max: 1000 })
    .withMessage('quantity는 1~1000 사이의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { productId, quantity } = req.body;
    const userId = req.user.userId;

    const client = await pool.connect();
    try {
      // 상품 조회 (BEGIN 전 = 트랜잭션 밖, 단 try 안이라 에러는 잡힘)
      const productResult = await client.query('SELECT name, price FROM products WHERE id = $1', [
        productId,
      ]);
      if (productResult.rows.length === 0) {
        return res.status(404).json({ error: '상품을 찾을 수 없습니다' });
      }
      const { name, price } = productResult.rows[0];
      const total = price * quantity;

      await client.query('BEGIN');

      // 포인트 행 잠금(FOR UPDATE) + 잔액 확인
      const userResult = await client.query('SELECT points FROM users WHERE id = $1 FOR UPDATE', [
        userId,
      ]);
      if (userResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: '사용자를 찾을 수 없습니다' });
      }
      if (userResult.rows[0].points < total) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '포인트가 부족합니다' });
      }

      //포인트 차감
      await client.query('UPDATE users SET points = points - $1 WHERE id = $2', [total, userId]);

      //주문 생성
      const orderResult = await client.query(
        'INSERT INTO orders (user_id, product_id, product, quantity, total) VALUES ($1, $2, $3, $4, $5) RETURNING *',
        [userId, productId, name, quantity, total],
      );

      await client.query('COMMIT');
      res.status(201).json(orderResult.rows[0]);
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

/**
 * @swagger
 * /uploads:
 *   post:
 *     summary: 이미지 업로드
 *     tags: [업로드]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [image]
 *             properties:
 *               image:
 *                 type: string
 *                 format: binary
 *                 description: jpg/png/webp 이미지 (최대 2MB)
 *     responses:
 *       201:
 *         description: 업로드 성공 (재인코딩된 webp 저장)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 filename:
 *                   type: string
 *                   example: 3f2a....webp
 *       400:
 *         description: 파일 없음 · 허용되지 않은 형식 · 이미지 처리 실패
 *       401:
 *         description: 인증 실패
 *       413:
 *         description: 파일 용량 초과 (최대 2MB)
 *       429:
 *         description: 업로드 요청 과다 (rate limit)
 *       500:
 *         description: 저장 실패 (서버 오류)
 */

app.post('/uploads', authenticateToken, uploadLimiter, (req: Request, res: Response) => {
  uploadImage(req, res, async (err: unknown) => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: '파일이 너무 큽니다 (최대 2MB)' });
    }
    if (err) return res.status(400).json({ error: '업로드 실패' });
    if (!req.file) return res.status(400).json({ error: '파일(image)이 없습니다' });
    if (!detectImageExt(req.file.buffer)) {
      return res.status(400).json({ error: '허용되지 않은 형식 (jpg/png/webp만)' });
    }
    // 1) 재인코딩 실패 = 클라이언트 잘못(손상·과대 이미지) → 400
    let clean: Buffer;
    try {
      clean = await reencodeImage(req.file.buffer);
    } catch (e) {
      console.error('[upload] 재인코딩 실패:', e);
      return res.status(400).json({ error: '이미지 처리 실패 (손상·과대 이미지)' });
    }

    // 2) 저장 실패 = 서버 잘못(S3·권한·네트워크) → 500, 원인은 로그에만
    try {
      const filename = await storage.save(clean, 'webp');
      res.status(201).json({ filename });
    } catch (e) {
      console.error('[upload] 저장 실패:', e);
      return res.status(500).json({ error: '업로드 처리 실패' });
    }
  });
});

/**
 * @swagger
 * /uploads/{key}:
 *   get:
 *     summary: 업로드 이미지 조회 (presigned URL 발급)
 *     tags: [업로드]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: key
 *         required: true
 *         schema:
 *           type: string
 *         description: 저장된 파일 key (uuid.webp)
 *     responses:
 *       200:
 *         description: 조회 성공 (5분 유효 presigned URL 반환)
 *       400:
 *         description: 잘못된 key 형식
 *       401:
 *         description: 인증 실패
 *       404:
 *         description: 파일 없음
 */
app.get('/uploads/:key', authenticateToken, async (req: Request, res: Response) => {
  const { key } = req.params;
  // key는 uuid.webp 형식만 허용 (enumeration·경로조작 방어)
  if (
    typeof key !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/.test(key)
  ) {
    return res.status(400).json({ error: '잘못된 key 형식' });
  }

  try {
    const url = await storage.getUrl(key);
    res.json({ url });
  } catch (e) {
    console.error('[uploads:get] URL 발급 실패:', e);
    return res.status(404).json({ error: '파일 없음' });
  }
});

/**
 * @swagger
 * /orders/{id}:
 *  delete:
 *    summary: 주문 취소 (환불)
 *    tags: [주문]
 *    security:
 *      - bearerAuth: []
 *    parameters:
 *      - in: path
 *        name: id
 *        required: true
 *        schema:
 *          type: integer
 *        description: 주문 ID
 *    responses:
 *      200:
 *        description: 취소 성공 (환불 금액 반환)
 *      401:
 *        description: 토큰 없음
 *      403:
 *        description: 토큰 검증 실패
 *      404:
 *        description: 주문 없음 (이미 취소됨/타인 주문 포함 - 이중환불 방어)
 */

app.delete(
  '/orders/:id',
  authenticateToken,
  param('id').isInt({ min: 1 }).withMessage('id는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const orderId = Number(req.params.id);
    const userId = req.user.userId;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 취소 대상 조회 + 행 잠금: 본인 것 + 아직 'active'인 것만 (이미 취소된 건 안 잡힘)
      const orderResult = await client.query(
        "SELECT total FROM orders WHERE order_id = $1 AND user_id = $2 AND status = 'active' FOR UPDATE",
        [orderId, userId],
      );

      if (orderResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: '취소할 주문을 찾을 수 없습니다' });
      }
      const { total } = orderResult.rows[0];

      // 주문 취소 (soft delete)
      await client.query("UPDATE orders SET status = 'cancelled' WHERE order_id = $1", [orderId]);

      // 포인트 환불
      await client.query('UPDATE users SET points = points + $1 WHERE id = $2', [total, userId]);

      await client.query('COMMIT');
      res.json({ message: '주문이 취소되었습니다', refunded: total });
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
 * /points/charge:
 *  post:
 *    summary: 포인트 충전
 *    tags: [포인트]
 *    security:
 *      - bearerAuth: []
 *    requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: object
 *            required: [amount]
 *            properties:
 *              amount:
 *                type: integer
 *                example: 100000
 *    responses:
 *      200:
 *        description: 충전 성공 (잔액 반환)
 *      400:
 *        description: 입력값 검증 실패
 *      401:
 *        description: 토큰 없음
 *      403:
 *        description: 토큰 검증 실패
 */

app.post(
  '/points/charge',
  authenticateToken,
  // 1건 입력 방어: 1 이상의 정수 + 1회 과도 입력/오버플로우 방어 (보유 한도 자체는 아래 SQL에서 누적 검사)
  body('amount')
    .isInt({ min: 1, max: 2000000 })
    .withMessage('amount는 1 이상 200만 이하의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

    const { amount } = req.body;
    const userId = req.user.userId;

    //    테스트용 충전: 실서비스에서는 PG(포트원/토스 등)에
    //    결제 완료를 server-to-server로 검증한 뒤에만 적립해야 함
    //    (클라이언트의 "결제 완료"를 신뢰하지 않는 것이 핵심)
    // 원자적 증가: 현재 포인트에 amount 더함 (동시 충전도 안전하게 누적)
    // 선불 포인트 보유 한도: 전자금융거래법 기명식 선불전자지급수단 200만원 기준
    // 충전 후 잔액이 200만 이하일 때만 원자적으로 증가 (조회 후 UPDATE의 race condition 방어)
    const result = await pool.query(
      'UPDATE users SET points = points + $1 WHERE id = $2 AND points + $1 <= 2000000 RETURNING points',
      [amount, userId],
    );

    if (result.rows.length === 0) {
      // UPDATE 0건: 보유 한도 초과 또는 유저 없음 - 둘을 구분
      const exists = await pool.query('SELECT 1 FROM users WHERE id = $1', [userId]);
      if (exists.rows.length === 0) {
        return res.status(404).json({ error: '사용자를 찾을 수 없습니다' });
      }
      return res.status(409).json({ error: '충전 후 보유 한도(200만)를 초과했습니다' });
    }

    res.json({ points: result.rows[0].points });
  }),
);

/**
 * @swagger
 * /points/use:
 *  post:
 *    summary: 포인트 사용 (차감)
 *    tags: [포인트]
 *    security:
 *      - bearerAuth: []
 *    requestBody:
 *      required: true
 *      content:
 *        application/json:
 *          schema:
 *            type: object
 *            required: [amount]
 *            properties:
 *              amount:
 *                type: integer
 *                example: 50000
 *    responses:
 *      200:
 *        description: 사용 성공 (잔액 반환)
 *      400:
 *        description: 입력값 검증 실패 또는 포인트 부족
 *      401:
 *        description: 토큰 없음
 *      403:
 *        description: 토큰 검증 실패
 */

app.post(
  '/points/use',
  authenticateToken,
  body('amount').isInt({ min: 1 }).withMessage('amount는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const { amount } = req.body;
    const userId = req.user.userId;

    // 원자적 차감: 잔액 충분할 때만(WHERE points >= $1 차감 - 확인+차감을 한 쿼리로 (레이스컨디션 방어))
    const result = await pool.query(
      'UPDATE users SET points = points - $1 WHERE id = $2 AND points >= $1 RETURNING points',
      [amount, userId],
    );

    if (result.rows.length === 0) {
      // 0건 = 잔액 부족 (WHERE 조건에 안 맞아 아무것도 안 바뀜)
      return res.status(400).json({ error: '포인트가 부족합니다' });
    }

    res.json({ points: result.rows[0].points });
  }),
);

app.use((req, res) => {
  res.status(404).json({ error: '요청하신 경로를 찾을 수 없습니다' });
});

// 로그에 개인정보(이메일)를 남기지 않기 위한 마스킹: user@example.com → u***@example.com
function maskEmail(email?: string): string {
  if (!email || typeof email !== 'string') return '(unknown)';
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  return `${local.slice(0, 1)}***@${domain}`;
}

app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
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
  // 이메일 중복 (예상된 상황) — 평문 대신 마스킹하여 기록 후 409 반환
  if (err instanceof DatabaseError && err.code === '23505') {
    console.warn(`중복 이메일 가입 시도: ${maskEmail(req.body?.email)}`);
    return res.status(409).json({ error: '이미 가입된 이메일입니다' });
  }
  // 그 외 예기치 못한 서버 오류만 전체 로깅 후 500 반환
  console.error(err);
  res.status(500).json({ error: '서버 오류가 발생했습니다' });
});

if (require.main === module) {
  if (cluster.isPrimary) {
    // 워커마다 DB 풀이 생기므로 워커수 X DB_POOL_MAX < Postgre max_connections(기본 100) 유지
    const numWorkers = Number(process.env.WORKERS) || 4;
    console.log(`Primary ${process.pid} - 워커 ${numWorkers}개 포크`);
    for (let i = 0; i < numWorkers; i++) cluster.fork();

    cluster.on('exit', (worker: Worker) => {
      console.log(`워커 ${worker.process.pid} 종료 → 재포크`);
      cluster.fork();
    });
  } else {
    app.listen(3000, () => {
      console.log('서버 실행중 http://localhost:3000');
    });
  }
}

export default app;
