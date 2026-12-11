import { RequestHandler } from 'express';

// async 라우트에서 throw된 에러를 next(err)로 넘겨 중앙 에러 핸들러로 보냄
// (없으면 async 함수의 throw가 Express에 안 잡혀 요청이 멈춤)
export const asyncHandler =
  (fn: RequestHandler): RequestHandler =>
  (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);
