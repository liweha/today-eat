// 附近美食服务：Photon（OpenStreetMap 实时数据）+ Haversine 5km 过滤 + 两级缓存
import {
  AppError, FOOD_AMENITIES, CATEGORY_KEYS, badRequest, upstreamError,
  mapOsmCategory, categoryLabel, cleanString, haversineMeters,
} from './utils.mjs';

export const RADIUS_M = 5000;
const SOURCE = 'OpenStreetMap · Photon';
const DEFAULT_BASE = 'https://photon.komoot.io/api/';
const SEARCH_TERMS = ['restaurant', 'cafe', '美食'];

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

function buildNotice(items) {
  if (items.length === 0) return '5 公里内暂未检索到公开地图收录的餐饮地点，换一个地标或导入自定义清单试试';
  if (items.length < 6) return `该区域公开地图收录较少（已找到 ${items.length} 家），建议同时导入自己的美食清单`;
  return '';
}

export function createNearbyService(options = {}) {
  const db = options.db;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const baseUrl = options.baseUrl || process.env.PHOTON_BASE_URL || DEFAULT_BASE;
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
    return { items, notice: buildNotice(items) };
  }

  function shapeResponse(payload, { cached, stale, category }) {
    const all = payload.items || [];
    const items = category ? all.filter((item) => item.category === category) : all;
    return {
      center: payload.center,
      radiusM: RADIUS_M,
      source: SOURCE,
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

    const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
    const current = now();
    const cachedRow = readCache(key);

    if (!refresh && cachedRow && current - cachedRow.fetchedAt <= ttlMs) {
      return shapeResponse(
        { ...cachedRow.payload, center: { lat, lon } },
        { cached: true, stale: false, category },
      );
    }

    try {
      const live = await fetchLive(lat, lon);
      const payload = {
        center: { lat, lon },
        fetchedAt: new Date(current).toISOString(),
        items: live.items,
        notice: live.notice,
      };
      writeCache(key, payload, current);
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
