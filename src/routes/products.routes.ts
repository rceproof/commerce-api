import { Router } from 'express';
import { param } from 'express-validator';
import { asyncHandler } from '../middleware/asyncHandler';
import * as productService from '../services/product.service';
import { PG_INT_MAX, checkInput } from '../utils/validators';

const router = Router();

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
router.get(
  '/products',
  asyncHandler(async (req, res) => {
    const products = await productService.listProducts();
    res.json(products);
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
router.get(
  '/products/:id',
  param('id').isInt({ min: 1, max: PG_INT_MAX }).withMessage('id는 1 이상의 정수여야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const id = Number(req.params.id);
    const product = await productService.getProduct(id);
    res.json(product);
  }),
);

export default router;
