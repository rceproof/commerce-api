import cluster, { type Worker } from 'cluster';
import { ClusterMemoryStorePrimary } from '@express-rate-limit/cluster-memory-store';
import app from './app';
import pool from './db';
import logger from './logger';

// 처리 중인 요청을 기다리는 상한 — 가장 긴 요청(환불: 결제 조회 10초 + 취소 30초 + 재조회 10초)보다 길게
// docker-compose의 stop_grace_period(60초)보다는 짧게 (넘으면 Docker가 강제 종료)
const SHUTDOWN_TIMEOUT_MS = 55_000;

// 종료 신호: SIGTERM = docker stop·배포, SIGINT = 개발 중 Ctrl+C
function onShutdownSignal(handler: () => void) {
  let started = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (started) return; // 신호가 여러 번 와도 한 번만 실행
      started = true;
      handler();
    });
  }
}

if (cluster.isPrimary) {
  // 요청 횟수를 Primary 한 곳에서 집계 (워커가 요청을 보내기 전에 준비되도록 포크보다 먼저)
  new ClusterMemoryStorePrimary().init();

  // 워커마다 DB 풀이 생기므로 워커수 X DB_POOL_MAX < Postgres max_connections(기본 100) 유지
  const numWorkers = Number(process.env.WORKERS) || 4;
  logger.info(`Primary ${process.pid} - 워커 ${numWorkers}개 포크`);
  let aliveWorkers = numWorkers;
  let shuttingDown = false;
  for (let i = 0; i < numWorkers; i++) cluster.fork();

  cluster.on('exit', (worker: Worker) => {
    if (shuttingDown) {
      // 종료 중엔 재포크하지 않고, 마지막 워커까지 끝나면 Primary도 종료
      if (--aliveWorkers === 0) {
        logger.info('모든 워커 종료 → Primary 종료');
        process.exit(0);
      }
      return;
    }
    logger.warn(`워커 ${worker.process.pid} 종료 → 재포크`);
    cluster.fork();
  });

  // Docker는 Primary(PID 1)에게만 신호를 보냄 → 워커들에게 전달
  onShutdownSignal(() => {
    shuttingDown = true;
    logger.info('종료 신호 수신 → 워커에 전달');
    for (const worker of Object.values(cluster.workers ?? {})) worker?.process.kill('SIGTERM');
  });
} else {
  const server = app.listen(3000, () => {
    logger.info(`워커 ${process.pid} - 포트 3000 리스닝`);
  });

  onShutdownSignal(() => {
    // 새 연결은 받지 않고, 처리 중인 요청이 모두 끝나면 DB 풀을 닫고 종료
    server.close(async () => {
      await pool.end();
      logger.info(`워커 ${process.pid} - 처리 중 요청 완료, 정상 종료`);
      process.exit(0);
    });
    // 끝나지 않는 요청이 있어도 무한정 기다리지 않음
    setTimeout(() => {
      logger.error(`워커 ${process.pid} - 종료 대기 시간 초과 → 강제 종료`);
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
  });
}
