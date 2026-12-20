// T2：注册 / 登录 / 退出 + 会话 Cookie + 用户间数据隔离
import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, signup, login, DEMO } from './helpers.mjs';

test('注册成功返回 201 并自动创建默认清单，Cookie 带 HttpOnly', async () => {
  const app = await startApp();
  try {
    const client = app.client();
    const res = await client.post('/api/auth/register', { username: '小明_01', password: 'Passw0rd123', nickname: '小明' });
    assert.equal(res.status, 201);
    assert.equal(res.data.user.username, '小明_01');
    assert.equal(res.data.user.nickname, '小明');
    assert.ok(res.data.defaultListId > 0);
    assert.equal(res.data.user.password_hash, undefined);

    const setCookie = res.headers.getSetCookie().join(';');
    assert.match(setCookie, /sid=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Path=\//);

    const lists = await client.get('/api/lists');
    assert.equal(lists.data.lists.length, 1);
    assert.equal(lists.data.lists[0].name, '我的常吃清单');
    assert.equal(lists.data.lists[0].isDefault, true);

    const me = await client.get('/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.data.user.username, '小明_01');
  } finally {
    await app.close();
  }
});

test('注册校验：用户名非法 400、密码过弱 400、重复用户名 409', async () => {
  const app = await startApp();
  try {
    const client = app.client();
    const badName = await client.post('/api/auth/register', { username: 'a', password: 'Passw0rd123' });
    assert.equal(badName.status, 400);
    assert.equal(badName.data.error.code, 'VALIDATION_ERROR');

    const weak = await client.post('/api/auth/register', { username: 'weakuser', password: '12345678' });
    assert.equal(weak.status, 400);
    assert.match(weak.data.error.message, /字母和数字/);

    const shortPw = await client.post('/api/auth/register', { username: 'weakuser', password: 'ab1' });
    assert.equal(shortPw.status, 400);

    const taken = await client.post('/api/auth/register', { username: 'demo', password: 'Passw0rd123' });
    assert.equal(taken.status, 409);
    assert.equal(taken.data.error.code, 'USERNAME_TAKEN');

    const longNick = await client.post('/api/auth/register', { username: 'nickuser', password: 'Passw0rd123', nickname: '一二三四五六七八九十一二三四五六七八九十一' });
    assert.equal(longNick.status, 400);
  } finally {
    await app.close();
  }
});

test('登录：正确密码 200；错误密码与不存在账号统一 401 且不泄露原因', async () => {
  const app = await startApp();
  try {
    const ok = await login(app, DEMO.username, DEMO.password);
    assert.equal(ok.user.username, 'demo');

    const client = app.client();
    const wrongPw = await client.post('/api/auth/login', { username: 'demo', password: 'WrongPass123' });
    const noUser = await client.post('/api/auth/login', { username: 'ghost_user', password: 'WrongPass123' });
    assert.equal(wrongPw.status, 401);
    assert.equal(noUser.status, 401);
    assert.equal(wrongPw.data.error.code, 'INVALID_CREDENTIALS');
    assert.equal(noUser.data.error.message, wrongPw.data.error.message);
  } finally {
    await app.close();
  }
});

test('退出登录后会话失效（旧 Cookie 不可再用）', async () => {
  const app = await startApp();
  try {
    const client = await login(app, DEMO.username, DEMO.password);
    const oldCookie = client.cookie;
    const out = await client.post('/api/auth/logout');
    assert.equal(out.status, 204);
    assert.match(out.headers.getSetCookie().join(';'), /Max-Age=0/);

    const replay = app.client(oldCookie);
    const me = await replay.get('/api/auth/me');
    assert.equal(me.status, 401);
  } finally {
    await app.close();
  }
});

test('数据隔离：用户 B 访问用户 A 的清单 / 条目 / 历史均返回 404，A 的数据不受影响', async () => {
  const app = await startApp();
  try {
    const alice = await signup(app, 'alice_iso');
    const bob = await signup(app, 'bob_iso');
    const listId = alice.defaultListId;

    const added = await alice.post(`/api/lists/${listId}/items`, { name: '只属于 Alice 的店', category: 'chinese', distanceM: 300 });
    assert.equal(added.status, 201);
    const itemId = added.data.item.id;

    // B 对 A 的清单：读、加、改、删、导入、导出全部 404
    assert.equal((await bob.get(`/api/lists/${listId}/items`)).status, 404);
    assert.equal((await bob.post(`/api/lists/${listId}/items`, { name: '入侵', category: 'other' })).status, 404);
    assert.equal((await bob.post(`/api/lists/${listId}/import`, { text: '入侵店, 中餐, 100' })).status, 404);
    assert.equal((await bob.get(`/api/lists/${listId}/export.csv`)).status, 404);
    assert.equal((await bob.del(`/api/lists/${listId}`)).status, 404);

    // B 对 A 的条目：改、删 404
    assert.equal((await bob.patch(`/api/items/${itemId}`, { isFavorite: true })).status, 404);
    assert.equal((await bob.del(`/api/items/${itemId}`)).status, 404);

    // B 对 A 的抽取历史：采纳 404
    const listPick = await alice.post('/api/pick', { mode: 'list', listId });
    assert.equal(listPick.status, 200);
    const historyId = listPick.data.pick.historyId;
    assert.equal((await bob.post(`/api/history/${historyId}/accept`)).status, 404);
    assert.equal((await bob.get('/api/history')).data.items.length, 0);

    // A 的数据完好：条目还在且未被收藏，历史只有自己的 1 条
    const aItems = await alice.get(`/api/lists/${listId}/items`);
    assert.equal(aItems.data.items.length, 1);
    assert.equal(aItems.data.items[0].name, '只属于 Alice 的店');
    assert.equal(aItems.data.items[0].isFavorite, false);
    assert.equal((await alice.get('/api/history')).data.items.length, 1);
  } finally {
    await app.close();
  }
});
