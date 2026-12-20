// 零依赖静态检查：语法检查 + 安全禁用模式 + 敏感文件检查
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, exts) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'data' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, exts));
    else if (exts.includes(path.extname(entry.name))) out.push(full);
  }
  return out;
}

const files = [
  ...walk(path.join(rootDir, 'src'), ['.mjs']),
  ...walk(path.join(rootDir, 'scripts'), ['.mjs']),
  ...walk(path.join(rootDir, 'public'), ['.js']),
  ...walk(path.join(rootDir, 'tests'), ['.mjs']),
].sort();

const errors = [];

// 1) node --check 语法检查
for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) {
    errors.push(`${path.relative(rootDir, file)}: 语法错误\n${(res.stderr || '').trim()}`);
  }
}

// 2) 仅针对运行时代码（src/scripts/public）的安全规则
const runtimeFiles = files.filter((f) => {
  const rel = path.relative(rootDir, f).split(path.sep).join('/');
  return /^(src|scripts|public)\//.test(rel);
});

const RULES = [
  { name: 'no-eval', re: /\beval\s*\(/, hint: '禁止使用 eval' },
  { name: 'no-new-function', re: /new\s+Function\s*\(/, hint: '禁止动态构造函数' },
  { name: 'no-innerhtml', re: /\.(innerHTML|outerHTML)\b/, hint: '禁止使用 innerHTML/outerHTML，请用 DOM API + textContent' },
  { name: 'no-insertAdjacentHTML', re: /insertAdjacentHTML\s*\(/, hint: '禁止使用 insertAdjacentHTML' },
  { name: 'no-document-write', re: /document\.write\s*\(/, hint: '禁止使用 document.write' },
  { name: 'no-openai-key', re: /sk-[A-Za-z0-9_-]{20,}/, hint: '疑似硬编码 API Key' },
  { name: 'no-github-token', re: /(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/, hint: '疑似硬编码 GitHub Token' },
  { name: 'no-private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, hint: '禁止提交私钥' },
  { name: 'no-hardcoded-deploy-token', re: /DEPLOY_TOKEN\s*=\s*["'][A-Za-z0-9_-]{16,}["']/, hint: '禁止硬编码部署令牌' },
];

for (const file of runtimeFiles) {
  const rel = path.relative(rootDir, file).split(path.sep).join('/');
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  for (const rule of RULES) {
    for (let i = 0; i < lines.length; i += 1) {
      if (rule.re.test(lines[i])) errors.push(`${rel}:${i + 1} [${rule.name}] ${rule.hint}`);
    }
  }
}

// 3) HTML 不允许内联脚本 / 内联事件处理器（CSP 要求）
const htmlFiles = walk(path.join(rootDir, 'public'), ['.html']);
for (const file of htmlFiles) {
  const rel = path.relative(rootDir, file).split(path.sep).join('/');
  const text = fs.readFileSync(file, 'utf8');
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(text)) errors.push(`${rel}: 存在内联 <script>，请改为外链脚本`);
  if (/\son[a-z]+\s*=\s*["']/i.test(text)) errors.push(`${rel}: 存在内联事件属性（onclick 等），请用 addEventListener`);
}

// 4) 敏感文件不应被 Git 跟踪
const gitCheck = spawnSync('git', ['ls-files'], { cwd: rootDir, encoding: 'utf8' });
if (gitCheck.status === 0) {
  const tracked = gitCheck.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const forbidden = tracked.filter((f) => /(^|\/)\.env($|\.)/.test(f) && !f.endsWith('.env.example'));
  const dataFiles = tracked.filter((f) => /^(data|\.local-data)\//.test(f) || /\.(db|sqlite|sqlite3)$/i.test(f));
  const buildFiles = tracked.filter((f) => /^dist\//.test(f));
  if (forbidden.length) errors.push(`以下敏感文件被 Git 跟踪：${forbidden.join(', ')}`);
  if (dataFiles.length) errors.push(`以下运行期数据文件被 Git 跟踪：${dataFiles.join(', ')}`);
  if (buildFiles.length) errors.push(`dist/ 构建产物不应提交：${buildFiles.slice(0, 3).join(', ')}`);
}

const stats = `${files.length} 个文件语法检查，${runtimeFiles.length} 个运行时文件应用 ${RULES.length + 2} 条安全规则，${htmlFiles.length} 个 HTML 检查 CSP 约束`;
if (errors.length > 0) {
  console.error(`[lint] FAILED — ${errors.length} 个问题：`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`[lint] OK — ${stats}`);
