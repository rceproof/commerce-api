import { detectImageExt } from '../src/upload';

describe('detectImageExt - 매직바이트 검사', () => {
  it('JPG 시그니처(ff d8 ff)를 jpg로 판별', () => {
    const buf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(detectImageExt(buf)).toBe('jpg');
  });

  it('PNG 시그니처(89 50 4e 47)를 png로 판별', () => {
    const buf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(detectImageExt(buf)).toBe('png');
  });

  it('WEBP 시그니처(RIFF...WEBP)를 webp로 판별', () => {
    const buf = Buffer.from([
      0x52,
      0x49,
      0x46,
      0x46, // RIFF
      0x00,
      0x00,
      0x00,
      0x00, // 크기(무관)
      0x57,
      0x45,
      0x42,
      0x50, // WEBP
    ]);
    expect(detectImageExt(buf)).toBe('webp');
  });

  it('위조 파일(텍스트를 이미지로 위장) → null', () => {
    const buf = Buffer.from('this is not an image', 'utf-8');
    expect(detectImageExt(buf)).toBeNull();
  });

  it('RIFF지만 WEBP가 아닌 경우(WAV) → null (RIFF만으론 통과 안 됨)', () => {
    const buf = Buffer.from([
      0x52,
      0x49,
      0x46,
      0x46, // RIFF
      0x00,
      0x00,
      0x00,
      0x00,
      0x57,
      0x41,
      0x56,
      0x45, // WAVE (WEBP 아님)
    ]);
    expect(detectImageExt(buf)).toBeNull();
  });

  it('너무 짧은 버퍼 → null (길이 체크)', () => {
    const buf = Buffer.from([0xff, 0xd8]); // jpg 시그니처 잘림
    expect(detectImageExt(buf)).toBeNull();
  });
});
