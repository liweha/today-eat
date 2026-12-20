// T1：仓库骨架 + SQLite 初始化 + /health + 统一 404
import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, DEMO } from './helpers.mjs';

test('GET /health 返回 200、db:"ok" 与版本号', async () => {
  const app = await startApp({ version: 'a1b2c3d' });
  try {
    const res = await app.client().get('/health');
    assert.equal(res.status, 200);
    assert.equal(res.data.status, 'ok');
    assert.equal(res.data.service, 'today-eat');
    assert.equal(res.data.db, 'ok');
    assert.equal(res.data.version, 'a1b2c3d');
    assert.ok(res.data.uptimeSec >= 0);
    assert.match(res.data.node, /^v\d+/);
    assert.match(res.data.time, /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    await app.close();
  }
});

test('种子数据：演示账号 demo 可登录，默认清单含 8 条美食与 1 条已采纳历史', async () => {
  const app = await startApp();
  try {
    const client = app.client();
    const login = await client.post('/api/auth/login', DEMO);
    assert.equal(login.status, 200);
    assert.equal(login.data.user.username, 'demo');
    assert.equal(login.data.user.nickname, '干饭小队长');

    const lists = await client.get('/api/lists');
    assert.equal(lists.status, 200);
    assert.equal(lists.data.lists.length, 1);
    assert.equal(lists.data.lists[0].name, '我的常吃清单');
    assert.equal(lists.data.lists[0].itemCount, 8);
    assert.equal(lists.data.lists[0].blockedCount, 1);

    const history = await client.get('/api/history');
    assert.equal(history.data.items.length, 1);
    assert.equal(history.data.items[0].accepted, true);
  } finally {
    await app.close();
  }
});

test('未知 API 返回 JSON 404；未知页面返回自定义 HTML 404；不带 Cookie 时 /api/lists 为 401', async () => {
  const app = await startApp();
  try {
    const client = app.client();
    const api404 = await client.get('/api/not-exist');
    assert.equal(api404.status, 404);
    assert.equal(api404.data.error.code, 'ROUTE_NOT_FOUND');
    assert.match(api404.headers.get('content-type'), /application\/json/);

    const page404 = await client.get('/no-such-page');
    assert.equal(page404.status, 404);
    assert.match(page404.headers.get('content-type'), /text\/html/);
    assert.match(page404.text, /404/);
    assert.match(page404.text, /这家店没找到/);

    const unauthorized = await client.get('/api/lists');
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.data.error.code, 'UNAUTHORIZED');
  } finally {
    await app.close();
  }
});

test('前端静态资源可访问：首页、app.js、styles.css、图标与错误页', async () => {
  const app = await startApp();
  try {
    const client = app.client();
    for (const [p, type] of [['/', /text\/html/], ['/app.js', /javascript/], ['/styles.css', /text\/css/], ['/favicon.svg', /svg/]]) {
      const res = await client.get(p);
      assert.equal(res.status, 200, `${p} 应返回 200`);
      assert.match(res.headers.get('content-type'), type);
      assert.ok(res.text.length > 50, `${p} 不应为空`);
    }
    const dist = await client.get('/dist/index.html');
    assert.equal(dist.status, 404);
  } finally {
    await app.close();
  }
});
