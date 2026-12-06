import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';

export interface StorageService {
  save(buffer: Buffer, ext: string): Promise<string>;
}

class LocalStorage implements StorageService {
  private dir = path.join(process.cwd(), 'uploads');
  async save(buffer: Buffer, ext: string): Promise<string> {
    await fs.mkdir(this.dir, { recursive: true });
    const filename = `${randomUUID()}.${ext}`; // 원본명 안 씀 → path traversal·덮어쓰기 방지
    await fs.writeFile(path.join(this.dir, filename), buffer);
    return filename;
  }
}

function createStorage(): StorageService {
  if (process.env.STORAGE_DRIVER === 's3') {
    throw new Error('STORAGE_DRIVER=s3 아직 미구현 (AWS 셋업 시 추가)');
  }
  return new LocalStorage();
}
export const storage = createStorage();
