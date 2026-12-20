// 手动初始化种子数据：npm run seed（服务启动时也会自动幂等执行）
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, seedDemo, DEMO_USERNAME, DEMO_PASSWORD } from '../src/db.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = path.join(path.resolve(process.env.DATA_DIR || path.join(rootDir, 'data')), 'app.db');
const db = openDb(dbPath);
const result = seedDemo(db);
console.log(result.created ? `[seed] 已写入演示数据` : `[seed] 演示账号已存在，跳过`);
console.log(`[seed] 数据库: ${dbPath}`);
console.log(`[seed] 演示账号: ${DEMO_USERNAME} / ${DEMO_PASSWORD}`);
db.close();
