import cluster, { type Worker } from 'cluster';
import app from './app';

if (cluster.isPrimary) {
  // 워커마다 DB 풀이 생기므로 워커수 X DB_POOL_MAX < Postgres max_connections(기본 100) 유지
  const numWorkers = Number(process.env.WORKERS) || 4;
  console.log(`Primary ${process.pid} - 워커 ${numWorkers}개 포크`);
  for (let i = 0; i < numWorkers; i++) cluster.fork();

  cluster.on('exit', (worker: Worker) => {
    console.log(`워커 ${worker.process.pid} 종료 → 재포크`);
    cluster.fork();
  });
} else {
  app.listen(3000, () => {
    console.log('서버 실행중 http://localhost:3000');
  });
}
