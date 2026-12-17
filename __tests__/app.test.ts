import request from 'supertest';
import app from '../src/app';
import pool from '../src/db';
import { Client } from 'pg';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

async function createTestUser(email: string, password = 'password123#') {
  await pool.query('DELETE FROM users WHERE email = $1', [email]);
  const hash = await bcrypt.hash(password, 12);
  const { rows } = await pool.query(
    'INSERT INTO users (email, password) VALUES ($1, $2) RETURNING id',
    [email, hash],
  );
  const userId = rows[0].id;
  const token = jwt.sign({ userId }, process.env.JWT_SECRET!, { expiresIn: '1h' });
  return { userId, token };
}

// 포인트가 필요한 테스트 준비 (실제 충전은 카드 결제가 필요해 잔액을 직접 설정)
const setPoints = (userId: number, points: number) =>
  pool.query('UPDATE users SET points = $1 WHERE id = $2', [points, userId]);

describe('GET / (환영 응답)', () => {
  it('환영 메시지를 200으로 응답한다', async () => {
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.text).toContain('Commerce API');
  });
});

describe('GET /products (상품 목록)', () => {
  it('상품 목록을 배열로 200 응답한다', async () => {
    const res = await request(app).get('/products');

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });
});

describe('POST /signup, /login (회원가입, 로그인)', () => {
  const testUser = { email: 'authtest@example.com', password: 'password123#' };

  beforeAll(async () => {
    // 반복 가능하게: 이 테스트 유저가 이전 실행에서 남아있으면 먼저 지움
    await pool.query('DELETE FROM users WHERE email = $1', [testUser.email]);
  });

  it('회원가입 -> 201과 유저 정보를 반환하고 비밀번호는 노출하지 않는다', async () => {
    const res = await request(app).post('/signup').send(testUser);

    expect(res.status).toBe(201);
    expect(res.body).toHaveProperty('id');
    expect(res.body.email).toBe(testUser.email);
    expect(res.body).not.toHaveProperty('password'); // 비밀번호 노출 안됨
  });

  it('로그인 -> 200과 토큰을 반환한다', async () => {
    const res = await request(app).post('/login').send(testUser);

    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('token');

    // 서버 비밀키로 토큰을 검증(서명·만료)한 뒤, 페이로드에 개인정보가 없는지 확인
    const payload = jwt.verify(res.body.token, process.env.JWT_SECRET!);
    expect(payload).toHaveProperty('userId');
    expect(payload).toHaveProperty('exp'); // 만료 시각 포함 (없으면 jwt.verify가 만료를 검사하지 않음)
    expect(payload).not.toHaveProperty('email'); // 토큰에 이메일 미포함
  });
});

describe('GET /orders (토큰 인증 가드)', () => {
  // 변조 재료: 서버와 같은 비밀키로 서명한 정상 토큰 (로그인 시도 제한 15분 5회를 쓰지 않도록 직접 발급)
  const token = jwt.sign({ userId: 1 }, process.env.JWT_SECRET!, { expiresIn: '1h' });
  const encode = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url');

  it('토큰 없이 주문 목록 요청 시 401', async () => {
    const res = await request(app).get('/orders');

    expect(res.status).toBe(401);
  });

  it('잘못된 토큰으로 요청 시 403', async () => {
    const res = await request(app).get('/orders').set('Authorization', 'Bearer faketoken');

    expect(res.status).toBe(403);
  });

  it('정상 토큰으로 요청 시 200 (아래 변조 테스트의 기준)', async () => {
    const res = await request(app).get('/orders').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
  });

  it('페이로드(userId)를 변조한 토큰으로 요청 시 403 (서명 불일치)', async () => {
    const [header, payload, signature] = token.split('.');
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const tampered = encode({ ...decoded, userId: decoded.userId + 1 });

    const res = await request(app)
      .get('/orders')
      .set('Authorization', `Bearer ${header}.${tampered}.${signature}`);

    expect(res.status).toBe(403);
  });

  it('alg:none + 서명 제거 토큰으로 요청 시 403', async () => {
    const [, payload] = token.split('.');

    const res = await request(app)
      .get('/orders')
      .set('Authorization', `Bearer ${encode({ alg: 'none', typ: 'JWT' })}.${payload}.`);

    expect(res.status).toBe(403);
  });

  it('alg:none + 원래 서명 유지 토큰으로 요청 시 403', async () => {
    const [, payload, signature] = token.split('.');

    const res = await request(app)
      .get('/orders')
      .set(
        'Authorization',
        `Bearer ${encode({ alg: 'none', typ: 'JWT' })}.${payload}.${signature}`,
      );

    expect(res.status).toBe(403);
  });
});

describe('GET /orders (페이지네이션)', () => {
  const user = { email: 'pagination-test@example.com' };
  let token: string;

  beforeAll(async () => {
    const u = await createTestUser(user.email);
    token = u.token;

    // 주문 3개 생성 (페이지 나뉘는 걸 보려면 여러 건 필요)
    await setPoints(u.userId, 100000);

    for (let i = 0; i < 3; i++) {
      await request(app)
        .post('/orders')
        .set('Authorization', `Bearer ${token}`)
        .send({ productId: 2, quantity: 1 });
    }
  });

  it('limit만큼만 반환하고 페이지 메타를 포함한다', async () => {
    const res = await request(app)
      .get('/orders?page=1&limit=2')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.length).toBe(2); // limit=2라 2건만
    expect(res.body.total).toBe(3); // 총 3건 만들었으니
    expect(res.body.totalPages).toBe(2); // ceil(3/2) = 2
    expect(res.body.page).toBe(1);
    expect(res.body.limit).toBe(2);
  });

  it('page 2는 나머지 주문을 반환한다', async () => {
    const res = await request(app)
      .get('/orders?page=2&limit=2')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.length).toBe(1); // 3건 중 2페이지엔 1건
    expect(res.body.page).toBe(2);
  });

  it('limit이 100을 넘으면 400 (대량 추출 방어)', async () => {
    const res = await request(app).get('/orders?limit=101').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(400);
  });
});

describe('GET /orders/:id (IDOR 방어 주문 조회)', () => {
  const userA = { email: 'idor-a@example.com' };
  const userB = { email: 'idor-b@example.com' };
  let tokenA: string;
  let tokenB: string;
  let orderIdA: number;

  beforeAll(async () => {
    // 반복 가능하게: 이전 테스트 유저 정리
    const a = await createTestUser(userA.email);
    const b = await createTestUser(userB.email);
    tokenA = a.token;
    tokenB = b.token;

    await setPoints(a.userId, 100000);

    const orderRes = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ productId: 2, quantity: 1 });
    orderIdA = orderRes.body.order_id;
  });

  it('A와 B 토큰이 준비된다', () => {
    expect(tokenA).toBeDefined();
    expect(tokenB).toBeDefined();
  });

  it('A는 자기 주문을 조회할 수 있다 (200)', async () => {
    const res = await request(app)
      .get(`/orders/${orderIdA}`)
      .set('Authorization', `Bearer ${tokenA}`);

    expect(res.status).toBe(200);
    expect(res.body.order_id).toBe(orderIdA);
  });

  it('B는 A의 주문을 조회할 수 없다 (404)', async () => {
    const res = await request(app)
      .get(`/orders/${orderIdA}`)
      .set('Authorization', `Bearer ${tokenB}`);

    expect(res.status).toBe(404);
  });
});

describe('DELETE /orders/:id (주문 취소, 환불)', () => {
  const user = { email: 'cancel-test@example.com' };
  let token: string;
  let orderId: number;

  beforeAll(async () => {
    const u = await createTestUser(user.email);
    token = u.token;

    await setPoints(u.userId, 100000);

    const orderRes = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ productId: 2, quantity: 1 });
    orderId = orderRes.body.order_id;
  });

  it('주문 취소 시 200과 환불 금액을 반환한다', async () => {
    const res = await request(app)
      .delete(`/orders/${orderId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.refunded).toBe(25000);
  });

  it('이미 취소된 주문을 또 취소하면 404 (이중 환불 방어)', async () => {
    const res = await request(app)
      .delete(`/orders/${orderId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
  });
});

describe('POST /points/charge (충전 상한 검증)', () => {
  const user = { email: 'charge-limit@example.com' };
  let token: string;

  beforeAll(async () => {
    //반복 가능하게: 이전 테스트 유저 정리
    const u = await createTestUser(user.email);
    token = u.token;
  });

  it('보유 한도(200만)를 초과하면 400', async () => {
    const res = await request(app)
      .post('/points/charge')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 2000001 });

    expect(res.status).toBe(400);
  });

  it('최소 금액(1,000원)보다 적으면 400', async () => {
    const res = await request(app)
      .post('/points/charge')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 999 });

    expect(res.status).toBe(400);
  });

  it('상한 경계값(200만)은 충전 결제가 만들어진다 (201)', async () => {
    const res = await request(app)
      .post('/points/charge')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 2000000 });

    expect(res.status).toBe(201);
    expect(res.body.amount).toBe(2000000);
  });

  it('충전을 시작하기만 하면 포인트는 들어오지 않는다', async () => {
    const res = await request(app).get('/me').set('Authorization', `Bearer ${token}`);
    expect(res.body.user.points).toBe(0);
  });
});

describe('GET /me (내 정보)', () => {
  it('회원번호·이메일·포인트만 반환하고 비밀번호는 내보내지 않는다', async () => {
    const { userId, token } = await createTestUser('me@example.com');
    await pool.query('UPDATE users SET points = 7000 WHERE id = $1', [userId]);

    const res = await request(app).get('/me').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: { userId, email: 'me@example.com', points: 7000 } });
  });
});

describe('본문 크기 제한 (413)', () => {
  it('10kb를 초과하는 본문은 413으로 거부한다', async () => {
    const bigPayload = { data: 'x'.repeat(11 * 1024) }; // 약 11KB
    const res = await request(app).post('/signup').send(bigPayload);
    expect(res.status).toBe(413);
  });
});

describe('POST /points/charge (누적 보유 한도)', () => {
  const user = { email: 'balance-limit@example.com' };
  let token: string;
  let userId: number;

  beforeAll(async () => {
    const u = await createTestUser(user.email);
    userId = u.userId;
    token = u.token;
  });

  beforeEach(async () => {
    // 각 테스트 전 잔액 초기화 (누적 상태 처리)
    await pool.query('UPDATE users SET points = 0 WHERE id = $1', [userId]);
  });

  it('누적 잔액이 200만을 넘기면 409 (150만 보유 + 60만 충전)', async () => {
    await pool.query('UPDATE users SET points = 1500000 WHERE id = $1', [userId]);
    const res = await request(app)
      .post('/points/charge')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 600000 });

    expect(res.status).toBe(409);
  });

  it('누적 잔액이 정확히 200만이면 허용 (150만 보유 + 50만 충전)', async () => {
    await pool.query('UPDATE users SET points = 1500000 WHERE id = $1', [userId]);
    const res = await request(app)
      .post('/points/charge')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 500000 });

    expect(res.status).toBe(201);
    expect(res.body.amount).toBe(500000);
  });
});

describe('입력 검증 (DB 오류 500 대신 400)', () => {
  let token: string;

  beforeAll(async () => {
    const u = await createTestUser('validation@example.com');
    token = u.token;
  });

  it('INTEGER 범위를 넘는 id → 400', async () => {
    const product = await request(app).get('/products/99999999999');
    const order = await request(app)
      .get('/orders/99999999999')
      .set('Authorization', `Bearer ${token}`);

    expect(product.status).toBe(400);
    expect(order.status).toBe(400);
  });

  it('INTEGER 범위를 넘는 포인트 사용 금액 → 400', async () => {
    const res = await request(app)
      .post('/points/use')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: 99999999999 });

    expect(res.status).toBe(400);
  });

  it('정수 자리에 배열 → 400', async () => {
    const charge = await request(app)
      .post('/points/charge')
      .set('Authorization', `Bearer ${token}`)
      .send({ amount: [100] });
    const order = await request(app)
      .post('/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ productId: [2], quantity: 1 });

    expect(charge.status).toBe(400);
    expect(order.status).toBe(400);
  });

  it('문자열 자리에 배열 → 400', async () => {
    const signup = await request(app)
      .post('/signup')
      .send({ email: ['array@example.com'], password: 'password123#' });
    const login = await request(app)
      .post('/login')
      .send({ email: 'validation@example.com', password: ['password123#'] });

    expect(signup.status).toBe(400);
    expect(login.status).toBe(400);
  });

  it('검증 실패 응답에 입력한 비밀번호를 되돌려주지 않는다', async () => {
    const res = await request(app)
      .post('/signup')
      .send({ email: 'not-an-email', password: 'short' });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain('short');
  });
});

describe('POST /login (rate limiter)', () => {
  const user = { email: 'ratelimit@example.com', password: 'password123#' };

  beforeAll(async () => {
    process.env.RATE_LIMIT_IN_TEST = 'true'; // 이 블록에서만 limiter 활성화
    await pool.query('DELETE FROM users WHERE email = $1', [user.email]);
    await request(app).post('/signup').send(user);
  });

  it('로그인 5회 초과(6회차)면 429', async () => {
    for (let i = 0; i < 5; i++) {
      await request(app).post('/login').send(user); // 1~5회: 통과
    }
    const res = await request(app).post('/login').send(user); // 6회차
    expect(res.status).toBe(429);
  });

  afterAll(() => {
    delete process.env.RATE_LIMIT_IN_TEST; // 다른 블록엔 영향 없게 복원
  });
});

// ─── DB 연결 끊김 (DB 재시작·장애 상황) ───
describe('DB 연결이 끊겨도 서버가 죽지 않음', () => {
  // 연결을 하나 빌려 서버 쪽에서 강제로 끊음 (DB 재시작과 같은 상황)
  async function killConnection(whileIdle: boolean) {
    const client = await pool.connect();
    const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
    if (whileIdle) client.release();

    const admin = new Client({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME_TEST,
    });
    await admin.connect();
    await admin.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
    await admin.end();
    await new Promise((resolve) => setTimeout(resolve, 200)); // 끊김이 전달될 시간
    return client;
  }

  it('쉬고 있던 연결이 끊겨도 다음 요청은 정상 처리', async () => {
    await killConnection(true);
    expect((await request(app).get('/products')).status).toBe(200);
  });

  it('사용 중인 연결이 끊기면 그 작업만 실패하고 다음 요청은 정상 처리', async () => {
    const client = await killConnection(false);
    await expect(client.query('SELECT 1')).rejects.toThrow();
    client.release();
    expect((await request(app).get('/products')).status).toBe(200);
  });
});

afterAll(async () => {
  await pool.end(); // DB 커넥션 풀 정리 (안 하면 테스트가 안 끝나고 멈춰있음)
});
