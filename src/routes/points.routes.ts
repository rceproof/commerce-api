import { Router } from 'express';
import { body, validationResult } from 'express-validator';
import { authenticateToken } from '../middleware/auth';
import { asyncHandler } from '../middleware/asyncHandler';
import * as pointService from '../services/point.service';

const router = Router();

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
router.post(
  '/points/charge',
  authenticateToken,
  // 1 이상 200만 이하 정수 (1회 과도 입력·오버플로우 방어, 보유 한도 누적 검사는 SQL에서)
  body('amount')
    .isInt({ min: 1, max: 2000000 })
    .withMessage('amount는 1 이상 200만 이하의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const { amount } = req.body;
    const points = await pointService.chargePoints(req.user.userId, amount);
    res.json({ points });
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
  body('amount').isInt({ min: 1 }).withMessage('amount는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const { amount } = req.body;
    const points = await pointService.usePoints(req.user.userId, amount);
    res.json({ points });
  }),
);

export default router;
