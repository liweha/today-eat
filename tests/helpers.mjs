// 测试辅助：启动临时应用实例、带 Cookie 的请求客户端、可编排的 Photon 假上游
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.mjs';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
export const CENTER = { lat: 30.657, lon: 104.081 };

export const DEMO = { username: 'demo', password: 'Demo@12345' };

/** 生成 5km 内外的假 Photon 要素：4 个合法餐饮（≤5km）+ 若干应被过滤的要素。 */
export function sampleFeatures() {
  const base = { osm_key: 'amenity', osm_type: 'node', city: '成都市', district: '锦江区' };
  return [
    { type: 'Feature', geometry: { type: 'Point', coordinates: [104.0815, 30.659] }, properties: { ...base, osm_id: 101, osm_value: 'restaurant', name: '川味小炒', cuisine: 'sichuan', street: '春熙路', housenumber: '10' } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [104.0820, 30.668] }, properties: { ...base, osm_id: 102, osm_value: 'restaurant', name: '蜀大侠火锅', cuisine: 'hotpot', street: '总府路', housenumber: '2' } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [104.0805, 30.660] }, properties: { ...base, osm_id: 103, osm_value: 'cafe', name: '瑞幸咖啡', street: '春熙路', housenumber: '88' } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [104.0830, 30.6615] }, properties: { ...base, osm_id: 104, osm_value: 'restaurant', name: '兰州拉面', cuisine: 'noodle', street: '红星路', housenumber: '5' } },
    // 以下要素都应被过滤
    { type: 'Feature', geometry: { type: 'Point', coordinates: [104.081, 30.657] }, properties: { ...base, osm_id: 105, osm_value: 'bus_stop', name: '春熙路站' } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [104.081, 30.6575] }, properties: { ...base, osm_id: 106, osm_value: 'shop', name: '便利店' } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [104.081, 30.6571] }, properties: { ...base, osm_id: 107, osm_value: 'restaurant', name: '' } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [104.081, 30.720] }, properties: { ...base, osm_id: 108, osm_value: 'restaurant', name: '远方餐厅' } },
  ];
}

/** 假 Photon：记录调用次数，按关键词返回不同结果；可注入失败。 */
export function createFakePhoton(options = {}) {
  const features = options.features || sampleFeatures();
  const state = { calls: [], fail: false, failAfter: options.failAfter ?? Infinity };
  async function fetchImpl(url) {
    state.calls.push(String(url));
    const parsed = new URL(String(url));
    if (state.fail || state.calls.length > state.failAfter) {
      throw new Error('connect ETIMEDOUT (fake upstream)');
    }
    const q = parsed.searchParams.get('q') || '';
    if (options.geocode && !/^(restaurant|cafe|美食)$/.test(q)) {
      const match = q === options.geocode.query ? options.geocode.features : [];
      return jsonResponse({ type: 'FeatureCollection', features: match.map((f) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: f.coordinates }, properties: f.properties })) });
    }
    return jsonResponse({ type: 'FeatureCollection', features });
  }
  return { fetchImpl, state };
}

/** 生成 5km 内的假高德 POI：合法项 + 超距、空名等应被过滤的项。 */
export function sampleAmapPois() {
  const base = { pname: '四川省', cityname: '成都市', adname: '锦江区' };
  return [
    { id: 'B001', name: '川味小炒', type: '餐饮服务;中餐厅;川菜;', address: '春熙路10号', location: '104.0815,30.659', distance: '222', ...base },
    { id: 'B002', name: '蜀大侠火锅', type: '餐饮服务;中餐厅;火锅店;', address: '总府路2号', location: '104.0820,30.668', distance: '1225', ...base },
    { id: 'B003', name: '瑞幸咖啡', type: '餐饮服务;咖啡厅;咖啡厅;', address: '春熙路88号', location: '104.0805,30.660', distance: '334', ...base },
    { id: 'B004', name: '兰州拉面', type: '餐饮服务;中餐厅;面馆;', address: '红星路5号', location: '104.0830,30.6615', distance: '590', ...base },
    { id: 'B006', name: '肯德基', type: '餐饮服务;快餐厅;肯德基;', address: ['[]'], location: '104.0820,30.658', distance: '157', ...base, __page: 2 },
    { id: 'B008', name: '无名小店', type: '餐饮服务;中餐厅;', address: ['[]'], location: '104.0810,30.6573', distance: '33', ...base },
    { id: 'B005', name: '远方餐厅', type: '餐饮服务;中餐厅;', address: '很远', location: '104.0810,30.720', distance: '7000', ...base },
    { id: 'B007', name: '', type: '餐饮服务;中餐厅;', address: '空名', location: '104.0810,30.658', distance: '110', ...base },
  ];
}

/** 假高德 Web 服务（周边搜索）：记录请求 URL、按 page 分页返回 pois；可注入失败或空结果。 */
export function createFakeAmap(options = {}) {
  const state = { calls: [], fail: false, invalidKey: false };
  async function fetchImpl(url) {
    state.calls.push(String(url));
    if (state.fail) throw new Error('connect ETIMEDOUT (fake amap)');
    if (state.invalidKey) {
      return jsonResponse({ status: '0', info: 'INVALID_USER_KEY', infocode: '10001' });
    }
    const parsed = new URL(String(url));
    const page = Number(parsed.searchParams.get('page') || '1');
    const source = options.pois || sampleAmapPois();
    const list = source.filter((p) => (p.__page || 1) === page).map(({ __page, ...rest }) => rest);
    return jsonResponse({ status: '1', info: 'OK', infocode: '10000', count: String(list.length), pois: list });
  }
  return { fetchImpl, state };
}

/** 把高德与 Photon 两个假上游按请求域名/路径分流。 */
export function routeFetch({ amap, photon, amapHost = 'amap.test' }) {
  return (url, opts) => {
    if (String(url).includes(amapHost)) return amap.fetchImpl(url, opts);
    return photon.fetchImpl(url, opts);
  };
}

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

/** 启动一个独立的内存应用实例并返回客户端工厂。 */
export async function startApp(options = {}) {
  const app = createApp({
    rootDir: ROOT_DIR,
    publicDir: PUBLIC_DIR,
    dbPath: ':memory:',
    logger: null,
    version: options.version || 'test',
    sleep: async () => {},
    ...options,
  });
  await new Promise((resolve, reject) => {
    app.once('error', reject);
    app.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${app.address().port}`;
  return {
    app,
    base,
    client: (cookie) => makeClient(base, cookie),
    async close() {
      await new Promise((resolve) => app.close(resolve));
    },
  };
}

/** 极简 HTTP 客户端：自动维护 sid Cookie，返回 { status, headers, data, text } */
export function makeClient(base, initialCookie = '') {
  let cookie = initialCookie;
  async function request(method, pathname, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (cookie) headers.cookie = cookie;
    let body;
    if (opts.body !== undefined) {
      if (opts.rawBody !== undefined) {
        body = opts.rawBody;
      } else {
        headers['content-type'] = opts.contentType || 'application/json';
        body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      }
    }
    const res = await fetch(base + pathname, { method, headers, body, redirect: 'manual' });
    const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of setCookie) {
      const pair = c.split(';')[0];
      if (pair.startsWith('sid=')) cookie = pair;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    return { status: res.status, headers: res.headers, data, text, bytes };
  }
  return {
    request,
    get cookie() { return cookie; },
    set cookie(v) { cookie = v; },
    get: (p, o) => request('GET', p, o),
    post: (p, body, o) => request('POST', p, { body, ...(o || {}) }),
    patch: (p, body, o) => request('PATCH', p, { body, ...(o || {}) }),
    del: (p, o) => request('DELETE', p, o),
  };
}

/** 注册（或登录）一个用户并返回已带 Cookie 的客户端。 */
export async function signup(app, username, password = 'Passw0rd123', nickname) {
  const client = app.client();
  const res = await client.post('/api/auth/register', { username, password, nickname });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${res.text}`);
  client.user = res.data.user;
  client.defaultListId = res.data.defaultListId;
  return client;
}

export async function login(app, username, password) {
  const client = app.client();
  const res = await client.post('/api/auth/login', { username, password });
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${res.text}`);
  client.user = res.data.user;
  return client;
}
