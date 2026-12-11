import { reencodeImage } from '../upload';
import { storage } from '../storage/storageService';
import { BadRequestError, NotFoundError } from '../errors/AppError';

// 업로드 버퍼를 재인코딩(안전화) 후 저장하고 저장 key 반환
export async function saveUploadedImage(buffer: Buffer): Promise<string> {
  let clean: Buffer;
  try {
    clean = await reencodeImage(buffer);
  } catch {
    // 재인코딩 실패 = 손상·과대 이미지 (클라이언트 잘못) → 400
    throw new BadRequestError('이미지 처리 실패 (손상·과대 이미지)');
  }
  // 저장 실패(S3·권한·네트워크)는 안 잡음 → 서버 오류로 전파(중앙 핸들러가 500+로깅)
  return storage.save(clean, 'webp');
}

// 저장된 key에 대한 조회용 presigned URL 발급
export async function getImageUrl(key: string): Promise<string> {
  try {
    return await storage.getUrl(key);
  } catch {
    throw new NotFoundError('파일 없음');
  }
}
