import cluster, { type Worker } from 'cluster';
import { ClusterMemoryStorePrimary } from '@express-rate-limit/cluster-memory-store';
import app from './app';
import logger from './logger';

if (cluster.isPrimary) {
  // 요청 횟수를 Primary 한 곳에서 집계 (워커가 요청을 보내기 전에 준비되도록 포크보다 먼저)
  new ClusterMemoryStorePrimary().init();

  // 워커마다 DB 풀이 생기므로 워커수 X DB_POOL_MAX < Postgres max_connections(기본 100) 유지
  const numWorkers = Number(process.env.WORKERS) || 4;
  logger.info(`Primary ${process.pid} - 워커 ${numWorkers}개 포크`);
  for (let i = 0; i < numWorkers; i++) cluster.fork();

  cluster.on('exit', (worker: Worker) => {
    logger.warn(`워커 ${worker.process.pid} 종료 → 재포크`);
    cluster.fork();
  });
} else {
  app.listen(3000, () => {
    logger.info(`워커 ${process.pid} - 포트 3000 리스닝`);
  });
}
