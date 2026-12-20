// 通用工具：统一错误、输入校验、分类映射、距离计算、CSV 解析

export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message, details, code = 'VALIDATION_ERROR') =>
  new AppError(400, code, message, details);
export const unauthorized = (message = '请先登录后再操作') =>
  new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = '没有权限执行该操作') =>
  new AppError(403, 'FORBIDDEN', message);
export const notFound = (message = '资源不存在', code = 'NOT_FOUND') =>
  new AppError(404, code, message);
export const conflict = (message, code = 'CONFLICT') =>
  new AppError(409, code, message);
export const tooMany = (message = '操作太频繁，请稍后再试') =>
  new AppError(429, 'RATE_LIMITED', message);
export const upstreamError = (message, code = 'UPSTREAM_ERROR') =>
  new AppError(502, code, message);

export const CATEGORIES = [
  { key: 'chinese', label: '中餐' },
  { key: 'hotpot_bbq', label: '火锅烧烤' },
  { key: 'noodles', label: '面食粉面' },
  { key: 'fastfood', label: '快餐简餐' },
  { key: 'cafe', label: '咖啡甜品' },
  { key: 'other', label: '其他' },
];

export const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);
const CATEGORY_LABEL = Object.fromEntries(CATEGORIES.map((c) => [c.key, c.label]));

const CATEGORY_ALIASES = new Map();
for (const { key, label } of CATEGORIES) {
  CATEGORY_ALIASES.set(key.toLowerCase(), key);
  CATEGORY_ALIASES.set(label, key);
}
for (const [alias, key] of [
  ['中餐', 'chinese'], ['中式', 'chinese'], ['炒菜', 'chinese'], ['川菜', 'chinese'], ['湘菜', 'chinese'],
  ['火锅', 'hotpot_bbq'], ['烧烤', 'hotpot_bbq'], ['烤肉', 'hotpot_bbq'], ['串串', 'hotpot_bbq'], ['火锅/烧烤', 'hotpot_bbq'],
  ['面食', 'noodles'], ['粉面', 'noodles'], ['面条', 'noodles'], ['米线', 'noodles'], ['拉面', 'noodles'],
  ['快餐', 'fastfood'], ['简餐', 'fastfood'], ['汉堡', 'fastfood'], ['披萨', 'fastfood'], ['小吃', 'fastfood'],
  ['咖啡', 'cafe'], ['甜品', 'cafe'], ['奶茶', 'cafe'], ['面包', 'cafe'], ['烘焙', 'cafe'],
  ['其他', 'other'], ['其它', 'other'],
]) {
  CATEGORY_ALIASES.set(alias, key);
}

export function categoryLabel(key) {
  return CATEGORY_LABEL[key] || CATEGORY_LABEL.other;
}

/** 返回分类 key；空值默认 other；无法识别返回 null。 */
export function normalizeCategory(value) {
  if (value === undefined || value === null) return 'other';
  const raw = String(value).trim();
  if (!raw) return 'other';
  return CATEGORY_ALIASES.get(raw) || CATEGORY_ALIASES.get(raw.toLowerCase()) || null;
}

export const FOOD_AMENITIES = new Set([
  'restaurant', 'fast_food', 'cafe', 'food_court', 'bar', 'pub', 'ice_cream', 'biergarten',
]);

/** 将 OSM 餐饮 POI 映射到产品分类。 */
export function mapOsmCategory(amenity, tags = {}, name = '') {
  const text = `${name} ${tags.cuisine || ''} ${tags.food || ''}`.toLowerCase();
  if (/hotpot|火锅|串串|烧烤|烤肉|bbq|barbecue|skewer|steak|牛排/.test(text)) return 'hotpot_bbq';
  if (/noodle|ramen|udon|面|粉|米线|抄手|馄饨|饺子|wonton|dumpling/.test(text)) return 'noodles';
  if (amenity === 'cafe' || /coffee|cafe|咖啡|奶茶|甜品|dessert|bakery|面包|蛋糕|cake|茶饮|茶室/.test(text)) return 'cafe';
  if (amenity === 'fast_food' || /fast_food|burger|kfc|mcdonald|麦当劳|肯德基|汉堡|披萨|pizza|快餐|小吃|snack|sandwich/.test(text)) return 'fastfood';
  if (amenity === 'restaurant' || amenity === 'food_court') return 'chinese';
  return 'other';
}

/** 将高德 POI 的 type（如「餐饮服务;中餐厅;川菜;」）与店名映射到产品分类。 */
export function mapAmapCategory(type = '', name = '') {
  const text = `${type || ''} ${name || ''}`.toLowerCase();
  if (/火锅|烧烤|烤肉|串串|铁板烧|hotpot|bbq|barbecue/.test(text)) return 'hotpot_bbq';
  if (/面馆|面食|拉面|米线|米粉|粉面|饺子|馄饨|抄手|包子|noodle|ramen/.test(text)) return 'noodles';
  if (/咖啡|茶艺|奶茶|甜品|糕饼|面包|蛋糕|冷饮|饮品|coffee|cafe|dessert|bakery/.test(text)) return 'cafe';
  if (/快餐厅|肯德基|麦当劳|汉堡|披萨|比萨|快餐|小吃|简餐|kfc|mcdonald|burger|pizza|fast/.test(text)) return 'fastfood';
  if (/中餐厅|外国餐厅|正餐|川菜|粤菜|湘菜|东北菜|自助餐|restaurant/.test(text)) return 'chinese';
  return 'other';
}

/** 去除控制字符、合并空白并裁剪长度（不抛错，用于解析/清洗）。 */
export function cleanString(value, max = 200) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** 严格字段校验：返回清洗后的字符串，超长/过短抛 400。 */
export function boundedString(value, { field, min = 0, max = 120 }) {
  if (value === undefined || value === null) {
    if (min === 0) return '';
    throw badRequest(`${field}不能为空`);
  }
  if (typeof value !== 'string') throw badRequest(`${field}格式不正确`);
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length < min) throw badRequest(`${field}不能为空`);
  if (cleaned.length > max) throw badRequest(`${field}不能超过 ${max} 个字符`);
  return cleaned;
}

export function validateUsername(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!/^[a-zA-Z0-9_\u4e00-\u9fa5]{2,20}$/u.test(raw)) {
    throw badRequest('用户名需为 2–20 位中文、字母、数字或下划线');
  }
  return raw;
}

export function validatePassword(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 72) {
    throw badRequest('密码长度需为 8–72 位');
  }
  if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) {
    throw badRequest('密码需同时包含字母和数字');
  }
  return value;
}

export function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const p1 = toRad(lat1);
  const p2 = toRad(lat2);
  const dp = p2 - p1;
  const dl = toRad(lon2 - lon1);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** 解析一行 CSV（支持双引号转义，逗号或制表符分隔）。 */
export function parseDelimitedLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur === '') {
      quoted = true;
    } else if (ch === ',' || ch === '\t') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

export function csvEscape(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 时间戳（ISO），可被测试注入。 */
export function isoNow(now = Date.now()) {
  return new Date(now).toISOString();
}

export function clampInt(value, min, max, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.round(n);
  if (i < min || i > max) return fallback;
  return i;
}
