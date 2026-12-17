import { Router, Request } from 'express';
import { body } from 'express-validator';
import { authenticateToken } from '../middleware/auth';
import { asyncHandler } from '../middleware/asyncHandler';
import * as paymentService from '../services/payment.service';
import { PG_INT_MAX, intField, checkInput } from '../utils/validators';

const router = Router();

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
router.post(
  '/payments',
  authenticateToken,
  intField('orderId', PG_INT_MAX, 'orderId는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const payment = await paymentService.startPayment(req.user.userId, req.body.orderId);
    res.status(201).json(payment);
  }),
);

/**
 * @swagger
 * /payments/confirm:
 *  post:
 *    summary: 결제 승인 (주문 결제·포인트 충전 공용, 금액 대조 + 토스 최종 승인)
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
 *        description: 결제 승인 성공 (포인트 충전이면 points = 충전 후 잔액)
 *      400:
 *        description: 입력 검증 실패 또는 금액 불일치
 *      404:
 *        description: 결제 정보 없음
 *      409:
 *        description: 이미 처리된 결제 또는 포인트 보유 한도 초과
 *      502:
 *        description: 토스 승인 거부
 */
router.post(
  '/payments/confirm',
  authenticateToken,
  // 길이 상한 = DB 컬럼 크기 (payment_key VARCHAR(200), order_uid VARCHAR(64))
  body('paymentKey')
    .isString()
    .isLength({ min: 1, max: 200 })
    .withMessage('paymentKey는 1~200자 문자열이어야 합니다'),
  body('orderId') // 토스 orderId = payments.order_uid
    .isString()
    .isLength({ min: 1, max: 64 })
    .withMessage('orderId는 1~64자 문자열이어야 합니다'),
  intField('amount', PG_INT_MAX, 'amount는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const { paymentKey, orderId, amount } = req.body;
    const result = await paymentService.confirmPayment(req.user.userId, {
      paymentKey,
      orderId,
      amount,
    });
    res.json(result);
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
 *       503:
 *         description: 토스 결제 조회 실패 (토스가 나중에 다시 전송)
 */
router.post(
  '/webhooks/toss',
  asyncHandler(async (req: Request, res) => {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    if (!rawBody) return res.status(400).end();

    const valid = await paymentService.handleTossWebhook(
      rawBody,
      {
        signature: req.header('tosspayments-webhook-signature'),
        transmissionTime: req.header('tosspayments-webhook-transmission-time'),
      },
      req.body,
    );
    if (!valid) return res.status(401).json({ error: '유효하지 않은 서명' });

    res.status(200).json({ received: true });
  }),
);

export default router;
