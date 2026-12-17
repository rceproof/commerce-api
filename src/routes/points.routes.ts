import { Router } from 'express';
import { authenticateToken } from '../middleware/auth';
import { asyncHandler } from '../middleware/asyncHandler';
import * as pointService from '../services/point.service';
import { PG_INT_MAX, intField, checkInput } from '../utils/validators';

const router = Router();

/**
 * @swagger
 * /points/charge:
 *  post:
 *    summary: 포인트 충전 시작 (카드 결제)
 *    description: "충전할 결제를 만들고 토스 주문번호를 발급합니다. 포인트는 카드 결제가 승인된 뒤(POST /payments/confirm)에 지급됩니다. 전체 플로우는 [결제 데모](/checkout.html)에서 테스트하세요."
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
 *                minimum: 1000
 *                maximum: 2000000
 *                example: 100000
 *    responses:
 *      201:
 *        description: 충전 결제 생성 (order_uid, amount 반환 - 프론트엔드 토스 SDK로 전달)
 *      400:
 *        description: 입력값 검증 실패 (1,000 ~ 200만)
 *      401:
 *        description: 토큰 없음
 *      403:
 *        description: 토큰 검증 실패
 *      409:
 *        description: 충전하면 보유 한도(200만) 초과
 */
router.post(
  '/points/charge',
  authenticateToken,
  intField('amount', 2000000, '충전 금액은 1,000원 이상 200만 원 이하의 정수여야 합니다', 1000),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const payment = await pointService.startCharge(req.user.userId, req.body.amount);
    res.status(201).json(payment);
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
router.post(
  '/points/use',
  authenticateToken,
  intField('amount', PG_INT_MAX, 'amount는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const { amount } = req.body;
    const points = await pointService.usePoints(req.user.userId, amount);
    res.json({ points });
  }),
);

export default router;
