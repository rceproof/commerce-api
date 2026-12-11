import crypto from 'crypto';
import { verifyWebhookSignature } from '../src/tossWebhook';

const SECRET = 'test_webhook_secret_1234';

// 테스트가 "진짜 토스"인 척 서명을 직접 만든다
function sign(rawBody: Buffer, time: string, secret = SECRET) {
  const payload = Buffer.concat([rawBody, Buffer.from(`:${time}`)]);
  return 'v1:' + crypto.createHmac('sha256', secret).update(payload).digest('base64');
}

describe('verifyWebhookSignature (토스 webhook 서명 검증)', () => {
  const rawBody = Buffer.from(
    JSON.stringify({ eventType: 'PAYMENT_STATUS_CHANGED', data: { orderId: 'abc' } }),
  );
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  it('올바른 서명 → true', () => {
    const h = { signature: sign(rawBody, nowIso), transmissionTime: nowIso };
    expect(verifyWebhookSignature(rawBody, h, SECRET, now)).toBe(true);
  });

  it('위조 서명 → false', () => {
    const h = {
      signature: 'v1:' + Buffer.from('forged').toString('base64'),
      transmissionTime: nowIso,
    };
    expect(verifyWebhookSignature(rawBody, h, SECRET, now)).toBe(false);
  });

  it('다른 비밀키로 만든 서명 → false', () => {
    const h = { signature: sign(rawBody, nowIso, 'wrong_secret'), transmissionTime: nowIso };
    expect(verifyWebhookSignature(rawBody, h, SECRET, now)).toBe(false);
  });

  it('전송시각 5분 초과(재전송) → false', () => {
    const h = { signature: sign(rawBody, nowIso), transmissionTime: nowIso };
    expect(verifyWebhookSignature(rawBody, h, SECRET, now + 6 * 60 * 1000)).toBe(false);
  });

  it('헤더 누락 → false', () => {
    expect(verifyWebhookSignature(rawBody, {}, SECRET, now)).toBe(false);
  });

  it('본문이 1바이트라도 바뀌면 → false (변조 탐지)', () => {
    const h = { signature: sign(rawBody, nowIso), transmissionTime: nowIso };
    const tampered = Buffer.from(
      JSON.stringify({ eventType: 'PAYMENT_STATUS_CHANGED', data: { orderId: 'XYZ' } }),
    );
    expect(verifyWebhookSignature(tampered, h, SECRET, now)).toBe(false);
  });
});
