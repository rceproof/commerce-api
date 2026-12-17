import { Router } from 'express';
import { body, param, query } from 'express-validator';
import { authenticateToken } from '../middleware/auth';
import { asyncHandler } from '../middleware/asyncHandler';
import * as orderService from '../services/order.service';
import { PG_INT_MAX, intField, checkInput } from '../utils/validators';

const router = Router();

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
router.get(
  '/orders',
  authenticateToken,
  query('page').optional().isInt({ min: 1 }).withMessage('page는 1 이상의 정수여야 합니다').toInt(),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 })
    .withMessage('limit은 1~100 사이의 정수여야 합니다')
    .toInt(),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const result = await orderService.listOrders(req.user.userId, page, limit);
    res.json(result);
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
router.get(
  '/orders/:id',
  authenticateToken,
  param('id').isInt({ min: 1, max: PG_INT_MAX }).withMessage('id는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const order = await orderService.getOrder(Number(req.params.id), req.user.userId);
    res.json(order);
  }),
);

/**
 * @swagger
 * /orders:
 *   post:
 *      summary: 주문 생성 (포인트 또는 카드)
 *      description: "paymentMethod가 point면 포인트를 차감해 바로 결제 완료, card면 포인트 없이 미결제 주문을 만듭니다. 미결제 주문은 [결제 데모](/checkout.html)에서 카드로 결제하거나, POST /orders/{id}/point-payment로 포인트 결제할 수 있습니다."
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
 *                paymentMethod:
 *                  type: string
 *                  enum: [point, card]
 *                  default: point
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
router.post(
  '/orders',
  authenticateToken,
  intField('productId', PG_INT_MAX, 'productId는 1 이상의 정수여야 합니다'),
  intField('quantity', 1000, 'quantity는 1~1000 사이의 정수여야 합니다'),
  body('paymentMethod')
    .optional()
    .not()
    .isArray()
    .withMessage('paymentMethod는 point 또는 card여야 합니다')
    .bail()
    .isIn(['point', 'card'])
    .withMessage('paymentMethod는 point 또는 card여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const { productId, quantity, paymentMethod = 'point' } = req.body;
    const order = await orderService.createOrder(
      req.user.userId,
      productId,
      quantity,
      paymentMethod,
    );
    res.status(201).json(order);
  }),
);

/**
 * @swagger
 * /orders/{id}/point-payment:
 *  post:
 *    summary: 미결제 주문을 포인트로 결제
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
 *        description: 결제 완료 (paid = 사용한 포인트, points = 남은 포인트)
 *      400:
 *        description: 포인트 부족
 *      401:
 *        description: 토큰 없음
 *      403:
 *        description: 토큰 검증 실패
 *      404:
 *        description: 주문 없음 (취소됨/타인 주문 포함)
 *      409:
 *        description: 이미 포인트나 카드로 결제한 주문
 *      503:
 *        description: 앞선 카드 결제의 승인 여부를 확인하지 못함 (같은 요청으로 재시도)
 */
router.post(
  '/orders/:id/point-payment',
  authenticateToken,
  param('id').isInt({ min: 1, max: PG_INT_MAX }).withMessage('id는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const result = await orderService.payWithPoints(Number(req.params.id), req.user.userId);
    res.json({ message: '포인트로 결제했습니다', ...result });
  }),
);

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
 *        description: 취소 성공 (refunded = 돌려준 포인트, cardRefunded = 환불한 카드 금액)
 *      401:
 *        description: 토큰 없음
 *      403:
 *        description: 토큰 검증 실패
 *      404:
 *        description: 주문 없음 (이미 취소됨/타인 주문 포함 - 이중환불 방어)
 *      409:
 *        description: 자동으로 환불할 수 없는 결제
 *      502:
 *        description: 토스가 카드 환불 거부 (주문은 취소되지 않음)
 *      503:
 *        description: 카드 환불 결과를 확인하지 못함 (같은 요청으로 재시도)
 */
router.delete(
  '/orders/:id',
  authenticateToken,
  param('id').isInt({ min: 1, max: PG_INT_MAX }).withMessage('id는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    // refunded = 돌려준 포인트, cardRefunded = 환불한 카드 금액
    const result = await orderService.cancelOrder(Number(req.params.id), req.user.userId);
    res.json({ message: '주문이 취소되었습니다', ...result });
  }),
);

export default router;
