// tossWebhook.ts - 토스 webhook 서명 검증
import crypto from 'crypto';

const FIVE_MIN_MS = 5 * 60 * 1000;

export function verifyWebhoosSignature(
  rawBody: Buffer,
  headers: { signature?: string; transmissionTime?: string },
  secret: string,
  now: number = Date.now(), // 테스트에서 시각 고정용
): boolean {
  const { signature, transmissionTime } = headers;
  if (!signature || !transmissionTime) return false;

  // ① 재전송 방어: 전송시각이 5분 이내 인가
  const sentAt = new Date(transmissionTime).getTime();
  if (Number.isNaN(sentAt) || Math.abs(now - sentAt) > FIVE_MIN_MS) return false;

  // ② 서명 계산: HMAC-SHA256( rawBody + ":" + 전송시각 , secret )
  const payload = Buffer.concat([rawBody, Buffer.from(`:${transmissionTime}`)]);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64');
  const expectedBuf = Buffer.from(expected);

  // ③ 헤더의 서명들(v1:..., 쉼표로 여러 개 가능)과 상수시간 비교
  return signature.split(',').some((part) => {
    const value = part.trim().replace(/^v1:/, '');
    const candidate = Buffer.from(value);
    return (
      candidate.length === expectedBuf.length && crypto.timingSafeEqual(candidate, expectedBuf)
    );
  });
}
