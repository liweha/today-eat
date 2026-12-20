// 单进程入口：直接监听 PORT（本地开发 / 蓝绿部署的子进程）
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';

const server = createApp({ rootDir });

server.on('error', (err) => {
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: 'error', event: 'listen_failed', message: err.message, code: err.code })}\n`);
  process.exit(1);
});

server.listen(port, host, () => {
  process.stdout.write(`${JSON.stringify({
    ts: new Date().toISOString(), level: 'info', event: 'server_started',
    host, port, version: server.version, node: process.version, publicDir: server.publicDir,
  })}\n`);
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), level: 'info', event: 'server_stopping', signal })}\n`);
  server.close(() => {
    server.closeDb();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2500).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
