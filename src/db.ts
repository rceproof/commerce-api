import 'dotenv/config';
import { Pool } from 'pg';
import logger from './logger';

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.NODE_ENV === 'test' ? process.env.DB_NAME_TEST : process.env.DB_NAME,
  max: Number(process.env.DB_POOL_MAX) || 10, // 커넥션 풀 크기 (기본 10)
});

// DB 재시작 등으로 연결이 끊기면 'error' 이벤트 발생 → 받는 곳이 없으면 프로세스가 죽음
// 사용 중인 연결(트랜잭션 중 토스 응답 대기 등)은 pool.on('error')로 안 잡혀서 연결마다 등록
// 끊긴 연결은 풀이 알아서 버리고, 다음 쿼리 때 새로 연결
pool.on('connect', (client) => {
  client.on('error', (err) => logger.error({ err }, 'DB 연결 끊김'));
});
pool.on('error', () => {}); // 유휴 연결 오류가 풀로도 전달됨 (로그는 위에서 이미 남김)

export default pool;
