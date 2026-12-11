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

// 404 — 리소스를 찾을 수 없음
export class NotFoundError extends AppError {
  constructor(message = '찾을 수 없습니다') {
    super(404, message);
  }
}
