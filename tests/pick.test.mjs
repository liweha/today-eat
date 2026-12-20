// T4：随机抽取与采纳（nearby / list 双模式、排除、无候选 409、采纳幂等）
import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, createFakePhoton, login, signup, DEMO, CENTER } from './helpers.mjs';

async function setup() {
  const photon = createFakePhoton();
  const app = await startApp({ fetchImpl: photon.fetchImpl });
  const client = await login(app, DEMO.username, DEMO.password);
  return { app, client, photon };
}

test('附近模式：结果始终来自 5km 候选集合，写入历史并返回候选数与来源', async () => {
  const { app, client } = await setup();
  try {
    const nearby = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    // 演示账号的默认清单里「川味小炒」已被屏蔽，附近模式抽取时会被跳过
    const pool = nearby.data.items.map((it) => it.name).filter((n) => n !== '川味小炒');
    assert.equal(pool.length, 3);

    const seen = new Set();
    for (let i = 0; i < 20; i += 1) {
      const res = await client.post('/api/pick', { mode: 'nearby', lat: CENTER.lat, lon: CENTER.lon });
      assert.equal(res.status, 200);
      assert.equal(res.data.candidateCount, 3);
      assert.ok(pool.includes(res.data.pick.name), `抽到了候选之外的 ${res.data.pick.name}`);
      assert.equal(res.data.pick.mode, 'nearby');
      assert.ok(res.data.pick.distanceM <= 5000);
      assert.ok(res.data.pick.historyId > 0);
      assert.match(res.data.source, /OpenStreetMap/);
      seen.add(res.data.pick.name);
    }
    assert.ok(seen.size >= 2, '20 次等概率抽取不应总落到同一家');

    const history = await client.get('/api/history');
    assert.equal(history.data.items.length, 21, '演示历史 1 条 + 本次 20 条');
    assert.equal(history.data.items[0].accepted, false);
    assert.equal(history.data.items[0].mode, 'nearby');
  } finally {
    await app.close();
  }
});

test('excludeIds 生效：排除 3 家后只会抽到剩下的那一家；全部排除则 409 NO_CANDIDATES', async () => {
  const { app, client } = await setup();
  try {
    const res = await client.post('/api/pick', {
      mode: 'nearby', lat: CENTER.lat, lon: CENTER.lon,
      excludeIds: ['101', '102', '103'],
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.pick.name, '兰州拉面');
    assert.equal(res.data.pick.externalId, '104');
    assert.equal(res.data.candidateCount, 1);

    const none = await client.post('/api/pick', {
      mode: 'nearby', lat: CENTER.lat, lon: CENTER.lon,
      excludeIds: ['101', '102', '103', '104'],
    });
    assert.equal(none.status, 409);
    assert.equal(none.data.error.code, 'NO_CANDIDATES');
  } finally {
    await app.close();
  }
});

test('分类筛选抽取：category=cafe 时结果必为咖啡甜品；不支持的分类 400', async () => {
  const { app, client } = await setup();
  try {
    for (let i = 0; i < 5; i += 1) {
      const res = await client.post('/api/pick', { mode: 'nearby', lat: CENTER.lat, lon: CENTER.lon, category: 'cafe' });
      assert.equal(res.status, 200);
      assert.equal(res.data.pick.name, '瑞幸咖啡');
      assert.equal(res.data.pick.category, 'cafe');
      assert.equal(res.data.pick.categoryLabel, '咖啡甜品');
      assert.equal(res.data.candidateCount, 1);
    }
    const bad = await client.post('/api/pick', { mode: 'nearby', lat: CENTER.lat, lon: CENTER.lon, category: 'nope' });
    assert.equal(bad.status, 400);
    assert.equal((await client.post('/api/pick', { mode: 'other', lat: CENTER.lat, lon: CENTER.lon })).status, 400);
    assert.equal((await client.post('/api/pick', { mode: 'nearby' })).status, 400);
  } finally {
    await app.close();
  }
});

test('附近模式尊重「已屏蔽」清单项：屏蔽「蜀大侠火锅」后再也抽不到它', async () => {
  const { app, client } = await setup();
  try {
    const listId = (await client.get('/api/lists')).data.lists[0].id;
    const added = await client.post(`/api/lists/${listId}/items`, { name: '蜀大侠火锅', category: '火锅烧烤', distanceM: 1200 });
    assert.equal(added.status, 201);
    const patched = await client.patch(`/api/items/${added.data.item.id}`, { isBlocked: true });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.item.isBlocked, true);

    const seen = new Set();
    for (let i = 0; i < 25; i += 1) {
      const res = await client.post('/api/pick', { mode: 'nearby', lat: CENTER.lat, lon: CENTER.lon });
      assert.equal(res.status, 200);
      assert.equal(res.data.candidateCount, 2);
      assert.notEqual(res.data.pick.name, '蜀大侠火锅');
      seen.add(res.data.pick.name);
    }
    assert.ok([...seen].every((n) => n !== '蜀大侠火锅'));
  } finally {
    await app.close();
  }
});

test('我的清单模式：跳过已屏蔽项、支持 excludeIds、结果记为 list 来源', async () => {
  const { app, client } = await setup();
  try {
    const listId = (await client.get('/api/lists')).data.lists[0].id;
    const items = (await client.get(`/api/lists/${listId}/items`)).data.items;
    const active = items.filter((it) => !it.isBlocked);
    const blocked = items.filter((it) => it.isBlocked);
    assert.equal(active.length, 7);
    assert.equal(blocked.length, 1);

    const res = await client.post('/api/pick', { mode: 'list', listId });
    assert.equal(res.status, 200);
    assert.equal(res.data.candidateCount, 7);
    assert.equal(res.data.pick.mode, 'list');
    assert.equal(res.data.pick.source, 'list');
    assert.ok(active.some((it) => it.name === res.data.pick.name));
    assert.ok(!blocked.some((it) => it.name === res.data.pick.name));

    // 排除 6 项，只剩 1 项
    const excludeIds = active.slice(1).map((it) => it.id);
    const only = await client.post('/api/pick', { mode: 'list', listId, excludeIds });
    assert.equal(only.status, 200);
    assert.equal(only.data.candidateCount, 1);
    assert.equal(only.data.pick.name, active[0].name);
    assert.equal(only.data.pick.itemId, active[0].id);

    // 不传 listId 时默认落到默认清单
    const fallback = await client.post('/api/pick', { mode: 'list' });
    assert.equal(fallback.status, 200);
    assert.ok(active.some((it) => it.name === fallback.data.pick.name));
  } finally {
    await app.close();
  }
});

test('清单里全部被屏蔽时 409；新建空清单抽取也是 409', async () => {
  const app = await startApp({ fetchImpl: createFakePhoton().fetchImpl });
  try {
    const client = await signup(app, 'empty_pool');
    const empty = await client.post('/api/pick', { mode: 'list' });
    assert.equal(empty.status, 409);
    assert.equal(empty.data.error.code, 'NO_CANDIDATES');

    const listId = client.defaultListId;
    const item = await client.post(`/api/lists/${listId}/items`, { name: '唯一一家', category: '中餐' });
    await client.patch(`/api/items/${item.data.item.id}`, { isBlocked: true });
    const blockedOnly = await client.post('/api/pick', { mode: 'list', listId });
    assert.equal(blockedOnly.status, 409);
    assert.equal(blockedOnly.data.error.code, 'NO_CANDIDATES');

    const otherList = await client.post('/api/lists', { name: '朋友的清单' });
    const otherListId = otherList.data.list.id;
    await client.post(`/api/lists/${otherListId}/items`, { name: '别家的店', category: '快餐' });
    const pickOther = await client.post('/api/pick', { mode: 'list', listId: otherListId });
    assert.equal(pickOther.status, 200);
    assert.equal(pickOther.data.pick.name, '别家的店');

    // 使用他人的清单 ID 抽取 → 404
    const intruder = await signup(app, 'intruder_pick');
    const denied = await intruder.post('/api/pick', { mode: 'list', listId: otherListId });
    assert.equal(denied.status, 404);
  } finally {
    await app.close();
  }
});

test('采纳：POST /api/history/:id/accept 幂等，历史与统计同步更新', async () => {
  const { app, client } = await setup();
  try {
    const before = (await client.get('/api/stats')).data;
    const picked = await client.post('/api/pick', { mode: 'list' });
    const historyId = picked.data.pick.historyId;

    const first = await client.post(`/api/history/${historyId}/accept`);
    assert.equal(first.status, 200);
    assert.deepEqual(first.data, { id: historyId, accepted: true });
    const second = await client.post(`/api/history/${historyId}/accept`);
    assert.equal(second.status, 200);

    const history = (await client.get('/api/history')).data.items;
    assert.equal(history.filter((x) => x.id === historyId && x.accepted).length, 1);

    const after = (await client.get('/api/stats')).data;
    assert.equal(after.picks, before.picks + 1);
    assert.equal(after.accepted, before.accepted + 1);

    assert.equal((await client.post('/api/history/99999/accept')).status, 404);

    const cleared = await client.del('/api/history');
    assert.equal(cleared.data.deleted, after.picks);
    assert.equal((await client.get('/api/history')).data.items.length, 0);
  } finally {
    await app.close();
  }
});
