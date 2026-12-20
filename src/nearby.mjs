// 附近美食服务：Photon（OpenStreetMap 实时数据）+ Haversine 5km 过滤 + 两级缓存
import {
  AppError, FOOD_AMENITIES, CATEGORY_KEYS, badRequest,
  mapOsmCategory, mapAmapCategory, categoryLabel, cleanString, haversineMeters,
} from './utils.mjs';

export const RADIUS_M = 5000;
const PHOTON_SOURCE = 'OpenStreetMap · Photon';
const AMAP_SOURCE = '高德地图 · AMap';
const DEFAULT_BASE = 'https://photon.komoot.io/api/';
const DEFAULT_AMAP_BASE = 'https://restapi.amap.com/v3/place/around';
const SEARCH_TERMS = ['restaurant', 'cafe', '美食'];
const CACHE_VERSION = 'v2';

const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function buildBbox(lat, lon) {
  const marginM = RADIUS_M + 250;
  const dLat = marginM / 111_320;
  const cos = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
  const dLon = marginM / (111_320 * cos);
  const minLon = Math.max(-180, lon - dLon);
  const maxLon = Math.min(180, lon + dLon);
  const minLat = Math.max(-90, lat - dLat);
  const maxLat = Math.min(90, lat + dLat);
  return [minLon, minLat, maxLon, maxLat].map((n) => n.toFixed(5)).join(',');
}

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

function normalizeFeature(feature, centerLat, centerLon) {
  if (!feature || typeof feature !== 'object') return null;
  const coords = feature.geometry && feature.geometry.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const lon = Number(coords[0]);
  const lat = Number(coords[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;

  const props = feature.properties || {};
  const amenity = props.osm_value;
  if (!FOOD_AMENITIES.has(amenity)) return null;
  if (props.osm_key && props.osm_key !== 'amenity') return null;

  const name = cleanString(props.name, 80);
  if (!name) return null;

  // 严格按球面距离过滤，不信任 bbox 边角
  const distanceM = Math.round(haversineMeters(centerLat, centerLon, lat, lon));
  if (distanceM > RADIUS_M) return null;

  const city = cleanString(props.city || props.county || '', 30);
  const district = cleanString(props.district || props.locality || '', 30);
  const street = cleanString([props.housenumber, props.street].filter(Boolean).join(' '), 50);
  const addressParts = [];
  for (const part of [street, district, city]) {
    if (part && !addressParts.some((p) => p.includes(part) || part.includes(p))) addressParts.push(part);
  }
  const address = cleanString(addressParts.join(' · '), 90) || '地址未收录';

  const category = mapOsmCategory(amenity, props, name);
  const fallbackId = `${name}-${Math.round(lon * 2000)}-${Math.round(lat * 2000)}`;
  const id = cleanString(String(props.osm_id ?? fallbackId), 64).replace(/\s+/g, '_');

  return {
    id,
    name,
    category,
    categoryLabel: categoryLabel(category),
    distanceM,
    address,
    lat: round6(lat),
    lon: round6(lon),
  };
}

function amapField(value, max = 80) {
  return Array.isArray(value) ? '' : cleanString(typeof value === 'string' ? value : '', max);
}

/** 高德 POI 规范化为内部条目结构；距离一律用球面公式重算，不信任上游 distance。 */
function normalizeAmapPoi(poi, centerLat, centerLon) {
  if (!poi || typeof poi !== 'object') return null;
  const name = amapField(poi.name, 80);
  if (!name) return null;
  const [lonRaw, latRaw] = amapField(poi.location, 64).split(',');
  const lon = Number(lonRaw);
  const lat = Number(latRaw);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;

  const distanceM = Math.round(haversineMeters(centerLat, centerLon, lat, lon));
  if (distanceM > RADIUS_M) return null;

  const district = amapField(poi.adname, 30);
  const city = amapField(poi.cityname, 30);
  const street = amapField(poi.address, 60);
  const addressParts = [];
  for (const part of [street, district, city]) {
    if (part && !addressParts.some((p) => p.includes(part) || part.includes(p))) addressParts.push(part);
  }
  const address = cleanString(addressParts.join(' · '), 90) || '地址未收录';

  const category = mapAmapCategory(amapField(poi.type, 120), name);
  const rawId = amapField(poi.id, 48) || `${Math.round(lon * 2000)}-${Math.round(lat * 2000)}`;
  const id = `amap_${rawId}`.replace(/\s+/g, '_');

  return {
    id,
    name,
    category,
    categoryLabel: categoryLabel(category),
    distanceM,
    address,
    lat: round6(lat),
    lon: round6(lon),
  };
}

function buildNotice(items, source = '') {
  if (items.length === 0) {
    return `${source ? `${source} ` : '公开地图数据源'}在当前位置 5 公里内暂未收录餐饮（不代表附近没有餐馆）。可点「重新搜索」再试、换个地标，或在「我的清单」导入自己的美食清单。`;
  }
  if (items.length < 6) return `该区域公开地图收录较少（${source ? `${source} ` : ''}已找到 ${items.length} 家），建议同时导入自己的美食清单`;
  return '';
}

export function createNearbyService(options = {}) {
  const db = options.db;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const baseUrl = options.baseUrl || process.env.PHOTON_BASE_URL || DEFAULT_BASE;
  const amapKey = String(options.amapKey ?? process.env.AMAP_KEY ?? '').trim();
  const amapBaseUrl = options.amapBaseUrl || process.env.AMAP_BASE_URL || DEFAULT_AMAP_BASE;
  const amapPages = Math.max(1, Math.min(3, Number(options.amapPages) || 2));
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || defaultSleep;
  const ttlMs = options.ttlMs ?? 10 * 60 * 1000;
  const staleMs = options.staleMs ?? 24 * 60 * 60 * 1000;
  const timeoutMs = options.timeoutMs ?? 7000;
  const log = options.log || (() => {});
  const geoCache = new Map();

  function readCache(key) {
    try {
      const row = db.prepare('SELECT payload, fetched_at FROM nearby_cache WHERE cache_key = ?').get(key);
      if (!row) return null;
      return { payload: JSON.parse(row.payload), fetchedAt: Number(row.fetched_at) };
    } catch {
      return null;
    }
  }

  function writeCache(key, payload, fetchedAt) {
    try {
      db.prepare(
        `INSERT INTO nearby_cache (cache_key, payload, fetched_at) VALUES (?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at`,
      ).run(key, JSON.stringify(payload), fetchedAt);
    } catch (err) {
      log('warn', 'nearby_cache_write_failed', { message: err.message });
    }
  }

  async function queryPhoton(params) {
    const qs = new URLSearchParams(params).toString();
    const url = `${baseUrl}?${qs}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'TodayEat/1.0 (student project; https://github.com/liweha/today-eat)',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res || !res.ok) {
      const status = res ? res.status : 'no-response';
      throw new Error(`Photon HTTP ${status}`);
    }
    const data = await res.json();
    if (!data || !Array.isArray(data.features)) throw new Error('Photon 返回格式异常');
    return data.features;
  }

  async function queryAmapPage(lat, lon, page) {
    const qs = new URLSearchParams({
      key: amapKey,
      location: `${round6(lon)},${round6(lat)}`,
      types: '050000',
      radius: String(RADIUS_M),
      offset: '25',
      page: String(page),
      extensions: 'base',
      sortrule: 'distance',
    }).toString();
    const url = `${amapBaseUrl}?${qs}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'TodayEat/1.0 (student project; https://github.com/liweha/today-eat)',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res || !res.ok) {
      const status = res ? res.status : 'no-response';
      throw new Error(`AMap HTTP ${status}`);
    }
    const data = await res.json();
    if (!data || String(data.status) !== '1' || !Array.isArray(data.pois)) {
      const info = data && data.info ? String(data.info) : 'UNKNOWN';
      const code = data && data.infocode ? String(data.infocode) : 'no-code';
      throw new Error(`AMap ${info}/${code}`);
    }
    return data.pois;
  }

  async function fetchAmapLive(lat, lon) {
    const pages = Array.from({ length: amapPages }, (_, i) => i + 1);
    const settled = await Promise.allSettled(pages.map((page) => queryAmapPage(lat, lon, page)));
    const found = new Map();
    let okCount = 0;
    let lastError = null;
    for (const result of settled) {
      if (result.status === 'fulfilled') {
        okCount += 1;
        for (const poi of result.value) {
          const item = normalizeAmapPoi(poi, lat, lon);
          if (item && !found.has(item.id)) found.set(item.id, item);
        }
      } else {
        lastError = result.reason;
      }
    }
    if (okCount === 0) throw lastError || new Error('AMap 请求失败');
    const items = [...found.values()].sort((a, b) => a.distanceM - b.distanceM || a.name.localeCompare(b.name, 'zh-Hans-CN'));
    return { items, notice: buildNotice(items, AMAP_SOURCE), source: AMAP_SOURCE };
  }

  async function fetchLive(lat, lon) {
    const bbox = buildBbox(lat, lon);
    const found = new Map();
    let okCount = 0;
    let lastError = null;

    for (let i = 0; i < SEARCH_TERMS.length; i += 1) {
      // 前两个关键词（restaurant、cafe）固定查询；已有 8 家以上时不再查兜底关键词
      if (i >= 2 && found.size >= 8) break;
      if (i > 0) await sleep(450);
      try {
        const features = await queryPhoton({
          q: SEARCH_TERMS[i], lat: String(round6(lat)), lon: String(round6(lon)), limit: '50', bbox,
        });
        okCount += 1;
        for (const feature of features) {
          const item = normalizeFeature(feature, lat, lon);
          if (!item) continue;
          if (!found.has(item.id)) found.set(item.id, item);
        }
      } catch (err) {
        lastError = err;
        log('warn', 'photon_query_failed', { term: SEARCH_TERMS[i], message: err.message });
      }
    }

    if (okCount === 0) throw lastError || new Error('Photon 全部请求失败');

    const items = [...found.values()].sort((a, b) => a.distanceM - b.distanceM || a.name.localeCompare(b.name, 'zh-Hans-CN'));
    return { items, notice: buildNotice(items, PHOTON_SOURCE), source: PHOTON_SOURCE };
  }

  /**
   * 数据源优先级：
   * 1) 配置了 AMAP_KEY：先查高德（中国大陆餐饮 POI 覆盖好）；高德有结果就直接用。
   * 2) 高德无结果 / 未配置 / 请求失败：用 Photon 兜底（海外与 OSM 覆盖好的区域）。
   * 3) 高德返回 0 且 Photon 也返回 0：如实返回空结果，并明确告知是「数据源未收录」。
   */
  async function fetchAnyLive(lat, lon) {
    let amapResult = null;
    let amapError = null;
    if (amapKey) {
      try {
        amapResult = await fetchAmapLive(lat, lon);
        if (amapResult.items.length > 0) return amapResult;
      } catch (err) {
        amapError = err;
        log('warn', 'amap_query_failed', { message: err.message });
      }
    }
    try {
      const photon = await fetchLive(lat, lon);
      if (photon.items.length > 0 || !amapResult) return photon;
    } catch (err) {
      if (amapResult) return amapResult;
      if (amapError) log('warn', 'amap_and_photon_failed', { amap: amapError.message, photon: err.message });
      throw err;
    }
    return amapResult;
  }

  function shapeResponse(payload, { cached, stale, category }) {
    const all = payload.items || [];
    const items = category ? all.filter((item) => item.category === category) : all;
    return {
      center: payload.center,
      radiusM: RADIUS_M,
      source: payload.source || PHOTON_SOURCE,
      fetchedAt: payload.fetchedAt,
      cached: Boolean(cached),
      stale: Boolean(stale),
      count: items.length,
      totalCount: all.length,
      notice: stale
        ? `实时数据源暂时不可用，正在展示 ${payload.fetchedAt.slice(11, 16)} 的最近缓存结果`
        : payload.notice || '',
      items,
    };
  }

  async function getNearby({ lat, lon, category = '', refresh = false }) {
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw badRequest('纬度必须在 -90 到 90 之间');
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw badRequest('经度必须在 -180 到 180 之间');
    if (category && !CATEGORY_KEYS.includes(category)) throw badRequest('不支持的美食分类');

    const key = `${CACHE_VERSION}:${lat.toFixed(4)},${lon.toFixed(4)}`;
    const current = now();
    const cachedRow = readCache(key);

    if (!refresh && cachedRow && current - cachedRow.fetchedAt <= ttlMs) {
      return shapeResponse(
        { ...cachedRow.payload, center: { lat, lon } },
        { cached: true, stale: false, category },
      );
    }

    try {
      const live = await fetchAnyLive(lat, lon);
      const payload = {
        center: { lat, lon },
        fetchedAt: new Date(current).toISOString(),
        items: live.items,
        notice: live.notice,
        source: live.source,
      };
      // 空结果不写缓存：避免上游短暂抽风或数据源切换后，用户 10 分钟内反复看到同一个 0
      if (live.items.length > 0) writeCache(key, payload, current);
      return shapeResponse(payload, { cached: false, stale: false, category });
    } catch (err) {
      if (cachedRow && current - cachedRow.fetchedAt <= staleMs) {
        log('warn', 'nearby_stale_fallback', { message: err.message });
        return shapeResponse(
          { ...cachedRow.payload, center: { lat, lon } },
          { cached: true, stale: true, category },
        );
      }
      throw new AppError(
        502,
        'NEARBY_UPSTREAM',
        '附近美食服务暂时不可用，请稍后重试，或先使用自定义清单',
        { cause: err.message },
      );
    }
  }

  async function geocode(query) {
    const q = cleanString(query, 40);
    if (q.length < 2) throw badRequest('请输入至少 2 个字的地标名称，如「成都春熙路」');
    const cacheKey = q.toLowerCase();
    const hit = geoCache.get(cacheKey);
    if (hit && now() - hit.at < 24 * 60 * 60 * 1000) return hit.place;

    let features;
    try {
      features = await queryPhoton({ q, limit: '1' });
    } catch (err) {
      throw new AppError(502, 'GEO_UPSTREAM', '地标搜索服务暂时不可用，请稍后重试', { cause: err.message });
    }
    const feature = features[0];
    const coords = feature && feature.geometry && feature.geometry.coordinates;
    if (!feature || !Array.isArray(coords)) {
      throw new AppError(404, 'PLACE_NOT_FOUND', '没有找到这个地标，换个更具体的名称试试');
    }
    const lat = Number(coords[1]);
    const lon = Number(coords[0]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      throw new AppError(404, 'PLACE_NOT_FOUND', '没有找到这个地标，换个更具体的名称试试');
    }
    const props = feature.properties || {};
    const name = cleanString(props.name || q, 40);
    const city = cleanString(props.city || props.state || '', 20);
    const label = city && city !== name ? `${name} · ${city}` : name;
    const place = { label, lat: round6(lat), lon: round6(lon) };
    geoCache.set(cacheKey, { place, at: now() });
    return place;
  }

  return { getNearby, geocode, clearGeoCache: () => geoCache.clear() };
}
