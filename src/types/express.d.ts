// Express Request에 인증된 사용자 정보를 얹는 전역 타입 보강
declare global {
  namespace Express {
    interface Request {
      user: { userId: number };
    }
  }
}

export {};
