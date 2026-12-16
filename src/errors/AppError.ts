// 애플리케이션 도메인 에러 — HTTP 상태코드를 들고 다녀 중앙 핸들러가 그대로 응답에 사용
export class AppError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = new.target.name; // 하위 클래스명이 그대로 name에 (BadRequestError 등)
  }
}

// 400 — 클라이언트 요청 자체가 잘못됨 (손상 이미지, 형식 오류 등)
export class BadRequestError extends AppError {
  constructor(message = '잘못된 요청입니다') {
    super(400, message);
  }
}

// 401 — 인증 실패 (자격 증명 불일치)
export class UnauthorizedError extends AppError {
  constructor(message = '인증에 실패했습니다') {
    super(401, message);
  }
}

// 404 — 리소스를 찾을 수 없음
export class NotFoundError extends AppError {
  constructor(message = '찾을 수 없습니다') {
    super(404, message);
  }
}

// 409 — 현재 상태와 충돌 (보유 한도 초과 등)
export class ConflictError extends AppError {
  constructor(message = '요청이 현재 상태와 충돌합니다') {
    super(409, message);
  }
}

// 503 — 토스 승인·취소 결과를 확인하지 못함 (상태를 그대로 둠 → 같은 요청으로 재시도 가능)
export class PaymentPendingError extends AppError {
  constructor(message = '결제 결과를 확인하지 못했습니다. 잠시 후 다시 시도해주세요') {
    super(503, message);
  }
}

// 502 — 외부 결제 게이트웨이(토스)가 승인·취소를 거부. detail에 원인 메시지
export class PaymentGatewayError extends AppError {
  constructor(
    public readonly detail?: string,
    message = '결제 승인 실패',
  ) {
    super(502, message);
  }
}
