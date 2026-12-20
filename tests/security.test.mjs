// T9：安全与运维加固（安全响应头 / CSP、.env 与路径穿越、方法校验、限流、错误响应）
import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, createFakePhoton, login, signup, DEMO, CENTER } from './helpers.mjs';

test('所有响应带安全头；HTML 的 CSP 为 default-src \'self\' 且禁止内联脚本', async () => {
  const app = await startApp();
  try {
    const client = app.client();
    for (const p of ['/', '/health', '/api/lists']) {
      const res = await client.get(p);
      const csp = res.headers.get('content-security-policy');
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.match(csp, /base-uri 'self'/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('referrer-policy'), 'same-origin');
      assert.match(res.headers.get('permissions-policy'), /geolocation=\(self\)/);
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
    }
  } finally {
    await app.close();
  }
});

test('敏感文件不可访问：/.env、/../package.json、/%2e%2e%2fsrc%2fdb.mjs 均 404 且不泄露内容', async () => {
  const app = await startApp();
  try {
    const client = app.client();
    const probes = ['/.env', '/.env.local', '/../package.json', '/..%2fpackage.json', '/%2e%2e%2fsrc%2fdb.mjs', '/src/db.mjs', '/dist/index.html', '/data/app.db'];
    for (const p of probes) {
      const res = await client.get(p);
      assert.equal(res.status, 404, `${p} 应返回 404，实际 ${res.status}`);
      assert.ok(!/DEPLOY_TOKEN|password_hash|createApp|SQLITE/i.test(res.text), `${p} 响应泄露了内部内容`);
    }
    const rawDotEnv = await client.get('/%2e%65nv');
    assert.equal(rawDotEnv.status, 404);
  } finally {
    await app.close();
  }
});

test('方法与内容类型校验：不支持的方法 405 + Allow，非 JSON 请求体 415，非法 JSON 400', async () => {
  const app = await startApp();
  try {
    const client = app.client();
    const put = await client.request('PUT', '/api/lists', { body: { name: 'x' } });
    assert.equal(put.status, 405);
    assert.equal(put.data.error.code, 'METHOD_NOT_ALLOWED');
    assert.ok(put.headers.get('allow').includes('GET'));

    const postHealth = await client.request('POST', '/health');
    assert.equal(postHealth.status, 405);
    assert.equal(postHealth.headers.get('allow'), 'GET, HEAD');

    const wrongType = await client.request('POST', '/api/auth/login', { body: 'username=demo', contentType: 'text/plain' });
    assert.equal(wrongType.status, 415);
    assert.equal(wrongType.data.error.code, 'UNSUPPORTED_MEDIA_TYPE');

    const badJson = await client.request('POST', '/api/auth/login', { body: '{bad json' });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.data.error.code, 'VALIDATION_ERROR');

    const arrayBody = await client.request('POST', '/api/auth/login', { body: '[1,2,3]' });
    assert.equal(arrayBody.status, 400);

    const oversized = await client.request('POST', '/api/auth/login', { body: JSON.stringify({ username: 'x'.repeat(70 * 1024), password: 'Passw0rd123' }) });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.data.error.code, 'PAYLOAD_TOO_LARGE');
  } finally {
    await app.close();
  }
});

test('登录/注册接口限流：同一 IP 超过阈值后返回 429 RATE_LIMITED', async () => {
  const app = await startApp({ authRateMax: 3 });
  try {
    const client = app.client();
    for (let i = 0; i < 3; i += 1) {
      const res = await client.post('/api/auth/login', { username: 'demo', password: 'WrongPass123' });
      assert.equal(res.status, 401, `第 ${i + 1} 次应为 401`);
    }
    const limited = await client.post('/api/auth/login', { username: 'demo', password: DEMO.password });
    assert.equal(limited.status, 429);
    assert.equal(limited.data.error.code, 'RATE_LIMITED');
    assert.match(limited.data.error.message, /频繁/);
  } finally {
    await app.close();
  }
});

test('日志为单行 JSON 且不记录密码、Cookie 令牌与坐标', async () => {
  const lines = [];
  const app = await startApp({ fetchImpl: createFakePhoton().fetchImpl, logger: (line) => lines.push(line) });
  try {
    const client = app.client();
    const reg = await client.post('/api/auth/register', { username: 'log_user', password: 'SecRetPass123' });
    assert.equal(reg.status, 201);
    await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    await client.post('/api/pick', { mode: 'nearby', lat: CENTER.lat, lon: CENTER.lon });

    assert.ok(lines.length >= 3);
    for (const line of lines) {
      const obj = JSON.parse(line);
      assert.ok(obj.ts && obj.event);
      assert.ok(!line.includes('SecRetPass123'), '日志不得包含密码');
      assert.ok(!line.includes(client.cookie.split('=')[1] || '____'), '日志不得包含会话令牌');
      assert.ok(!line.includes(String(CENTER.lat)) && !line.includes(String(CENTER.lon)), '日志不得包含精确坐标');
    }
    const reqLogs = lines.map((l) => JSON.parse(l)).filter((o) => o.event === 'request');
    assert.ok(reqLogs.some((o) => o.path === '/health' || o.path.startsWith('/api/')), '应记录请求日志');
    assert.ok(reqLogs.every((o) => typeof o.status === 'number' && typeof o.ms === 'number'));
  } finally {
    await app.close();
  }
});

test('会话 Cookie 不可被脚本读取（HttpOnly）且服务端不信任客户端传入的 userId 参数', async () => {
  const app = await startApp({ fetchImpl: createFakePhoton().fetchImpl });
  try {
    const a = await signup(app, 'sec_a');
    const b = await signup(app, 'sec_b');
    const listB = b.defaultListId;
    await b.post(`/api/lists/${listB}/items`, { name: 'B 的私房菜', category: '中餐' });

    // A 试图通过查询参数 / 请求体伪造 userId 或 listId 越权
    const byQuery = await a.get(`/api/lists/${listB}/items?userId=${b.user.id}`);
    assert.equal(byQuery.status, 404);
    const byBody = await a.post('/api/pick', { mode: 'list', listId: listB, userId: b.user.id });
    assert.equal(byBody.status, 404);
    const byImport = await a.post(`/api/lists/${listB}/import`, { text: '越权导入, 中餐, 100', userId: b.user.id });
    assert.equal(byImport.status, 404);

    const bItems = await b.get(`/api/lists/${listB}/items`);
    assert.equal(bItems.data.items.length, 1);

    const reg = await app.client().post('/api/auth/register', { username: 'sec_new', password: 'Passw0rd123' });
    const cookie = reg.headers.getSetCookie().join(';');
    assert.match(cookie, /HttpOnly/);
    assert.equal(reg.data.user.password_hash, undefined);
    assert.ok(!JSON.stringify(reg.data).includes('scrypt'));
  } finally {
    await app.close();
  }
});
