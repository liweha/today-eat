// 零停机发布 supervisor：对外监听单端口，内部蓝绿切换子进程；部署失败自动保留旧版本
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { safeEqualString } from './security.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadEnvFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      let val = m[2].trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[m[1]] === undefined || process.env[m[1]] === '') process.env[m[1]] = val;
    }
  } catch { /* no .env is fine */ }
}

loadEnvFile(path.join(ROOT_DIR, '.env'));

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT_DIR, 'data'));
const RELEASES_DIR = path.join(DATA_DIR, 'releases');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const STATE_FILE = path.join(DATA_DIR, 'current.json');
const DEPLOY_TOKEN = process.env.DEPLOY_TOKEN || '';
const DEPLOY_READY_TIMEOUT_MS = Number(process.env.DEPLOY_READY_TIMEOUT_MS || 15000);
const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;

for (const dir of [DATA_DIR, RELEASES_DIR, TMP_DIR]) fs.mkdirSync(dir, { recursive: true });

let active = null; // { sha, dir, port, child, version, since }
let state = { sha: null, dir: null, previousSha: null, previousDir: null, deployedAt: null };
let deploying = false;
let restarting = false;
let shuttingDown = false;

function log(level, event, extra = {}) {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), level, service: 'supervisor', event, ...extra })}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function safeJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', body.length);
  res.end(body);
}

function versionOf(sha) {
  if (!sha || sha === 'bundled') return 'bundled';
  return sha.slice(0, 7);
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => { if (settled) return; settled = true; reject(err); };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(Object.assign(new Error('发布包过大'), { code: 'TOO_LARGE' }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (settled) return; settled = true; resolve(Buffer.concat(chunks)); });
    req.on('error', (err) => fail(err));
    req.on('aborted', () => fail(new Error('请求被中断')));
  });
}

function checkToken(req, res) {
  if (!DEPLOY_TOKEN) {
    safeJson(res, 503, { error: { code: 'DEPLOY_DISABLED', message: '未配置 DEPLOY_TOKEN，部署接口已关闭' } });
    return false;
  }
  const given = req.headers['x-deploy-token'];
  if (!given || !safeEqualString(given, DEPLOY_TOKEN)) {
    safeJson(res, 401, { error: { code: 'BAD_DEPLOY_TOKEN', message: '部署令牌无效' } });
    return false;
  }
  return true;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitHealthy(port, version, timeoutMs = DEPLOY_READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const data = await res.json();
        if (data && data.status === 'ok' && data.version === version) return data;
        lastError = `健康检查版本不匹配: ${data && data.version}`;
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err.message;
    }
    await sleep(200);
  }
  throw new Error(`等待新版本健康检查超时: ${lastError}`);
}

async function startRelease(dir, sha) {
  const port = await getFreePort();
  const version = versionOf(sha);
  const child = spawn(process.execPath, [path.join(dir, 'src', 'server.mjs')], {
    cwd: dir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR,
      APP_VERSION: version,
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => process.stdout.write(chunk));
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  child.on('error', (err) => log('error', 'child_spawn_error', { sha, message: err.message }));

  try {
    await waitHealthy(port, version);
  } catch (err) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    throw err;
  }

  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    if (active && active.child === child) {
      log('error', 'active_child_exited', { sha: active.sha, code, signal });
      setTimeout(() => { restartActive(); }, 600);
    }
  });

  return { child, port, version };
}

async function restartActive() {
  if (restarting || shuttingDown || !active) return;
  restarting = true;
  const prev = active;
  try {
    const fresh = await startRelease(prev.dir, prev.sha);
    active = { ...fresh, sha: prev.sha, dir: prev.dir, since: prev.since };
    log('info', 'active_restarted', { sha: active.sha, version: active.version });
  } catch (err) {
    log('error', 'active_restart_failed', { sha: prev.sha, message: err.message });
    if (!shuttingDown) setTimeout(() => { restartActive(); }, 3000);
  } finally {
    restarting = false;
  }
}

function stopChild(child, delayMs = 0) {
  if (!child) return;
  const run = () => {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    setTimeout(() => {
      if (child.exitCode === null) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 2500).unref();
  };
  if (delayMs > 0) setTimeout(run, delayMs).unref(); else run();
}

function persistState() {
  try {
    fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  } catch (err) {
    log('warn', 'state_write_failed', { message: err.message });
  }
}

function loadState() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (data && typeof data.sha === 'string' && typeof data.dir === 'string' &&
        fs.existsSync(path.join(data.dir, 'src', 'server.mjs'))) {
      return data;
    }
  } catch { /* no saved state */ }
  return null;
}

async function activateBundledOrSaved() {
  const saved = loadState();
  if (saved) {
    try {
      const started = await startRelease(saved.dir, saved.sha);
      active = { ...started, sha: saved.sha, dir: saved.dir, since: Date.now() };
      state = { ...state, ...saved };
      log('info', 'supervisor_started', { mode: 'release', sha: active.sha, version: active.version, port: PORT });
      return;
    } catch (err) {
      log('error', 'saved_release_failed', { sha: saved.sha, message: err.message });
    }
  }
  const started = await startRelease(ROOT_DIR, 'bundled');
  active = { ...started, sha: 'bundled', dir: ROOT_DIR, since: Date.now() };
  log('info', 'supervisor_started', { mode: 'bundled', sha: active.sha, version: active.version, port: PORT });
}

function proxyRequest(req, res, port) {
  const remote = req.socket.remoteAddress || '';
  const headers = { ...req.headers };
  const priorForwarded = headers['x-forwarded-for'];
  headers['x-forwarded-for'] = priorForwarded ? `${priorForwarded}, ${remote}` : remote;
  headers['x-forwarded-proto'] = headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
  headers['x-forwarded-host'] = headers['x-forwarded-host'] || headers.host || '';
  headers['x-real-ip'] = remote;

  const proxyReq = http.request({
    host: '127.0.0.1',
    port,
    method: req.method,
    path: req.url,
    headers,
  }, (proxyRes) => {
    res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
    proxyRes.pipe(res);
  });

  proxyReq.setTimeout(60_000, () => proxyReq.destroy(new Error('upstream timeout')));
  proxyReq.on('error', (err) => {
    log('error', 'proxy_error', { message: err.message, path: req.url });
    if (!res.headersSent) {
      safeJson(res, 502, { error: { code: 'UPSTREAM_UNAVAILABLE', message: '服务正在重启或暂时不可用，请稍后重试' } });
    } else {
      res.destroy();
    }
  });
  req.pipe(proxyReq);
}

async function handleDeploy(req, res) {
  if (!checkToken(req, res)) return;
  if (deploying) {
    safeJson(res, 409, { error: { code: 'DEPLOY_BUSY', message: '已有部署正在进行，请稍后重试' } });
    return;
  }
  const sha = String(req.headers['x-deploy-sha'] || '').trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(sha)) {
    safeJson(res, 400, { error: { code: 'BAD_SHA', message: 'x-deploy-sha 需为 7–40 位十六进制提交号' } });
    return;
  }

  deploying = true;
  const startedAt = Date.now();
  // 同一 sha 重复发布（如 Actions 重跑）时不能复用/删除正在服务的活动目录，改用带时间戳的新目录
  let targetDir = path.join(RELEASES_DIR, sha);
  if ((active && active.dir === targetDir) || fs.existsSync(targetDir)) {
    targetDir = `${targetDir}-${startedAt}`;
  }
  const tgzPath = path.join(TMP_DIR, `${sha}-${startedAt}.tgz`);
  try {
    let buf;
    try {
      buf = await readRawBody(req, MAX_ARCHIVE_BYTES);
    } catch (err) {
      safeJson(res, err.code === 'TOO_LARGE' ? 413 : 400, { error: { code: 'BAD_ARCHIVE', message: err.message } });
      return;
    }
    if (!buf || buf.length === 0) {
      safeJson(res, 400, { error: { code: 'BAD_ARCHIVE', message: '发布包为空' } });
      return;
    }
    fs.writeFileSync(tgzPath, buf);

    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
    fs.mkdirSync(targetDir, { recursive: true });
    // Windows 下 PATH 中的 GNU tar（Git 自带）不支持盘符绝对路径；改用系统自带 bsdtar
    const tarBin = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
    const tar = spawnSync(tarBin, ['-xzf', tgzPath, '-C', targetDir, '--strip-components=1'], { encoding: 'utf8', timeout: 30_000 });
    if (tar.error || tar.status !== 0) {
      throw new Error(`发布包解压失败: ${tar.error ? tar.error.message : (tar.stderr || tar.stdout || '').trim().slice(0, 300)}`);
    }
    if (!fs.existsSync(path.join(targetDir, 'package.json')) || !fs.existsSync(path.join(targetDir, 'src', 'server.mjs'))) {
      throw new Error('发布包缺少必要文件（package.json / src/server.mjs）');
    }
    if (!fs.existsSync(path.join(targetDir, 'dist', 'index.html'))) {
      const build = spawnSync(process.execPath, [path.join(targetDir, 'scripts', 'build.mjs')], {
        cwd: targetDir, encoding: 'utf8', timeout: 30_000,
      });
      if (build.error || build.status !== 0) {
        throw new Error(`前端构建失败: ${build.error ? build.error.message : (build.stderr || build.stdout || '').trim().slice(0, 300)}`);
      }
    }

    const fresh = await startRelease(targetDir, sha);
    const prev = active;
    active = { ...fresh, sha, dir: targetDir, since: Date.now() };
    state = {
      sha,
      dir: targetDir,
      previousSha: prev ? prev.sha : null,
      previousDir: prev ? prev.dir : null,
      deployedAt: new Date().toISOString(),
    };
    persistState();
    if (prev) stopChild(prev.child, 1000);
    const ms = Date.now() - startedAt;
    log('info', 'deploy_succeeded', { sha, version: active.version, previousSha: state.previousSha, ms });
    safeJson(res, 200, { ok: true, sha, version: active.version, previousSha: state.previousSha, ms });
  } catch (err) {
    log('error', 'deploy_failed', { sha, message: err.message });
    try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch { /* ignore */ }
    safeJson(res, 502, { error: { code: 'DEPLOY_FAILED', message: err.message } });
  } finally {
    deploying = false;
    try { fs.rmSync(tgzPath, { force: true }); } catch { /* ignore */ }
  }
}

async function handleRollback(req, res) {
  if (!checkToken(req, res)) return;
  if (deploying) {
    safeJson(res, 409, { error: { code: 'DEPLOY_BUSY', message: '已有部署正在进行，请稍后重试' } });
    return;
  }
  let body = {};
  try {
    const raw = await readRawBody(req, 4096);
    if (raw.length > 0) body = JSON.parse(raw.toString('utf8'));
  } catch {
    safeJson(res, 400, { error: { code: 'BAD_REQUEST', message: '请求体需为 JSON' } });
    return;
  }

  let targetSha = state.previousSha;
  let targetDir = null;
  if (body && typeof body.sha === 'string' && /^[0-9a-f]{7,40}$/.test(body.sha.toLowerCase())) {
    targetSha = body.sha.toLowerCase();
    targetDir = path.join(RELEASES_DIR, targetSha);
  } else if (targetSha === state.previousSha && state.previousSha) {
    if (targetSha === 'bundled') {
      targetDir = state.previousDir || ROOT_DIR;
    } else {
      targetDir = path.join(RELEASES_DIR, targetSha);
      if (state.previousDir && state.previousSha === targetSha && fs.existsSync(path.join(state.previousDir, 'src', 'server.mjs'))) {
        targetDir = state.previousDir;
      }
    }
  }

  if (!targetSha || !targetDir || !fs.existsSync(path.join(targetDir, 'src', 'server.mjs'))) {
    safeJson(res, 404, { error: { code: 'NO_PREVIOUS_RELEASE', message: '没有可回滚的历史版本' } });
    return;
  }
  if (active && active.sha === targetSha) {
    safeJson(res, 200, { ok: true, sha: targetSha, version: active.version, noop: true });
    return;
  }

  deploying = true;
  const startedAt = Date.now();
  try {
    const fresh = await startRelease(targetDir, targetSha);
    const prev = active;
    active = { ...fresh, sha: targetSha, dir: targetDir, since: Date.now() };
    state = {
      sha: targetSha,
      dir: targetDir,
      previousSha: prev ? prev.sha : null,
      previousDir: prev ? prev.dir : null,
      deployedAt: new Date().toISOString(),
    };
    persistState();
    if (prev) stopChild(prev.child, 1000);
    const ms = Date.now() - startedAt;
    log('info', 'rollback_succeeded', { sha: targetSha, version: active.version, previousSha: state.previousSha, ms });
    safeJson(res, 200, { ok: true, sha: targetSha, version: active.version, previousSha: state.previousSha, ms });
  } catch (err) {
    log('error', 'rollback_failed', { sha: targetSha, message: err.message });
    safeJson(res, 502, { error: { code: 'ROLLBACK_FAILED', message: err.message } });
  } finally {
    deploying = false;
  }
}

const server = http.createServer((req, res) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname;
  } catch { /* keep '/' */ }

  if (pathname === '/internal/deploy') {
    if (req.method !== 'POST') { safeJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST' } }); return; }
    handleDeploy(req, res).catch((err) => {
      log('error', 'deploy_handler_error', { message: err.message });
      if (!res.headersSent) safeJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: '部署处理异常' } });
    });
    return;
  }
  if (pathname === '/internal/rollback') {
    if (req.method !== 'POST') { safeJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST' } }); return; }
    handleRollback(req, res).catch((err) => {
      log('error', 'rollback_handler_error', { message: err.message });
      if (!res.headersSent) safeJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: '回滚处理异常' } });
    });
    return;
  }
  if (pathname === '/internal/status') {
    if (!checkToken(req, res)) return;
    safeJson(res, 200, {
      ok: true,
      active: active ? { sha: active.sha, version: active.version, dir: active.dir, since: active.since } : null,
      previousSha: state.previousSha || null,
      deploying,
      deployedAt: state.deployedAt || null,
    });
    return;
  }
  if (!active) {
    safeJson(res, 503, { error: { code: 'STARTING', message: '服务正在启动，请稍后重试' } });
    return;
  }
  proxyRequest(req, res, active.port);
});

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', 'supervisor_stopping', { signal });
  try { server.close(); } catch { /* ignore */ }
  if (active && active.child) stopChild(active.child);
  setTimeout(() => process.exit(0), 2800).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

try {
  await activateBundledOrSaved();
  server.listen(PORT, HOST, () => {
    log('info', 'supervisor_listening', {
      host: HOST, port: PORT, activeSha: active?.sha, activeVersion: active?.version,
      deployEnabled: Boolean(DEPLOY_TOKEN),
    });
  });
} catch (err) {
  log('error', 'supervisor_boot_failed', { message: err.message });
  process.exit(1);
}
