// T3：附近 5km 搜索（Photon + Haversine 过滤 + 分类 + 两级缓存 + 降级）
import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, createFakePhoton, login, DEMO, CENTER } from './helpers.mjs';

async function demoClient() {
  const photon = createFakePhoton();
  const app = await startApp({ fetchImpl: photon.fetchImpl });
  const client = await login(app, DEMO.username, DEMO.password);
  return { app, client, photon };
}

test('附近搜索：只保留 ≤5000m 且有名称的餐饮 POI，并按名称/菜系正确分类', async () => {
  const { app, client, photon } = await demoClient();
  try {
    const res = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(res.status, 200);
    assert.equal(res.data.radiusM, 5000);
    assert.equal(res.data.source, 'OpenStreetMap · Photon');
    assert.equal(res.data.stale, false);
    assert.equal(res.data.cached, false);
    assert.equal(res.data.count, 4);
    assert.equal(res.data.center.lat, CENTER.lat);

    const names = res.data.items.map((it) => it.name);
    assert.deepEqual(names.sort(), ['兰州拉面', '川味小炒', '瑞幸咖啡', '蜀大侠火锅'].sort());
    for (const item of res.data.items) {
      assert.ok(item.distanceM <= 5000 && item.distanceM > 0, `${item.name} 距离 ${item.distanceM}`);
      assert.ok(item.categoryLabel.length > 0);
      assert.ok(item.address.length > 0);
      assert.ok(Number.isFinite(item.lat) && Number.isFinite(item.lon));
      assert.ok(item.id);
    }
    const byName = Object.fromEntries(res.data.items.map((it) => [it.name, it]));
    assert.equal(byName['川味小炒'].category, 'chinese');
    assert.equal(byName['蜀大侠火锅'].category, 'hotpot_bbq');
    assert.equal(byName['瑞幸咖啡'].category, 'cafe');
    assert.equal(byName['兰州拉面'].category, 'noodles');
    assert.match(byName['川味小炒'].address, /春熙路/);

    // 上游确实被调用过，且带上了 bbox 与经纬度
    assert.ok(photon.state.calls.length >= 2);
    assert.match(photon.state.calls[0], /bbox=/);
    assert.match(photon.state.calls[0], /lat=30\.657/);
  } finally {
    await app.close();
  }
});

test('分类筛选：category=cafe 只返回咖啡甜品；非法分类 400', async () => {
  const { app, client } = await demoClient();
  try {
    const cafe = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}&category=cafe`);
    assert.equal(cafe.status, 200);
    assert.equal(cafe.data.count, 1);
    assert.equal(cafe.data.items[0].name, '瑞幸咖啡');
    assert.equal(cafe.data.totalCount, 4);

    const bad = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}&category=unknown_food`);
    assert.equal(bad.status, 400);
    assert.equal((await client.get('/api/nearby?lat=200&lon=104')).status, 400);
    assert.equal((await client.get('/api/nearby?lat=&lon=')).status, 400);
  } finally {
    await app.close();
  }
});

test('缓存命中：10 分钟内相同坐标直接读缓存，不再请求上游', async () => {
  const { app, client, photon } = await demoClient();
  try {
    const first = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(first.data.cached, false);
    const callsAfterFirst = photon.state.calls.length;
    assert.ok(callsAfterFirst >= 2);

    const second = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(second.status, 200);
    assert.equal(second.data.cached, true);
    assert.equal(second.data.count, 4);
    assert.equal(photon.state.calls.length, callsAfterFirst, '缓存命中不应再调用上游');

    const refreshed = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}&refresh=1`);
    assert.equal(refreshed.data.cached, false);
    assert.ok(photon.state.calls.length > callsAfterFirst, 'refresh=1 应强制刷新');
  } finally {
    await app.close();
  }
});

test('上游全部失败且无缓存 → 502 NEARBY_UPSTREAM；未登录 401', async () => {
  const photon = createFakePhoton();
  photon.state.fail = true;
  const app = await startApp({ fetchImpl: photon.fetchImpl });
  try {
    const anon = app.client();
    assert.equal((await anon.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`)).status, 401);

    const client = await login(app, DEMO.username, DEMO.password);
    const res = await client.get('/api/nearby?lat=31.2304&lon=121.4737');
    assert.equal(res.status, 502);
    assert.equal(res.data.error.code, 'NEARBY_UPSTREAM');
    assert.match(res.data.error.message, /暂时不可用/);
  } finally {
    await app.close();
  }
});

test('上游失败但有 24 小时内陈旧缓存 → 返回 stale 结果并提示，而不是报错', async () => {
  const clock = { t: Date.now() };
  const photon = createFakePhoton();
  const app = await startApp({ fetchImpl: photon.fetchImpl, now: () => clock.t });
  try {
    const client = await login(app, DEMO.username, DEMO.password);
    const fresh = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(fresh.data.stale, false);

    clock.t += 11 * 60 * 1000; // 超过 10 分钟 TTL
    photon.state.fail = true;
    const stale = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(stale.status, 200);
    assert.equal(stale.data.stale, true);
    assert.equal(stale.data.cached, true);
    assert.equal(stale.data.count, 4);
    assert.match(stale.data.notice, /缓存/);

    clock.t += 25 * 60 * 60 * 1000; // 超过 24 小时兜底窗口
    const expired = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(expired.status, 502);
    assert.equal(expired.data.error.code, 'NEARBY_UPSTREAM');
  } finally {
    await app.close();
  }
});

test('地标搜索：常见地标返回坐标与标签，不存在的地标 404，过短输入 400', async () => {
  const photon = createFakePhoton({
    geocode: { query: '春熙路', features: [{ coordinates: [104.081, 30.657], properties: { name: '春熙路', city: '成都市' } }] },
  });
  const app = await startApp({ fetchImpl: photon.fetchImpl });
  try {
    const client = await login(app, DEMO.username, DEMO.password);
    const ok = await client.get('/api/geo/search?q=' + encodeURIComponent('春熙路'));
    assert.equal(ok.status, 200);
    assert.equal(ok.data.place.label, '春熙路 · 成都市');
    assert.equal(ok.data.place.lat, 30.657);
    assert.equal(ok.data.place.lon, 104.081);

    const missing = await client.get('/api/geo/search?q=' + encodeURIComponent('不存在的地标xyz'));
    assert.equal(missing.status, 404);
    assert.equal(missing.data.error.code, 'PLACE_NOT_FOUND');

    const tooShort = await client.get('/api/geo/search?q=' + encodeURIComponent('春'));
    assert.equal(tooShort.status, 400);

    const anon = app.client();
    assert.equal((await anon.get('/api/geo/search?q=' + encodeURIComponent('春熙路'))).status, 401);
  } finally {
    await app.close();
  }
});
