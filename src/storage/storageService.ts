import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl as presign } from '@aws-sdk/s3-request-presigner';

export interface StorageService {
  save(buffer: Buffer, ext: string): Promise<string>;
  getUrl(key: string): Promise<string>;
}

// 로컬 디스크 (개발용)
class LocalStorage implements StorageService {
  private dir = path.join(process.cwd(), 'uploads');
  async save(buffer: Buffer, ext: string): Promise<string> {
    await fs.mkdir(this.dir, { recursive: true });
    const filename = `${randomUUID()}.${ext}`; // 원본명 안 씀 → path traversal·덮어쓰기 방지
    await fs.writeFile(path.join(this.dir, filename), buffer);
    return filename;
  }
  async getUrl(key: string): Promise<string> {
    return `/local-uploads/${key}`; // 로컬 정적 서빙 경로 (개발용)
  }
}

// S3 (운영용) — 비공개 버킷, presigned URL로만 조회
class S3Storage implements StorageService {
  private client = new S3Client({ region: process.env.AWS_REGION });
  private bucket = process.env.S3_BUCKET!;

  async save(buffer: Buffer, ext: string): Promise<string> {
    const key = `${randomUUID()}.${ext}`;
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: buffer,
        ContentType: `image/${ext}`,
      }),
    );
    return key;
  }

  async getUrl(key: string): Promise<string> {
    const cmd = new GetObjectCommand({ Bucket: this.bucket, Key: key });
    return presign(this.client, cmd, { expiresIn: 300 }); // 5분 유효
  }
}

function createStorage(): StorageService {
  if (process.env.STORAGE_DRIVER === 's3') {
    return new S3Storage();
  }
  return new LocalStorage();
}
export const storage = createStorage();
