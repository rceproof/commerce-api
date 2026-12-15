import { body, validationResult } from 'express-validator';

// PostgreSQL INTEGER 최대값 — 넘는 값은 DB가 거부해 500이 나므로 입력 단계에서 400으로 막음
export const PG_INT_MAX = 2_147_483_647;

// 본문 정수 필드 — 배열부터 거부한 뒤 범위 검사
// (express-validator는 배열이 오면 요소마다 검사해서 [2]도 정수로 통과시킴)
export const intField = (field: string, max: number, message: string) =>
  body(field)
    .not()
    .isArray()
    .withMessage(message)
    .bail()
    .isInt({ min: 1, max })
    .withMessage(message);

// 검증 결과 — 응답에는 필드명과 메시지만 (입력값 value를 되돌려주면 비밀번호가 응답에 노출됨)
export const checkInput = validationResult.withDefaults({
  formatter: (error) => ({
    path: error.type === 'field' ? error.path : undefined,
    msg: error.msg,
  }),
});
