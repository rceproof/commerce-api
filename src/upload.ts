// upload.ts - 파일 업로드 보안 로직
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import sharp from 'sharp';
import { sharedStore } from './middleware/rateLimiters';

const MAX_SIZE = 2 * 1024 * 1024; // 2MB

// 1. multer 메모리에 올림(디스크 X) + 용량 제한
export const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_SIZE },
}).single('image');

// 2. 업로드 횟수 제한: 1시간에 20회 (테스트에선 skip)
export const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1hour
  max: 20,
  store: sharedStore('upload'),
  message: { error: '업로드 요청이 너무 많습니다' },
  skip: () => process.env.NODE_ENV === 'test',
});

// 3. 매직바이트 검사: 실제 파일 시그니처로 판별 (확장자·content-type 위조 방어)
export function detectImageExt(buf: Buffer): 'jpg' | 'png' | 'webp' | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
    return 'png';
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  )
    return 'webp';
  return null;
}

// 4. sharp 재인코딩: 픽셀 폭탄 방어 + 회전보정 + 리사이즈 + webp 변환 (숨은 payload 제거)
export async function reencodeImage(buf: Buffer): Promise<Buffer> {
  return sharp(buf, { limitInputPixels: 24_000_000 }) // 약 24MP 초과 시 거부(메모리 폭탄 방어)
    .rotate() // EXIF 방향 보정
    .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 }) // webp 변환 + 품질 80
    .toBuffer();
}
