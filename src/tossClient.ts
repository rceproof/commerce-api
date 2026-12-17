// tossClient.ts — 토스 결제 API 어댑터
// fetch·Basic 인증·토스 네이밍을 한 곳에 격리 → confirm은 "성공/거절/결과 불명"만 알면 됨 + 테스트 시 목킹 가능

const TOSS_PAYMENTS_API = 'https://api.tosspayments.com/v1/payments';

// 토스 문서에 승인 API 권장값은 없음 (자동결제·조회 API는 최소 60초 권장)
// 응답을 무한정 기다리며 DB 잠금을 쥐고 있지 않도록 상한을 두고, 넘으면 결제 조회로 확인
const CONFIRM_TIMEOUT_MS = 30_000;
const CANCEL_TIMEOUT_MS = 30_000;
const LOOKUP_TIMEOUT_MS = 10_000;
export const WEBHOOK_LOOKUP_TIMEOUT_MS = 5_000; // 토스가 웹훅 응답을 10초까지 기다리므로 더 짧게

// 응답을 못 받았거나 이런 응답이면 "승인됐을 수도 있음" → 실패로 단정하지 않고 결제 조회로 확인
const RESULT_UNKNOWN_CODES = [
  'IDEMPOTENT_REQUEST_PROCESSING', // 같은 멱등키 요청이 아직 처리 중
  'ALREADY_PROCESSED_PAYMENT', // 이미 처리된 결제 (앞선 승인이 성공했을 수 있음)
  'ALREADY_PROCESSING_REQUEST', // 이미 처리 중인 요청
];

export type TossConfirmResult =
  | { ok: true; data: Record<string, unknown> } // 승인 성공 (+ 토스 응답)
  | { ok: false; unknown?: false; message?: string } // 토스가 명확히 거절 (+ 사유)
  | { ok: false; unknown: true; message: string }; // 결과 불명 (타임아웃·네트워크·5xx 등)

// message = 사용자에게 보여줄 토스 사유, reason = 로그용 오류 코드
export type TossCancelResult = { ok: true } | { ok: false; message?: string; reason: string };

export type TossPaymentLookup =
  | { ok: true; payment: { orderId: string; status: string; totalAmount: number } }
  | { ok: false; notFound?: boolean; message: string }; // notFound = 토스에 없는 결제

function authHeader() {
  return 'Basic ' + Buffer.from(process.env.TOSS_SECRET_KEY! + ':').toString('base64');
}

// 결제 승인 — 재시도는 같은 멱등키 → 토스가 다시 처리하지 않고 첫 응답을 그대로 돌려줌
export async function confirmPayment(params: {
  paymentKey: string;
  orderId: string; // = payments.order_uid (토스 규약상 orderId)
  amount: number;
}): Promise<TossConfirmResult> {
  let res: Response;
  try {
    res = await fetch(`${TOSS_PAYMENTS_API}/confirm`, {
      method: 'POST',
      headers: {
        Authorization: authHeader(),
        'Content-Type': 'application/json',
        'Idempotency-Key': `confirm-${params.orderId}`,
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(CONFIRM_TIMEOUT_MS),
    });
  } catch (err) {
    // 타임아웃·네트워크 오류 — 요청이 토스에 도착해 승인됐을 수 있음
    return { ok: false, unknown: true, message: (err as Error).name };
  }

  if (res.ok) {
    const data = await res.json().catch(() => ({}));
    return { ok: true, data };
  }

  const errBody = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
  if (res.status >= 500 || RESULT_UNKNOWN_CODES.includes(errBody.code ?? '')) {
    return { ok: false, unknown: true, message: errBody.code ?? `HTTP ${res.status}` };
  }
  return { ok: false, message: errBody.message };
}

// 결제 전액 취소 (카드 환불 요청) — cancelAmount를 안 보내면 전액 취소
// 멱등키는 일부러 안 붙임: 일시적 오류 응답까지 저장돼 재시도해도 같은 오류만 돌아올 수 있음
// 전액 취소는 두 번 보내도 토스가 "이미 취소됨"으로 거절하므로 이중 환불은 안 됨
export async function cancelPayment(
  paymentKey: string,
  cancelReason: string,
): Promise<TossCancelResult> {
  try {
    const res = await fetch(`${TOSS_PAYMENTS_API}/${encodeURIComponent(paymentKey)}/cancel`, {
      method: 'POST',
      headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ cancelReason }),
      signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
    });
    if (res.ok) return { ok: true };
    const errBody = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
    return { ok: false, message: errBody.message, reason: errBody.code ?? `HTTP ${res.status}` };
  } catch (err) {
    // 타임아웃·네트워크 오류 — 이미 취소됐을 수 있음 (호출한 쪽에서 결제 조회로 확인)
    return { ok: false, reason: (err as Error).name };
  }
}

// 결제 조회 — 승인·취소 결과를 모를 때 토스에 기록된 실제 상태 확인
export async function getPayment(
  paymentKey: string,
  timeoutMs = LOOKUP_TIMEOUT_MS,
): Promise<TossPaymentLookup> {
  try {
    const res = await fetch(`${TOSS_PAYMENTS_API}/${encodeURIComponent(paymentKey)}`, {
      headers: { Authorization: authHeader() },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { ok: false, notFound: res.status === 404, message: `HTTP ${res.status}` };
    }
    const payment = (await res.json()) as {
      orderId: string;
      status: string;
      totalAmount: number;
    };
    return { ok: true, payment };
  } catch (err) {
    return { ok: false, message: (err as Error).name };
  }
}
