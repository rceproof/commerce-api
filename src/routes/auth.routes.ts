import { Router } from 'express';
import { body } from 'express-validator';
import { authenticateToken } from '../middleware/auth';
import { asyncHandler } from '../middleware/asyncHandler';
import { loginLimiter, signupLimiter } from '../middleware/rateLimiters';
import * as authService from '../services/auth.service';
import { checkInput } from '../utils/validators';

const router = Router();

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
router.post(
  '/signup',
  signupLimiter,
  // 문자열만 허용 (배열이면 요소마다 검사돼 통과함) + 대소문자·공백 정규화로 중복 계정 방지
  body('email')
    .isString()
    .bail()
    .isEmail()
    .withMessage('올바른 이메일 형식이 아닙니다')
    .normalizeEmail(),
  body('password')
    .isString()
    .bail()
    .isLength({ min: 8 })
    .withMessage('비밀번호는 8자 이상이어야 합니다'),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const { email, password } = req.body;
    const user = await authService.signup(email, password);
    res.status(201).json(user);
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
router.post(
  '/login',
  loginLimiter,
  // 저장된 이메일이 정규화돼 있으므로 조회 이메일도 동일하게 정규화
  body('email').isString().bail().notEmpty().withMessage('email은 필수입니다').normalizeEmail(),
  body('password').isString().bail().notEmpty().withMessage('password는 필수입니다'),
  asyncHandler(async (req, res) => {
    const errors = checkInput(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }
    const { email, password } = req.body;
    const token = await authService.login(email, password);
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
 *        description: 회원번호(userId)·이메일·보유 포인트 반환
 *      401:
 *        description: 토큰 없음
 *      403:
 *        description: 토큰 검증 실패
 *      404:
 *        description: 사용자 없음
 */
router.get(
  '/me',
  authenticateToken,
  asyncHandler(async (req, res) => {
    res.json({ user: await authService.getProfile(req.user.userId) });
  }),
);

export default router;
