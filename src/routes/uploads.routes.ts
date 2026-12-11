import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { authenticateToken } from '../middleware/auth';
import { asyncHandler } from '../middleware/asyncHandler';
import { uploadImage, uploadLimiter, detectImageExt } from '../upload';
import { saveUploadedImage, getImageUrl } from '../services/upload.service';
import { BadRequestError } from '../errors/AppError';

const router = Router();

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
 *                   example: 3f2a-webp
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
router.post(
  '/uploads',
  authenticateToken,
  uploadLimiter,
  (req: Request, res: Response, next: NextFunction) => {
    uploadImage(req, res, async (err: unknown) => {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: '파일이 너무 큽니다 (최대 2MB)' });
      }
      if (err) return res.status(400).json({ error: '업로드 실패' });
      if (!req.file) return res.status(400).json({ error: '파일(image)이 없습니다' });
      if (!detectImageExt(req.file.buffer)) {
        return res.status(400).json({ error: '허용되지 않은 형식 (jpg/png/webp만)' });
      }
      try {
        const filename = await saveUploadedImage(req.file.buffer);
        res.status(201).json({ filename });
      } catch (e) {
        next(e); // AppError(400) 또는 저장 실패(→500) → 중앙 에러 핸들러로
      }
    });
  },
);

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
router.get(
  '/uploads/:key',
  authenticateToken,
  asyncHandler(async (req: Request, res: Response) => {
    const { key } = req.params;
    // key는 uuid.webp 형식만 허용 (enumeration·경로조작 방어)
    if (
      typeof key !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/.test(key)
    ) {
      throw new BadRequestError('잘못된 key 형식');
    }
    const url = await getImageUrl(key);
    res.json({ url });
  }),
);

export default router;
