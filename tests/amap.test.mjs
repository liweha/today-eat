// 高德数据源：优先使用、5km 过滤与分类映射、分页合并、失败/空结果回退 Photon、空结果不缓存
import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, login, createFakePhoton, createFakeAmap, routeFetch, DEMO, CENTER } from './helpers.mjs';
import { mapAmapCategory } from '../src/utils.mjs';

const AMAP_HOST = 'amap.test';
const AMAP_BASE = `https://${AMAP_HOST}/v3/place/around`;

test('高德分类映射：按 type 与店名归入产品分类', () => {
  assert.equal(mapAmapCategory('餐饮服务;中餐厅;川菜;', '川味小炒'), 'chinese');
  assert.equal(mapAmapCategory('餐饮服务;中餐厅;火锅店;', '蜀大侠火锅'), 'hotpot_bbq');
  assert.equal(mapAmapCategory('餐饮服务;咖啡厅;咖啡厅;', '瑞幸咖啡'), 'cafe');
  assert.equal(mapAmapCategory('餐饮服务;中餐厅;面馆;', '兰州拉面'), 'noodles');
  assert.equal(mapAmapCategory('餐饮服务;快餐厅;肯德基;', '肯德基'), 'fastfood');
  assert.equal(mapAmapCategory('餐饮服务;中餐厅;', '无名小店'), 'chinese');
  assert.equal(mapAmapCategory('餐饮服务;', '烧烤小站'), 'hotpot_bbq');
  assert.equal(mapAmapCategory('', '奶茶铺'), 'cafe');
  assert.equal(mapAmapCategory('生活服务;', '打印店'), 'other');
});

test('配置 AMAP_KEY 时优先走高德：分页合并、5km 过滤、地址清洗、缓存与刷新', async () => {
  const amap = createFakeAmap();
  const photon = createFakePhoton();
  const app = await startApp({
    fetchImpl: routeFetch({ amap, photon, amapHost: AMAP_HOST }),
    amapKey: 'unit-test-key',
    amapBaseUrl: AMAP_BASE,
  });
  try {
    const client = await login(app, DEMO.username, DEMO.password);
    const res = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(res.status, 200);
    assert.equal(res.data.source, '高德地图 · AMap');
    assert.equal(res.data.count, 6);
    assert.equal(res.data.totalCount, 6);
    assert.equal(res.data.cached, false);
    assert.equal(res.data.stale, false);

    const names = res.data.items.map((it) => it.name);
    assert.ok(!names.includes('远方餐厅'), '超过 5km 的 POI 应被过滤');
    assert.ok(!names.includes(''), '空名 POI 应被过滤');
    for (const item of res.data.items) {
      assert.ok(item.distanceM <= 5000 && item.distanceM > 0, `${item.name} 距离 ${item.distanceM}`);
      assert.ok(item.address.length > 0);
      assert.ok(item.id.startsWith('amap_'));
    }
    const byName = Object.fromEntries(res.data.items.map((it) => [it.name, it]));
    assert.equal(byName['川味小炒'].category, 'chinese');
    assert.equal(byName['蜀大侠火锅'].category, 'hotpot_bbq');
    assert.equal(byName['瑞幸咖啡'].category, 'cafe');
    assert.equal(byName['兰州拉面'].category, 'noodles');
    assert.equal(byName['肯德基'].category, 'fastfood');
    assert.match(byName['川味小炒'].address, /春熙路/);
    assert.equal(byName['肯德基'].address, '锦江区 · 成都市', '高德返回 ["[]"] 应视为空地址并用行政区补齐');
    // 距离用球面公式重算，而不是直接照抄高德 distance 字段
    assert.notEqual(byName['川味小炒'].distanceM, 222);

    // 两页并发请求，带 key、types=050000、radius=5000
    assert.equal(amap.state.calls.length, 2);
    for (const url of amap.state.calls) {
      assert.match(url, /key=unit-test-key/);
      assert.match(url, /types=050000/);
      assert.match(url, /radius=5000/);
      assert.match(url, /location=104\.081(,|%2C)30\.657/);
    }
    assert.ok(amap.state.calls.some((u) => /page=1/.test(u)));
    assert.ok(amap.state.calls.some((u) => /page=2/.test(u)));
    assert.equal(photon.state.calls.length, 0, '高德有结果时不应再请求 Photon');

    const cached = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(cached.data.cached, true);
    assert.equal(cached.data.count, 6);
    assert.equal(amap.state.calls.length, 2, '缓存命中不应再请求高德');

    const refreshed = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}&refresh=1`);
    assert.equal(refreshed.data.cached, false);
    assert.equal(amap.state.calls.length, 4);
  } finally {
    await app.close();
  }
});

test('高德请求失败时自动回退 Photon，并在响应中如实标明来源', async () => {
  const amap = createFakeAmap();
  amap.state.fail = true;
  const photon = createFakePhoton();
  const app = await startApp({
    fetchImpl: routeFetch({ amap, photon, amapHost: AMAP_HOST }),
    amapKey: 'unit-test-key',
    amapBaseUrl: AMAP_BASE,
  });
  try {
    const client = await login(app, DEMO.username, DEMO.password);
    const res = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(res.status, 200);
    assert.equal(res.data.source, 'OpenStreetMap · Photon');
    assert.equal(res.data.count, 4);
    assert.ok(amap.state.calls.length >= 2);
    assert.ok(photon.state.calls.length >= 2);
    assert.match(res.data.notice, /已找到 4 家/);
  } finally {
    await app.close();
  }
});

test('高德 Key 无效（status=0）时同样回退 Photon，不把 502 暴露给用户', async () => {
  const amap = createFakeAmap();
  amap.state.invalidKey = true;
  const photon = createFakePhoton();
  const app = await startApp({
    fetchImpl: routeFetch({ amap, photon, amapHost: AMAP_HOST }),
    amapKey: 'bad-key',
    amapBaseUrl: AMAP_BASE,
  });
  try {
    const client = await login(app, DEMO.username, DEMO.password);
    const res = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(res.status, 200);
    assert.equal(res.data.source, 'OpenStreetMap · Photon');
    assert.equal(res.data.count, 4);
  } finally {
    await app.close();
  }
});

test('高德与 Photon 都返回 0：不写缓存、不误报「服务不可用」，提示不代表附近没有餐馆', async () => {
  const amap = createFakeAmap({ pois: [] });
  const photon = createFakePhoton({ features: [] });
  const app = await startApp({
    fetchImpl: routeFetch({ amap, photon, amapHost: AMAP_HOST }),
    amapKey: 'unit-test-key',
    amapBaseUrl: AMAP_BASE,
  });
  try {
    const client = await login(app, DEMO.username, DEMO.password);
    const first = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(first.status, 200);
    assert.equal(first.data.count, 0);
    assert.equal(first.data.totalCount, 0);
    assert.equal(first.data.source, '高德地图 · AMap');
    assert.equal(first.data.cached, false);
    assert.match(first.data.notice, /不代表附近没有餐馆/);
    assert.match(first.data.notice, /高德地图/);

    const callsAfterFirst = amap.state.calls.length;
    const second = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(second.data.cached, false, '空结果不应被缓存 10 分钟');
    assert.ok(amap.state.calls.length > callsAfterFirst, '再次访问应重新请求上游');
  } finally {
    await app.close();
  }
});

test('未配置 AMAP_KEY 时不请求高德，直接用 Photon', async () => {
  const amap = createFakeAmap();
  const photon = createFakePhoton();
  const app = await startApp({
    fetchImpl: routeFetch({ amap, photon, amapHost: AMAP_HOST }),
    amapBaseUrl: AMAP_BASE,
  });
  try {
    const client = await login(app, DEMO.username, DEMO.password);
    const res = await client.get(`/api/nearby?lat=${CENTER.lat}&lon=${CENTER.lon}`);
    assert.equal(res.status, 200);
    assert.equal(res.data.source, 'OpenStreetMap · Photon');
    assert.equal(amap.state.calls.length, 0);
  } finally {
    await app.close();
  }
});
