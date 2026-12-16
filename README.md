# Commerce API

토스페이먼츠 PG를 연동해 결제·포인트 트랜잭션을 다루는 커머스 백엔드 API.
보안 진단 경력을 살려 결제 위변조·동시성·접근통제를 서버에서 다층 방어하고, 레이어링 구조로 설계해 Docker로 EC2에 배포했습니다.

## 라이브 데모

EC2에 배포된 실제 서버에서 바로 체험할 수 있습니다.

|                       |                                                 |
| --------------------- | ----------------------------------------------- |
| **API 문서 (Swagger)** | https://commerce-api.rceproof.com/api-docs      |
| **결제 데모**          | https://commerce-api.rceproof.com/checkout.html |
| **테스트 계정**        | `test@example.com` / `test1234`                 |

**결제 데모 사용법**

1. 로그인 (토큰 자동 발급)
2. 내 주문 목록에서 미결제 주문 선택 → 결제 준비
3. 결제하기 → 토스 테스트 결제창에서 완료 → 해당 주문이 "결제완료"로 전환

> 토스 **테스트 모드**라 실제 결제는 일어나지 않습니다. 이미 결제완료된 주문을 다시 선택하면 `409`(중복 결제 방어)를 직접 확인할 수 있습니다.

## 아키텍처

### 시스템 구성

모든 구성요소를 Docker Compose로 묶어 EC2 단일 인스턴스에 배포. TLS는 nginx에서 종료하고, 외부에는 80·443만 공개한다. app은 Node cluster로 워커를 여러 개 띄운다.

```mermaid
flowchart TD
    Client["브라우저"]
    Toss["<b>토스페이먼츠</b><br/>외부 PG"]

    subgraph EC2["AWS EC2 · Docker Compose"]
        Certbot["<b>certbot</b><br/>Let's Encrypt 자동 갱신"]
        Nginx["<b>nginx</b><br/>TLS 종료 · HSTS<br/>80 → 443 리다이렉트"]

        subgraph App["app · Node.js / Express"]
            Routes["<b>routes</b><br/>HTTP 입출력 · 입력 검증"]
            Service["<b>services</b><br/>비즈니스 규칙 · 트랜잭션"]
            Repo["<b>repositories</b><br/>SQL"]
        end

        DB[("<b>PostgreSQL 16</b>")]
    end

    S3["<b>AWS S3</b><br/>비공개 버킷"]

    Client -->|"HTTPS :443"| Nginx
    Certbot -.->|"인증서 공유 볼륨"| Nginx
    Toss -.->|"webhook"| Nginx
    Nginx -->|"HTTP :3000 (내부망)"| App
    Routes --> Service
    Service --> Repo
    Repo -->|":5432 (내부망)"| DB
    Toss <-->|"결제 승인 요청 · 응답"| Service
    Service -->|"이미지 저장 (IAM 역할)"| S3

    classDef edge fill:#E1F5EE,stroke:#0F6E56,color:#04342C
    classDef app fill:#EEEDFE,stroke:#534AB7,color:#26215C
    classDef data fill:#E6F1FB,stroke:#185FA5,color:#042C53
    classDef ext fill:#FAECE7,stroke:#993C1D,color:#4A1B0C
    classDef group fill:none,stroke:#888780
    class Nginx,Certbot edge
    class Routes,Service,Repo app
    class DB data
    class Toss,S3 ext
    class EC2,App group
```

### 계층별 방어

한 곳이 뚫려도 다음 계층에서 막히도록 방어를 나눠 배치했다.

| 계층         | 방어                                                                                  |
| ------------ | ------------------------------------------------------------------------------------- |
| 네트워크     | 80·443만 공개, SSH는 관리자 IP만 허용, app·DB 포트는 호스트에 노출하지 않음           |
| nginx        | TLS 1.2/1.3만 허용, HSTS, 보안 응답 헤더, 요청 본문 상한, 요청 ID 발급                |
| 미들웨어     | JWT 검증, rate limit(로그인·가입·업로드, 워커 간 공유), 요청 본문 크기 제한           |
| routes       | 입력 검증(express-validator — 정수 범위·배열 거부), 업로드 파일 형식 판별(매직바이트) |
| services     | 결제 금액 재대조, 주문 행 잠금으로 같은 주문의 승인 직렬화, webhook 서명 검증         |
| repositories | 파라미터화 쿼리, `user_id` 소유권 조건(IDOR 방어), `FOR UPDATE` 행 잠금               |
| DB           | UNIQUE 제약, 부분 유니크 인덱스(주문당 완료 결제 1개) — 앱 검사가 뚫려도 마지막 방어선 |
| 컨테이너     | 비권한 유저(`USER node`) 실행, 운영 의존성만 포함, 로그 회전                          |

### 애플리케이션 구조 (레이어링)

도메인별로 **routes → services → repositories** 3계층으로 분리. 책임이 한 방향으로만 의존한다.

- **의존 방향 단방향** — repository는 `req`/`res`를 모르고, service는 `express`를 모름 → service를 HTTP 없이 순수 함수 단위로 테스트·재사용 가능
- **트랜잭션 경계 = service** — "포인트 차감 + 주문 생성"처럼 한 단위로 성공/실패해야 하는 규칙을 service가 소유. repository의 읽기 함수는 `pool`, 트랜잭션 함수는 `client`(PoolClient)를 주입받아 구분
- **에러 처리 중앙화** — service가 `throw`한 도메인 에러(`AppError` 계열: 400/401/404/409/502)를 `asyncHandler`가 받아 **중앙 에러 미들웨어** 한 곳에서 상태코드로 매핑. 라우트마다 `try/catch`가 반복되던 것을 제거

```text
src/
├─ app.ts              앱 조립 (미들웨어·라우터 마운트, export)
├─ index.ts            진입점 (cluster + listen)
├─ routes/             HTTP 계층 (도메인별 라우터)
├─ services/           비즈니스 로직 + 트랜잭션
├─ repositories/       SQL 접근
├─ middleware/         auth · asyncHandler · errorHandler · rateLimiters · 요청 로깅(pino-http)
├─ errors/             AppError 및 도메인 에러(BadRequest·NotFound·Conflict·Unauthorized·PaymentGateway)
├─ storage/            StorageService (로컬↔S3 추상화)
├─ logger.ts           pino 로거 (구조화 로깅)
└─ db.ts · tossClient.ts · tossWebhook.ts · upload.ts · utils/
```

## 기술 스택

- TypeScript
- Node.js
- Express
- PostgreSQL

## 개발 환경

- 런타임: Node.js (Express)
- 데이터베이스: PostgreSQL
- API 테스트: Postman
- 버전 관리: Git / GitHub
- 배포: Docker, AWS EC2
- 의존성 보안: npm audit, Dependabot

## 실행 방법

```bash
npm install     # 의존성 설치
npm run build   # TypeScript → JavaScript (dist/)
npm start       # 운영 실행 (빌드된 dist/src/index.js — cluster)
npm run dev     # 개발 실행 (ts-node, 빌드 없이 바로)
```

필요한 환경변수(`.env`): `JWT_SECRET`, `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_NAME_TEST`, `TOSS_SECRET_KEY`, `TOSS_WEBHOOK_SECRET` · (선택) `STORAGE_DRIVER`(기본 `local`), `WORKERS`(cluster 워커 수, 기본 4), `DB_POOL_MAX`(워커당 DB 연결 수, 기본 10), `LOG_LEVEL`(기본 운영 `info`/개발 `debug`), `ENABLE_DOCS`(`false`면 API 문서 끔)

실행 후 http://localhost:3000 접속

## 구현 현황

- [x] Express 기반 REST API
- [x] 주문 생성 / 조회 / 취소(포인트 환불)
- [x] PostgreSQL 연동
- [x] 인증 / 인가 (JWT)
- [x] 결제 / 포인트 트랜잭션
- [x] 동시성 제어 (이중 결제·중복 차감 방어)
- [x] 접근 통제 (IDOR 방어 — userId + orderId 검증)
- [x] SQL 인젝션 방어 (파라미터화 쿼리)
- [x] 목록 페이지네이션 (`GET /orders`)
- [x] 레이어링 아키텍처 (routes / service / repository 3계층 분리)
- [x] 커스텀 에러 + 중앙 에러 미들웨어 (도메인 에러 → 상태코드 매핑 일원화)
- [x] 구조화 로깅 (pino — 요청별 req_id·method·status·userId JSON 로그, 토큰 redact)
- [x] 의존성 취약점 관리 (npm audit, Dependabot)
- [x] 배포 (Docker, AWS EC2)
- [x] HTTPS/TLS (도메인 연결, Let's Encrypt 인증서, nginx TLS 종료, 80→443 리다이렉트, HSTS, 인증서 자동갱신)
- [x] 배포 이미지 하드닝 (API 문서 노출 토글, 비권한 실행, 이미지 경량화)
- [x] 부하 테스트 (k6 — /orders ~2,300 RPS, 한계점·병목 분석)
- [x] 통합 테스트 (Jest — 인증·IDOR·트랜잭션·결제 동시성·입력 검증·webhook·업로드 시나리오 70건)
- [x] PG 결제 연동 (토스페이먼츠 — 결제 시작·승인, 멱등성 3겹, 변조 2중 방어)
- [x] webhook 수신 + 서명 검증 (HMAC-SHA256·재전송 방어·상태 동기화)
- [x] 파일 업로드 보안 (매직바이트 검증·sharp 재인코딩·스토리지 추상화)
- [x] 스토리지 추상화 + S3 전환 (IAM 역할 기반 키 없는 자격증명, presigned URL)

## 결제 (토스페이먼츠 PG 연동)

실제 PG(토스페이먼츠)와 연동한 결제 플로우. **결제는 돈이 확정되는 지점**이라 변조·중복·권한을 서버에서 다층 방어한다.

### 흐름

주문 → `POST /payments`(결제 시작, `order_uid` 발급) → 토스 결제창 → successUrl 리다이렉트(`paymentKey`) → `POST /payments/confirm`(최종 승인) → DONE

### 다층 방어

| 위협              | 방어                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| 금액 변조         | 결제 금액을 클라이언트가 아닌 **DB(`orders.total`)**에서 조회, 승인 시 DB값과 재대조 + 토스엔 DB값 전송(2중) |
| 중복 결제(멱등성) | **행 잠금(`FOR UPDATE`) + 상태 체크(`READY`만) + `payment_key UNIQUE`** 3겹                                  |
| 이중 승인         | 탭 2개로 같은 주문에 결제 2건을 만들어도 **주문 행을 먼저 잠그고(`FOR UPDATE OF o`) 완료 결제가 있으면 토스 호출 전 `409`** |
| DB 최종 방어      | **부분 유니크 인덱스**(`order_id` + `status = 'DONE'`) — 코드가 바뀌어도 한 주문에 완료 결제 2건은 저장 불가 |
| 취소된 주문       | 결제 시작·승인 모두 주문 상태를 확인해 **취소된 주문은 `409`**                                               |
| 권한(IDOR)        | `payments`를 `orders`와 조인해 **토큰의 `user_id` 소유 주문만** 승인                                         |
| 승인 위조         | 최종 승인은 **백엔드가 Secret Key로 server-to-server** — 클라이언트는 승인 불가                              |
| 동시 요청         | 주문 행 → 결제 행 순서로 잠가 같은 주문의 confirm을 하나씩 처리                                              |
| 승인 결과 불명    | 토스 호출에 **타임아웃(30초) + 주문별 `Idempotency-Key`**. 타임아웃·5xx·"이미 처리됨"이면 실패로 단정하지 않고 **결제 조회 API로 실제 상태 확인** → `DONE`(주문번호·금액 일치)이면 승인, `ABORTED`·`EXPIRED`면 실패, 그 외엔 `READY` 유지 후 `503`(같은 멱등키로 재시도) |

### 검증

- end-to-end: 결제창 → 카드 승인 → `200 DONE`
- 멱등성 실증: 승인 후 동일 요청 재전송 → `409`(이미 처리된 결제)
- 변조 방어: 클라이언트 금액 ≠ DB 금액 → `400`
- 트랜잭션: `BEGIN → 조회·잠금·검증·승인·기록 → COMMIT/ROLLBACK`으로 원자적 처리
- 자동 테스트: 결제 승인 15건 (tossClient 목킹) + tossClient 3건 (fetch 대역)
  - 성공·변조·중복·404·토스 거부
  - 같은 주문 결제 2건을 차례로·동시에 승인 → 1건만 성공, 토스 호출 1번
  - 취소된 주문의 결제 시작·승인 거부, DB 인덱스의 두 번째 완료 결제 거부, `paymentKey` 재사용 `409`
  - 승인 결과 불명 → 조회로 승인 확인 / 조회도 실패 시 `503` 후 재시도 승인 / `ABORTED`면 실패 / 조회 금액 불일치는 승인 불인정
  - 멱등키·타임아웃 헤더, 타임아웃·5xx·"이미 처리됨"은 결과 불명, 카드 거절은 거절로 분류
- 이중 승인 재현: 수정 전 코드에서 같은 주문 결제 2건이 모두 `200`(이중 승인)으로 실패하는 테스트를 먼저 만들고, 수정 후 통과 확인

### webhook 수신 (결제 상태 안전망)

승인됐는데 우리 서버가 응답을 못 받았거나, 결제가 만료·취소된 경우를 대비해 토스 webhook으로 결제 상태를 맞춘다. webhook은 인터넷에 공개된 엔드포인트라 **위조 요청을 먼저 차단**하고, 통과한 알림도 내용을 그대로 믿지 않고 **토스에 실제 상태를 조회해** 반영한다.

| 위협          | 방어                                                                         |
| ------------- | ---------------------------------------------------------------------------- |
| 위조 webhook  | `TOSS_WEBHOOK_SECRET`으로 **HMAC-SHA256 서명 검증** — 비밀키 없으면 위조 불가 |
| 재전송 공격   | 전송시각이 **5분 이내**인지 확인 — 가로챈 webhook 재전송 차단                 |
| timing attack | `crypto.timingSafeEqual` **상수시간 비교** — 응답시간으로 서명 유추 차단      |
| 늦게 온 알림  | 결제 조회 API로 **현재 상태·주문번호·금액 확인** 후 반영                      |
| 상태 되돌리기 | 허용된 방향으로만 변경(`READY → DONE/FAILED/CANCELED`, `DONE → CANCELED`) — 취소된 결제는 되살아나지 않음 |

- 서명 검증 실패 → `401`, 결제 조회 실패 → `503`(토스가 나중에 다시 전송), 성공 → `200`. 토스가 응답을 10초까지 기다리므로 조회 타임아웃은 5초
- 서명 검증은 자체 서명으로 **유닛 테스트 6건**(위조·재전송·변조·헤더누락), 상태 반영은 통합 테스트 7건(늦은 알림·금액 불일치·만료·취소·조회 실패)

### 트레이드오프

- 현재는 토스 승인 호출 동안 행 잠금을 유지한다. 대규모 트래픽에선 `PROCESSING` 상태로 커밋 후 외부 호출하는 방식으로 커넥션 점유를 줄일 수 있다.

## 파일 업로드 (보안)

이미지 업로드를 **다층 방어**로 처리한다. 업로드는 공격 표면이 넓어(확장자 위조, 압축 폭탄, 이미지에 숨긴 스크립트) 한 겹으로 막지 않는다.

`POST /uploads` (인증 필요) — 흐름: 인증 → rate limit → 용량/형식 검사 → 재인코딩 → 저장

| 위협                        | 방어                                                                                          |
| --------------------------- | --------------------------------------------------------------------------------------------- |
| 확장자·content-type 위조    | **매직바이트**(파일 시그니처)로 실제 형식 판별 — jpg/png/webp만 허용, SVG 등 차단             |
| 숨긴 payload(polyglot)      | **sharp 재인코딩** — 원본을 버리고 webp로 다시 생성, 이미지 외 데이터 제거                     |
| 압축 폭탄(decompression bomb) | `limitInputPixels`(~24MP)로 픽셀 수 상한 — 작은 용량이 메모리를 폭발시키는 것 방어            |
| 용량 남용                   | multer `fileSize` 2MB 제한 → 초과 시 `413` (nginx 상한은 3MB로 두어 판단은 앱이 함)            |
| 업로드 반복 남용            | `express-rate-limit` 1시간 20회 → 초과 시 `429` (cluster 워커 간 횟수 공유)                    |
| 경로 조작·덮어쓰기          | 저장 파일명을 `randomUUID`로 생성 — 원본 파일명 미사용                                         |
| 저장소 교체                 | `StorageService` 인터페이스로 추상화 — `STORAGE_DRIVER`로 로컬↔S3 전환 (어댑터 패턴)           |

- 매직바이트 유닛 테스트 6건 — jpg/png/webp 판별 + 텍스트·WAV(RIFF만)·짧은 버퍼 거부

## 테스트

Jest + Supertest + ts-jest 기반 테스트 **70건**. 기능뿐 아니라 **공격 시나리오**를 함께 검증한다.

### 커버리지

- 인증/인가: JWT 서명 검증, 토큰 변조(`userId` 변조·`alg:none`) 403 차단
- 접근 통제: IDOR — 타인 주문 조회 404
- 트랜잭션: 주문 취소 후 재취소 404(이중 환불 방어), 포인트 보유 한도(누적 잔액 200만) 409
- 결제 동시성: 같은 주문 결제 2건 동시 승인 시 1건만 성공, DB 인덱스의 중복 완료 결제 거부
- 결제 장애: 토스 응답 유실·타임아웃 시 실패로 단정하지 않고 결제 조회로 확인, 재시도 시 같은 멱등키
- 결제 webhook: 늦게 온 "완료" 알림이 취소된 결제를 되살리지 않음, 조회 금액 불일치는 반영 안 함
- 입력 방어: 페이지네이션 `limit` 상한 400, 요청 본문 10kb 초과 413, INTEGER 범위 초과·배열 입력 400, 검증 실패 응답에 입력값(비밀번호) 미포함
- 비정상 트래픽: 로그인 rate limiter 초과 429

### 전략

- **셋업은 팩토리, 검증은 실제 엔드포인트** — `createTestUser`가 SQL로 유저를 직접 생성(엔드포인트 우회 → 빠르고 격리, rate limiter 누적 무관). 실제 검증 대상은 실제 HTTP 엔드포인트로 호출.
- **테스트 환경 rate limiter 제어** — `skip`을 서버측 환경변수로만 게이트(`NODE_ENV==='test'`), 요청 변조로는 못 끔. 평소엔 skip, limiter 전용 테스트만 opt-in해 429를 검증.

```bash
npm test
```

## 로깅 / 관측성

`console.log` 대신 **pino**로 구조화(JSON) 로깅을 적용. 운영에서 "요청 하나 = 추적 가능한 로그"가 되도록 설계했다.

- **요청별 correlation id** — nginx가 요청마다 `$request_id`를 발급해 `X-Request-ID`로 앱에 넘기고(클라이언트가 보낸 값은 덮어씀), `pino-http`가 이를 `req.id`로 이어받아 `method`·`url`·`status`·`responseTime`·`userId`와 함께 기록. 같은 값이 **nginx 접근 로그(`rid=`)·앱 로그·응답 헤더**에 모두 남아, 사용자가 알려준 ID 하나로 nginx↔앱 로그를 묶어 추적 (nginx 없이 실행하면 앱이 UUID 발급)
- **에러 로그 상관관계** — 중앙 에러 핸들러가 `req.log`(요청별 child logger)로 기록 → "요청 완료 로그"와 "에러 로그"가 같은 `req_id`로 엮여 원인 추적이 쉬움
- **민감정보 redact** — 요청 헤더의 `authorization`(Bearer 토큰)·`cookie`를 로그에서 제거 (로그도 유출 경로라 info disclosure 방어)
- **환경별 출력** — 운영은 JSON stdout(컨테이너 로그 수집용, 12-factor), 개발은 `pino-pretty`로 가독성, 테스트는 silent로 노이즈 차단
- **로그 회전** — 모든 컨테이너 로그를 10MB × 3개까지만 보관 (기본 설정은 무한히 쌓여 디스크를 채움)

운영 요청 로그 예시:

```json
{"level":30,"time":1797045392926,"pid":44,"req":{"id":"dd95980a-b9ba-4114-a85a-a4d5ddb8f2a6","method":"GET","url":"/orders"},"res":{"statusCode":200},"responseTime":72,"userId":7,"msg":"request completed"}
```

## 성능

### 주문 조회 인덱스 최적화

- **대상:** `GET /orders` — `user_id`로 본인 주문 조회
- **측정:** 주문 50만 건 기준 `EXPLAIN ANALYZE`
  - 인덱스 전: Seq Scan, 약 **8.9ms**
  - 인덱스 후(`orders_user_id_idx`): Bitmap Index Scan, 약 **0.11ms**
  - → 약 **79배** 단축
- 인덱스 정의는 마이그레이션(`migrations/`)에 포함.

### N+1 조회 방지 설계

주문 목록에 상품명을 함께 보여줄 때, 주문마다 상품을 따로 조회하면 `1 + N`번의 쿼리(N+1 문제)가 발생한다. 이를 재현·비교해 설계를 검증했다. (`poc/n_plus_1_benchmark.js`)

- **측정:** 주문 78건을 가진 유저 기준

  | 방식                     | 쿼리 수 | 소요 시간 |
  | ------------------------ | ------- | --------- |
  | N+1 (주문마다 상품 조회) | 79번    | 24.3ms    |
  | JOIN (한 쿼리로 결합)    | 1번     | 0.9ms     |
  | 스냅샷 (현재 설계)       | 1번     | 0.7ms     |

- **선택: 스냅샷 설계** — 주문 생성 시 상품명을 `orders.product`에 저장해, 조회 시 상품 테이블을 보지 않는다.
- **이유:**
  - **성능** — 조회가 단일 쿼리로 끝나고 JOIN 비용조차 없음
  - **정확성** — 상품명·가격이 이후 변경돼도 주문은 **주문 당시의 값**을 그대로 보존 (주문 이력 왜곡 방지)
- **참고:** 위 수치는 앱·DB가 같은 로컬 환경 기준. 앱과 DB가 분리된 배포 환경에선 쿼리당 네트워크 왕복이 더해져 N+1과의 격차가 크게 벌어진다.

### 목록 페이지네이션

- `GET /orders`에 `page` / `limit` 쿼리 파라미터 지원 (기본 `page=1`, `limit=20`, `limit` 최대 100)
- `LIMIT` / `OFFSET`으로 페이지 단위 분할 → 응답 크기와 DB 부하를 낮춤
- 응답에 `total`, `totalPages` 메타데이터를 포함해 클라이언트 페이지 UI를 지원
- **참고(트레이드오프):** `OFFSET` 방식은 뒤쪽 페이지(높은 OFFSET)에서 건너뛸 행을 모두 읽어 성능이 저하됨. 트래픽 증가 시 keyset(커서) 방식으로 전환 가능.

### 부하 테스트 (k6)

`k6`로 가상 유저(VU)를 늘리며 처리량(RPS)·지연(p95)을 측정하고, **병목을 찾아 수평 확장으로 개선한 전 과정**을 기록한다. 스크립트는 `MAX_VUS`·`BASE_URL`·`WORKERS` 환경변수로 부하·대상·워커 수를 바꿀 수 있다. (`poc/load_orders.js`, `poc/load_products.js`)

**측정 환경:** 로컬(앱·DB·부하생성기 동일 머신), think-time 없이 연속 요청, 각 부하까지 램프업(stages).

#### 1) 단일 인스턴스 한계

| 대상                                       | 부하     | 처리량(RPS) | p95    | 실패율 |
| ------------------------------------------ | -------- | ----------- | ------ | ------ |
| `GET /products` (단순 조회)                | 100 VU   | ~5,000      | 17.8ms | 0%     |
| `GET /orders` (인증+페이지네이션, 50만 건) | 100 VU   | ~2,300      | 39ms   | 0%     |
| `GET /orders`                              | 1,100 VU | ~2,300      | 468ms  | 0%     |
| `GET /orders`                              | 1,150 VU | ~2,300      | 539ms  | 0%     |
| `GET /orders`                              | 1,500 VU | ~2,300      | 662ms  | 0%     |

- **처리량 상한 ≈ 2,300 RPS:** VU를 100→1,500으로 15배 늘려도 처리량은 일정하고 지연만 상승 — 전형적 포화 곡선.
- **SLO(p95<500ms) 한계 ≈ 1,100 VU:** 1,100(468ms) 통과 / 1,150(539ms) 초과 (이분탐색).
- **우아한 성능 저하:** 1,500 VU에서도 실패율 0% — 과부하에 터지지 않고 느려질 뿐.
- **인덱스 유효성:** 50만 건을 2,300 RPS로 조회하며 포화 전 p95 39ms — `user_id` 인덱스가 부하에서도 유효.

#### 2) 병목 분석 (가설 → 검증 → 재특정)

- 처리량 상한을 **DB 커넥션 풀(기본 10)**로 가설 → 풀 50으로 A/B 측정(`pg_stat_activity`로 연결 50개 적용 확인). **처리량 변화 없음 → 풀은 병목 아님.**
- `top`으로 재확인: 시스템 CPU **~92% idle**·DB도 한산한데 **단일 Node 프로세스가 CPU ~110%(코어 1개 포화)**.
- → 병목은 **Node의 싱글 스레드 이벤트 루프.** 한 프로세스가 코어 1개 이상 못 써, 나머지 코어가 놀아도 처리량이 막힌다. **해법은 수평 확장.**

#### 3) 수평 확장 (Node cluster)

`cluster` 모듈로 워커 프로세스를 늘려 놀던 코어를 활용. 워커 수(`WORKERS`)·풀 크기(`DB_POOL_MAX`)는 **곱이 Postgres `max_connections`(기본 100)를 넘지 않도록** 함께 조절(풀은 병목이 아니라 워커당 연결 수를 정하는 제약 변수).

| 워커 | 기동 명령                                 | 처리량 상한(RPS) | SLO 한계(VU) | 단일 대비 |
| ---- | ----------------------------------------- | ---------------- | ------------ | --------- |
| 1    | `WORKERS=1 npm start`                | ~2,300           | ~1,100       | 1×        |
| 4    | `WORKERS=4 npm start`                | ~7,300           | ~3,500       | 3.2×      |
| 8    | `WORKERS=8 npm start`                | ~10,400          | ~4,800       | 4.5×      |
| 10   | `DB_POOL_MAX=9 WORKERS=10 npm start` | ~11,100          | ~5,500       | 4.8×      |

> 각 측정의 부하: `k6 run -e MAX_VUS=<부하> poc/load_orders.js` (상한은 VU를 포화 지점까지 올려 측정). SLO 한계(VU)는 노이즈가 있어 근사치.

- **효과:** 워커 4개만으로 동일 부하(1,000 VU)에서 처리량 ~2,300 → ~7,300 RPS(**3.2배**), p95 473 → 138ms로 개선 — 싱글 스레드 병목을 수평 확장으로 돌파.
- **수익 감소(diminishing returns):** 워커를 늘릴수록 단계별 증가폭이 줄어듦(**3.2배 → 1.4배 → 1.07배**). 코어(32개)는 남지만 **부하생성기(k6)·DB가 앱과 같은 머신**이라, ~8워커 이후론 서버 워커보다 **테스트 셋업이 상한을 지배**.
- **교훈:** 수평 확장은 효과적이나 무한하지 않다. 실제 용량은 **부하생성기·DB를 분리한 환경**에서 재측정해야 정확하다.

## 보안 관리

### 의존성 취약점 패치 이력

- **2026-10-24** — `npm audit` 취약점 2건 패치
  - **body-parser** (High, GHSA-27r3-jxmh-p828): 압축 요청 본문 뒤 trailing bytes로 인한 DoS. `express.json()`이 gzip 본문을 해제하므로 실제 노출 경로가 존재해 우선 처리.
  - **ip-address** (Moderate, GHSA-rxp7-6hxx-x8q5): IPv6 파싱 2차 시간(ReDoS). 전이 의존성이며 앱에서 해당 파싱 경로를 사용하지 않아 위험은 낮으나 함께 상향.
  - 조치: `npm audit fix`(semver 호환) → 테스트 11건 통과 확인 → 재배포.

- **2026-11-13** — `npm audit` 취약점 21건 평가 (운영/개발 분리 + 도달성 분석)
  - 21건 중 18건은 개발 의존성(jest 계열)으로, 운영 이미지는 `npm ci --omit=dev` 빌드라 미포함.
  - 운영 경로 3건(`swagger-jsdoc` → `glob`/`minimatch`)은 기동 시 **고정 경로**만 읽어, 사용자 입력이 glob 패턴으로 유입되는 경로가 없음 → **HTTP 요청으로 도달 불가.**
  - `--force` 수정은 `swagger-jsdoc` 다운그레이드(6.3.0→6.2.8)·`jest` 구버전 회귀를 유발해 보류. 상위 패키지가 전이 의존성을 해소하면 상향, 사용 방식이 바뀌면 재평가.

- **2026-11-18** — 운영 경로 취약점 해소 (`overrides`로 전이 의존성 고정)
  - 11-13에서 도달 불가로 보류했던 운영 경로(`swagger-jsdoc` → `glob`/`minimatch`, moderate 2건)를, `swagger-jsdoc` 다운그레이드 없이 `package.json`의 `overrides`로 패치 버전 고정(`minimatch` 11.0.9, `glob` 14.0.6)해 해소.
  - 결과: `npm audit --omit=dev` **운영 취약점 0건**, 테스트 24건 통과.
  - 개발 의존성(`jest` → `picomatch` ReDoS, GHSA-fc5q-39xc-vjpf)은 **전 버전 영향·업스트림 패치 부재**이고 테스트 전용(`--omit=dev` 빌드라 운영 미포함)이라 수용. 패치 공개 시 상향.

- **2026-12-06** — 파일 업로드 의존성(`multer`·`sharp`) 추가 중 발견한 취약점 해결
  - **cross-spawn** (Critical, GHSA-ghv9-86vm-4v8m 외): Windows에서 배치파일 실행 시 command/argument injection. 빌드·개발 도구의 전이 의존성이고 런타임(Linux)에선 미사용이나, `npm audit fix`(semver 호환)로 선제 패치.
  - **minimatch** (Low, GHSA-3924-r96c-gp9w): shared matcher cache의 proto key 우회. `overrides`를 11.0.9 → **11.0.10**(패치판)으로 상향.
  - 결과: `npm audit` **0건**, 테스트 35건 통과.

### 자체 점검으로 찾은 결함 수정 (2026-12-15 ~ 12-16)

배포된 코드를 다시 읽고 테스트 DB에서 직접 재현해 찾은 결함. 이중 승인·입력 검증은 **수정 전 실패하는 테스트를 먼저 만들고** 고쳤다.

| 결함                         | 원인                                                                       | 조치                                                              |
| ---------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 같은 주문 이중 승인          | 탭 2개로 결제 2건을 만들면 결제 행이 달라 행 잠금이 서로를 막지 못함        | 공유 자원인 주문 행을 먼저 잠금 + 부분 유니크 인덱스              |
| 로그인 5회 제한이 20회로 동작 | rate limit 기본 저장소가 워커마다 따로 집계 (5회 × 워커 4개)               | `cluster-memory-store`로 Primary 한 곳에서 집계                   |
| 배열 이메일로 가입 성공      | express-validator가 배열을 요소별로 검사해 `["a@b.com"]`도 통과            | 배열부터 거부, 문자열 타입 확인 후 형식 검사                      |
| 검증 실패 시 비밀번호 반환   | 검증 오류 응답에 입력값(`value`)이 그대로 포함                              | 응답을 필드명·메시지만으로 제한                                   |
| 범위 초과 입력이 500         | INTEGER 상한(약 21억)을 넘는 값이 DB까지 도달                              | 입력 단계에서 상한 검사 → 400                                     |
| 결제 중복에 "이미 가입된 이메일" | 모든 UNIQUE 위반(23505)을 이메일 중복으로 응답                          | 제약 이름으로 구분해 응답                                         |
| 1~2MB 이미지 업로드 실패     | nginx 기본 본문 상한 1MB < 앱 상한 2MB                                     | nginx 상한 3MB, 크기 판단은 앱이 담당                             |
| 승인됐는데 실패로 기록될 수 있음 | 토스 응답 유실 후 재시도하면 "이미 처리된 결제"(400)를 거절로 보고 `FAILED` 기록. 타임아웃도 없어 응답이 없으면 DB 잠금을 계속 잡음 | 타임아웃 + 멱등키, 결과 불명이면 결제 조회 API로 실제 상태 확인 |
| 배포할 때 처리 중인 요청이 끊김 | 종료 신호(SIGTERM) 처리가 없어 컨테이너의 Node(PID 1)가 신호를 무시 → Docker가 10초 뒤 강제 종료 | 새 연결을 닫고 처리 중인 요청을 끝낸 뒤 종료 (앱 상한 45초, `stop_grace_period` 50초) |
| DB 연결이 끊기면 서버 프로세스가 죽음 | DB 연결의 `error` 이벤트를 받는 곳이 없음 | 연결마다 오류 핸들러 등록 → 로그만 남기고 다음 쿼리에서 새로 연결 |
| 늦게 온 "완료" webhook이 취소된 결제를 되살림 | 현재 상태를 보지 않고 알림에 적힌 상태로 덮어씀 | 알림은 신호로만 쓰고 토스 결제 조회로 확인, 허용된 방향으로만 변경 |

- **확인:** 이중 승인은 수정 전 `200, 200` → 수정 후 `200, 409`. 로그인 제한은 워커 4개로 띄워 22회 연속·20회 동시 요청 모두 정확히 5회만 통과. 종료 신호는 DB 잠금으로 멈춰 둔 요청이 있을 때 보내, 수정 전 응답 없이 끊김 → 수정 후 `200` 응답 뒤 종료.

### 배포 이미지 하드닝

운영 배포(Docker)를 공격자 관점으로 점검해 **공격면과 노출 정보를 최소화**했다.

| 항목            | 조치                                            | 효과                                                              |
| --------------- | ----------------------------------------------- | ----------------------------------------------------------------- |
| API 문서 노출   | `/api-docs`를 `ENABLE_DOCS=false`로 토글 (기본 공개 — 포트폴리오 데모용) | 문서는 정찰 표면이라 실제 운영에선 끄는 게 원칙. 데모 목적상 의도적으로 공개하되 env 한 줄로 차단 가능 |
| 불필요 코드     | `.dockerignore`에 `__tests__`, `poc`, 문서 제외 | 테스트·벤치 스크립트가 운영 이미지에 안 들어감                    |
| devDependencies | `npm ci --omit=dev`                             | jest·supertest 등 런타임에 불필요한 패키지 제외 (취약점 표면 ↓)   |
| 실행 권한       | `USER node` (root 대신 일반 유저)               | 컨테이너 내 RCE 시 권한 최소화 (CIS/K8s 기준)                     |
| 베이스 이미지   | `node:22` → `node:22-slim`                      | 이미지 약 1.1GB → **402MB**, OS 패키지 축소로 공격면 ↓            |

- **검증:** `docker compose up` 후 기동(`/` 200), 회원가입·로그인(bcrypt 정상), `ENABLE_DOCS=false` 설정 시 `/api-docs` **404**(차단 확인), 실행 유저 `node` 확인.

### JWT 토큰 정보 최소화

- **문제:** 로그인 토큰에 `userId`와 함께 `email`을 담고 있었음. JWT는 서명만 될 뿐 암호화되지 않아, 토큰을 가진 누구나 비밀키 없이 디코딩해 이메일을 읽을 수 있음. 반면 인가 로직은 `userId`만 사용하고 토큰의 `email`을 읽는 코드는 없었음.
- **조치:** 토큰에 `userId`만 담도록 변경 (불필요한 개인정보 노출 제거). 이메일은 DB에만 저장.
- **검증:** PostgreSQL 연동 테스트 14건 통과. 전체 API 요청 37건을 수정 전·후로 비교한 결과, 토큰과 `/me` 응답의 `email` 외 모든 응답 동일.
- **재현:** 비밀키 없이 토큰 페이로드가 열람되는 것을 확인하고, 변조 토큰(`userId` 변조, `alg:none`)은 서명 검증으로 403 차단됨을 검증. (`poc/jwt_tampering_attack.js`)
