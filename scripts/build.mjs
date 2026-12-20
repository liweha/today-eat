// 构建脚本：把 public/ 原样发布到 dist/，并校验产物完整性
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(rootDir, 'public');
const outDir = path.join(rootDir, 'dist');
const version = process.env.APP_VERSION || 'dev';

const REQUIRED = ['index.html', 'styles.css', 'app.js', '404.html', '500.html', 'favicon.svg'];

if (!fs.existsSync(srcDir)) {
  console.error('[build] missing public/ directory');
  process.exit(1);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
fs.cpSync(srcDir, outDir, { recursive: true });

function walk(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else out.push({ rel: path.relative(base, full).split(path.sep).join('/'), size: fs.statSync(full).size });
  }
  return out;
}

const files = walk(outDir).sort((a, b) => a.rel.localeCompare(b.rel));
const names = new Set(files.map((f) => f.rel));
for (const req of REQUIRED) {
  if (!names.has(req)) {
    console.error(`[build] missing required asset: ${req}`);
    process.exit(1);
  }
}
if (names.has('.env') || [...names].some((n) => n.endsWith('.env'))) {
  console.error('[build] refusing to ship a .env file in dist/');
  process.exit(1);
}

const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
fs.writeFileSync(
  path.join(outDir, 'build.json'),
  `${JSON.stringify({ builtAt: new Date().toISOString(), version, files: files.length, bytes: totalBytes }, null, 2)}\n`,
);
for (const f of files) console.log(`  ${f.rel.padEnd(20)} ${String(f.size).padStart(7)} B`);
console.log(`[build] dist ready — ${files.length} files, ${totalBytes} bytes, version ${version}`);
