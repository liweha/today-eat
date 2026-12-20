// 今天吃什么 · HTTP 应用（零运行时依赖：node:http + node:sqlite）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { openDb, seedDemo } from './db.mjs';
import { createNearbyService } from './nearby.mjs';
import {
  AppError, badRequest, unauthorized, notFound, conflict, tooMany,
  CATEGORY_KEYS, CATEGORIES, categoryLabel, normalizeCategory,
  cleanString, boundedString, validateUsername, validatePassword,
  parseCookies, parseDelimitedLine, csvEscape, clampInt,
} from './utils.mjs';
import {
  hashPassword, verifyPassword, createSession, getSessionUser, deleteSession,
  sessionCookie, clearSessionCookie, createRateLimiter,
} from './security.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_JSON_BYTES = 64 * 1024;
const MAX_IMPORT_CHARS = 20_000;
const MAX_IMPORT_LINES = 200;
const MAX_LIST_ITEMS = 300;
const MAX_LISTS = 12;
const MAX_EXCLUDE_IDS = 50;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
].join('; ');

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function publicUser(row) {
  return { id: Number(row.id), username: row.username, nickname: row.nickname, createdAt: row.created_at };
}

function serializeItem(row) {
  return {
    id: Number(row.id),
    listId: Number(row.list_id),
    name: row.name,
    category: row.category,
    categoryLabel: categoryLabel(row.category),
    distanceM: row.distance_m === null || row.distance_m === undefined ? null : Number(row.distance_m),
    note: row.note || '',
    source: row.source,
    externalId: row.external_id || null,
    isFavorite: Boolean(row.is_favorite),
    isBlocked: Boolean(row.is_blocked),
    createdAt: row.created_at,
  };
}

function serializeList(row) {
  return {
    id: Number(row.id),
    name: row.name,
    isDefault: Boolean(row.is_default),
    itemCount: Number(row.item_count ?? 0),
    blockedCount: Number(row.blocked_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseLatLon(latRaw, lonRaw) {
  const toNum = (v) => {
    if (typeof v === 'number') return v;
    if (typeof v === 'string' && v.trim() !== '') return Number(v);
    return NaN;
  };
  const lat = toNum(latRaw);
  const lon = toNum(lonRaw);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw badRequest('请提供有效的纬度（-90 到 90）');
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw badRequest('请提供有效的经度（-180 到 180）');
  return { lat, lon };
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(new AppError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => fail(err));
    req.on('aborted', () => fail(badRequest('请求被中断')));
  });
}

async function readJson(req, maxBytes = MAX_JSON_BYTES) {
  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (ct !== 'application/json') throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求需为 application/json');
  const buf = await readBody(req, maxBytes);
  if (buf.length === 0) return {};
  let data;
  try {
    data = JSON.parse(buf.toString('utf8'));
  } catch {
    throw badRequest('请求体不是合法的 JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw badRequest('请求体需为 JSON 对象');
  return data;
}

export function createApp(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(rootDir, 'data');
  const dbPath = options.dbPath || path.join(dataDir, 'app.db');
  const db = openDb(dbPath);
  if (options.seed !== false) seedDemo(db);

  const version = options.version || process.env.APP_VERSION || 'dev';
  const nearby = options.nearby || createNearbyService({
    db,
    fetchImpl: options.fetchImpl,
    baseUrl: options.photonBaseUrl,
    amapKey: options.amapKey,
    amapBaseUrl: options.amapBaseUrl,
    amapPages: options.amapPages,
    now: options.now,
    sleep: options.sleep,
    timeoutMs: options.timeoutMs,
    ttlMs: options.ttlMs,
    staleMs: options.staleMs,
    log: options.nearbyLog,
  });

  const publicDir = options.publicDir || (
    fs.existsSync(path.join(rootDir, 'dist', 'index.html'))
      ? path.join(rootDir, 'dist')
      : path.join(rootDir, 'public')
  );

  const logger = options.logger === undefined
    ? (line) => process.stdout.write(`${line}\n`)
    : options.logger;
  const rateLimits = options.rateLimit === false ? null : {
    auth: createRateLimiter({ windowMs: 60_000, max: options.authRateMax ?? 60 }),
    nearby: createRateLimiter({ windowMs: 60_000, max: options.nearbyRateMax ?? 120 }),
  };

  let dbClosed = false;
  function closeDb() {
    if (dbClosed) return;
    dbClosed = true;
    try { db.close(); } catch { /* ignore */ }
  }

  function log(level, event, extra = {}) {
    if (!logger) return;
    logger(JSON.stringify({ ts: new Date().toISOString(), level, event, ...extra }));
  }

  function setSecurityHeaders(res, secure) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', CSP);
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  function sendJson(res, status, data, headers = {}) {
    const body = Buffer.from(JSON.stringify(data));
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', body.length);
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.end(body);
  }

  function sendNoContent(res, headers = {}) {
    res.statusCode = 204;
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.end();
  }

  function errorPageHtml(status) {
    const file = path.join(publicDir, status === 500 ? '500.html' : '404.html');
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${status}</title></head><body><h1>${status}</h1><p>页面暂时无法访问。</p></body></html>`;
    }
  }

  function sendHtmlError(res, status) {
    if (res.headersSent) {
      res.end();
      return;
    }
    const body = Buffer.from(errorPageHtml(status));
    res.statusCode = status;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', body.length);
    res.end(body);
  }

  function getIp(req) {
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real) return real;
    return req.socket.remoteAddress || 'unknown';
  }

  function getOwnedList(listId, userId) {
    const row = db.prepare('SELECT * FROM lists WHERE id = ? AND user_id = ?').get(listId, userId);
    if (!row) throw notFound('清单不存在或无权访问', 'LIST_NOT_FOUND');
    return row;
  }

  function getOwnedItem(itemId, userId) {
    const row = db.prepare('SELECT * FROM items WHERE id = ? AND user_id = ?').get(itemId, userId);
    if (!row) throw notFound('条目不存在或无权访问', 'ITEM_NOT_FOUND');
    return row;
  }

  function listWithCounts(listId, userId) {
    const row = db.prepare(
      `SELECT l.*,
        (SELECT COUNT(*) FROM items i WHERE i.list_id = l.id) AS item_count,
        (SELECT COUNT(*) FROM items i WHERE i.list_id = l.id AND i.is_blocked = 1) AS blocked_count
       FROM lists l WHERE l.id = ? AND l.user_id = ?`,
    ).get(listId, userId);
    return row ? serializeList(row) : null;
  }

  // ------------------------------ 路由处理 ------------------------------

  function handleHealth(ctx) {
    let dbOk = false;
    try {
      db.prepare('SELECT 1 AS ok').get();
      dbOk = true;
    } catch { /* db unavailable */ }
    sendJson(ctx.res, dbOk ? 200 : 503, {
      status: dbOk ? 'ok' : 'error',
      service: 'today-eat',
      version,
      time: new Date().toISOString(),
      uptimeSec: Math.round(process.uptime()),
      db: dbOk ? 'ok' : 'unavailable',
      node: process.version,
    });
  }

  async function handleRegister(ctx) {
    const body = await readJson(ctx.req);
    const username = validateUsername(body.username);
    const password = validatePassword(body.password);
    const nickname = body.nickname === undefined || body.nickname === null || body.nickname === ''
      ? username
      : boundedString(body.nickname, { field: '昵称', min: 1, max: 20 });

    if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
      throw conflict('这个用户名已被注册，换一个试试', 'USERNAME_TAKEN');
    }

    const nowIso = new Date().toISOString();
    const created = transaction(db, () => {
      const userInfo = db.prepare(
        'INSERT INTO users (username, nickname, password_hash, created_at) VALUES (?, ?, ?, ?)',
      ).run(username, nickname, hashPassword(password), nowIso);
      const userId = Number(userInfo.lastInsertRowid);
      const listInfo = db.prepare(
        'INSERT INTO lists (user_id, name, is_default, created_at, updated_at) VALUES (?, ?, 1, ?, ?)',
      ).run(userId, '我的常吃清单', nowIso, nowIso);
      const session = createSession(db, userId);
      return { userId, listId: Number(listInfo.lastInsertRowid), session };
    });

    ctx.res.setHeader('Set-Cookie', sessionCookie(created.session.token, { secure: ctx.secure }));
    sendJson(ctx.res, 201, {
      user: { id: created.userId, username, nickname, createdAt: nowIso },
      defaultListId: created.listId,
    });
  }

  async function handleLogin(ctx) {
    const body = await readJson(ctx.req);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || !password) throw badRequest('请输入用户名和密码');

    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    if (!row || !verifyPassword(password, row.password_hash)) {
      throw new AppError(401, 'INVALID_CREDENTIALS', '用户名或密码不正确');
    }
    const session = createSession(db, Number(row.id));
    ctx.res.setHeader('Set-Cookie', sessionCookie(session.token, { secure: ctx.secure }));
    sendJson(ctx.res, 200, { user: publicUser(row) });
  }

  function handleLogout(ctx) {
    const token = ctx.cookies.sid;
    if (token) deleteSession(db, token);
    sendNoContent(ctx.res, { 'Set-Cookie': clearSessionCookie({ secure: ctx.secure }) });
  }

  function handleMe(ctx) {
    sendJson(ctx.res, 200, { user: ctx.user });
  }

  function handleGetLists(ctx) {
    const rows = db.prepare(
      `SELECT l.*,
        (SELECT COUNT(*) FROM items i WHERE i.list_id = l.id) AS item_count,
        (SELECT COUNT(*) FROM items i WHERE i.list_id = l.id AND i.is_blocked = 1) AS blocked_count
       FROM lists l WHERE l.user_id = ? ORDER BY l.is_default DESC, l.id ASC`,
    ).all(ctx.user.id);
    sendJson(ctx.res, 200, { lists: rows.map(serializeList) });
  }

  async function handleCreateList(ctx) {
    const body = await readJson(ctx.req);
    const name = boundedString(body.name, { field: '清单名称', min: 1, max: 24 });
    const count = Number(db.prepare('SELECT COUNT(*) AS c FROM lists WHERE user_id = ?').get(ctx.user.id).c);
    if (count >= MAX_LISTS) throw conflict(`最多创建 ${MAX_LISTS} 个清单`, 'LIST_LIMIT');
    const dup = db.prepare('SELECT id FROM lists WHERE user_id = ? AND lower(name) = lower(?)').get(ctx.user.id, name);
    if (dup) throw conflict('已有同名清单，换个名字吧', 'LIST_NAME_TAKEN');
    const nowIso = new Date().toISOString();
    const info = db.prepare(
      'INSERT INTO lists (user_id, name, is_default, created_at, updated_at) VALUES (?, ?, 0, ?, ?)',
    ).run(ctx.user.id, name, nowIso, nowIso);
    sendJson(ctx.res, 201, { list: listWithCounts(Number(info.lastInsertRowid), ctx.user.id) });
  }

  function handleDeleteList(ctx) {
    const list = getOwnedList(ctx.params.id, ctx.user.id);
    if (Number(list.is_default) === 1) throw new AppError(400, 'DEFAULT_LIST', '默认清单不能删除');
    db.prepare('DELETE FROM lists WHERE id = ? AND user_id = ?').run(list.id, ctx.user.id);
    sendNoContent(ctx.res);
  }

  function handleGetItems(ctx) {
    const list = getOwnedList(ctx.params.id, ctx.user.id);
    const q = cleanString(ctx.url.searchParams.get('q') || '', 40);
    const filter = ctx.url.searchParams.get('filter') || 'all';
    if (!['all', 'favorite', 'blocked'].includes(filter)) throw badRequest('filter 仅支持 all / favorite / blocked');
    const where = ['list_id = ?', 'user_id = ?'];
    const params = [list.id, ctx.user.id];
    if (filter === 'favorite') where.push('is_favorite = 1');
    if (filter === 'blocked') where.push('is_blocked = 1');
    if (q) {
      where.push('instr(lower(name), lower(?)) > 0');
      params.push(q);
    }
    const rows = db.prepare(
      `SELECT * FROM items WHERE ${where.join(' AND ')} ORDER BY is_blocked ASC, is_favorite DESC, id DESC`,
    ).all(...params);
    sendJson(ctx.res, 200, { list: listWithCounts(list.id, ctx.user.id), items: rows.map(serializeItem) });
  }

  async function handleCreateItem(ctx) {
    const list = getOwnedList(ctx.params.id, ctx.user.id);
    const body = await readJson(ctx.req);
    const name = boundedString(body.name, { field: '美食名称', min: 1, max: 60 });
    const category = normalizeCategory(body.category);
    if (!category) throw badRequest('分类无法识别，请从页面提供的分类中选择');
    let distanceM = null;
    if (body.distanceM !== undefined && body.distanceM !== null && body.distanceM !== '') {
      const n = Number(body.distanceM);
      if (!Number.isInteger(n) || n < 0 || n > 100000) throw badRequest('距离需为 0–100000 的整数（单位：米）');
      distanceM = n;
    }
    const note = boundedString(body.note, { field: '备注', min: 0, max: 120 });
    const externalId = body.externalId === undefined || body.externalId === null
      ? null
      : cleanString(String(body.externalId), 64) || null;

    if (externalId) {
      const existing = db.prepare(
        'SELECT * FROM items WHERE list_id = ? AND user_id = ? AND external_id = ? LIMIT 1',
      ).get(list.id, ctx.user.id, externalId);
      if (existing) {
        sendJson(ctx.res, 200, { item: serializeItem(existing), duplicate: true });
        return;
      }
    }
    const sameName = db.prepare(
      'SELECT * FROM items WHERE list_id = ? AND user_id = ? AND lower(name) = lower(?) LIMIT 1',
    ).get(list.id, ctx.user.id, name);
    if (sameName) {
      sendJson(ctx.res, 200, { item: serializeItem(sameName), duplicate: true });
      return;
    }

    const count = Number(db.prepare('SELECT COUNT(*) AS c FROM items WHERE list_id = ?').get(list.id).c);
    if (count >= MAX_LIST_ITEMS) throw conflict(`单个清单最多 ${MAX_LIST_ITEMS} 项`, 'LIST_FULL');

    const nowIso = new Date().toISOString();
    const source = externalId ? 'nearby' : 'custom';
    const info = db.prepare(
      `INSERT INTO items (list_id, user_id, name, category, distance_m, note, source, external_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(list.id, ctx.user.id, name, category, distanceM, note, source, externalId, nowIso);
    db.prepare('UPDATE lists SET updated_at = ? WHERE id = ?').run(nowIso, list.id);
    const row = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(info.lastInsertRowid));
    sendJson(ctx.res, 201, { item: serializeItem(row) });
  }

  async function handleImport(ctx) {
    const list = getOwnedList(ctx.params.id, ctx.user.id);
    const body = await readJson(ctx.req, 128 * 1024);
    if (typeof body.text !== 'string') throw badRequest('请提供要导入的文本内容');
    const text = body.text.replace(/^\uFEFF/, '');
    if (!text.trim()) throw badRequest('导入内容不能为空');
    if (text.length > MAX_IMPORT_CHARS) throw badRequest(`一次最多导入 ${MAX_IMPORT_CHARS} 个字符`);

    const rawLines = text.split(/\r?\n/);
    const lines = rawLines
      .map((content, index) => ({ content: content.trim(), line: index + 1 }))
      .filter((x) => x.content && !x.content.startsWith('#'));
    if (lines.length === 0) throw badRequest('没有可导入的有效行');
    if (lines.length > MAX_IMPORT_LINES) throw badRequest(`一次最多导入 ${MAX_IMPORT_LINES} 行`);

    const existing = db.prepare('SELECT name FROM items WHERE list_id = ? AND user_id = ?').all(list.id, ctx.user.id);
    const existingCount = existing.length;
    const seen = new Set(existing.map((r) => r.name.toLowerCase()));
    const errors = [];
    const toInsert = [];
    let skipped = 0;

    let start = 0;
    const firstCells = parseDelimitedLine(lines[0].content);
    if (/^(名称|店名|name)$/i.test(firstCells[0])) start = 1;

    for (let i = start; i < lines.length; i += 1) {
      const { content, line } = lines[i];
      const cols = parseDelimitedLine(content);
      const name = cleanString(cols[0] || '', 200);
      if (!name) {
        errors.push({ line, reason: '缺少美食名称' });
        continue;
      }
      if (name.length > 60) {
        errors.push({ line, reason: '名称超过 60 个字符' });
        continue;
      }
      const category = normalizeCategory(cols[1] || '');
      if (!category) {
        errors.push({ line, reason: '分类无法识别（支持：中餐/火锅烧烤/面食粉面/快餐简餐/咖啡甜品/其他）' });
        continue;
      }
      let distanceM = null;
      const distRaw = (cols[2] || '').trim();
      if (distRaw) {
        const m = distRaw.match(/^(\d+)\s*(m|米)?$/i);
        if (!m) {
          errors.push({ line, reason: '距离需为 0–100000 的整数（米）' });
          continue;
        }
        const n = Number(m[1]);
        if (n > 100000) {
          errors.push({ line, reason: '距离超出 100000 米' });
          continue;
        }
        distanceM = n;
      }
      const noteRaw = cleanString(cols[3] || '', 500);
      if (noteRaw.length > 120) {
        errors.push({ line, reason: '备注超过 120 个字符' });
        continue;
      }
      const key = name.toLowerCase();
      if (seen.has(key)) {
        skipped += 1;
        continue;
      }
      if (existingCount + toInsert.length >= MAX_LIST_ITEMS) {
        errors.push({ line, reason: `清单已达 ${MAX_LIST_ITEMS} 项上限，该行未导入` });
        continue;
      }
      seen.add(key);
      toInsert.push({ name, category, distanceM, note: noteRaw });
    }

    const nowIso = new Date().toISOString();
    if (toInsert.length > 0) {
      transaction(db, () => {
        const stmt = db.prepare(
          `INSERT INTO items (list_id, user_id, name, category, distance_m, note, source, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'custom', ?)`,
        );
        for (const item of toInsert) {
          stmt.run(list.id, ctx.user.id, item.name, item.category, item.distanceM, item.note, nowIso);
        }
        db.prepare('UPDATE lists SET updated_at = ? WHERE id = ?').run(nowIso, list.id);
      });
    }

    sendJson(ctx.res, 200, {
      imported: toInsert.length,
      skipped,
      totalItems: existingCount + toInsert.length,
      errors: errors.slice(0, 20),
      errorCount: errors.length,
    });
  }

  function handleExportCsv(ctx) {
    const list = getOwnedList(ctx.params.id, ctx.user.id);
    const rows = db.prepare('SELECT * FROM items WHERE list_id = ? AND user_id = ? ORDER BY id ASC').all(list.id, ctx.user.id);
    const lines = ['名称,分类,距离(米),备注'];
    for (const row of rows) {
      lines.push([
        csvEscape(row.name), csvEscape(categoryLabel(row.category)),
        row.distance_m === null ? '' : String(row.distance_m), csvEscape(row.note || ''),
      ].join(','));
    }
    const body = Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`);
    ctx.res.statusCode = 200;
    ctx.res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    ctx.res.setHeader('Content-Disposition', `attachment; filename="list-${list.id}.csv"; filename*=UTF-8''${encodeURIComponent(`${list.name}.csv`)}`);
    ctx.res.setHeader('Cache-Control', 'no-store');
    ctx.res.setHeader('Content-Length', body.length);
    ctx.res.end(body);
  }

  async function handlePatchItem(ctx) {
    const item = getOwnedItem(ctx.params.id, ctx.user.id);
    const body = await readJson(ctx.req);
    const sets = [];
    const values = [];
    if (body.isFavorite !== undefined) {
      if (typeof body.isFavorite !== 'boolean') throw badRequest('isFavorite 需为布尔值');
      sets.push('is_favorite = ?');
      values.push(body.isFavorite ? 1 : 0);
    }
    if (body.isBlocked !== undefined) {
      if (typeof body.isBlocked !== 'boolean') throw badRequest('isBlocked 需为布尔值');
      sets.push('is_blocked = ?');
      values.push(body.isBlocked ? 1 : 0);
    }
    if (body.note !== undefined) {
      sets.push('note = ?');
      values.push(boundedString(body.note, { field: '备注', min: 0, max: 120 }));
    }
    if (body.category !== undefined) {
      const category = normalizeCategory(body.category);
      if (!category) throw badRequest('分类无法识别');
      sets.push('category = ?');
      values.push(category);
    }
    if (sets.length === 0) throw badRequest('没有可更新的字段');
    values.push(item.id, ctx.user.id);
    db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).run(...values);
    db.prepare('UPDATE lists SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), item.list_id);
    const updated = db.prepare('SELECT * FROM items WHERE id = ?').get(item.id);
    sendJson(ctx.res, 200, { item: serializeItem(updated) });
  }

  function handleDeleteItem(ctx) {
    const item = getOwnedItem(ctx.params.id, ctx.user.id);
    db.prepare('DELETE FROM items WHERE id = ? AND user_id = ?').run(item.id, ctx.user.id);
    db.prepare('UPDATE lists SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), item.list_id);
    sendNoContent(ctx.res);
  }

  async function handleNearby(ctx) {
    const sp = ctx.url.searchParams;
    const { lat, lon } = parseLatLon(sp.get('lat'), sp.get('lon'));
    let category = '';
    if (sp.get('category')) {
      category = normalizeCategory(sp.get('category'));
      if (!category) throw badRequest('不支持的美食分类');
    }
    const refresh = sp.get('refresh') === '1' || sp.get('refresh') === 'true';
    const result = await nearby.getNearby({ lat, lon, category, refresh });
    sendJson(ctx.res, 200, result);
  }

  async function handleGeoSearch(ctx) {
    const place = await nearby.geocode(ctx.url.searchParams.get('q') || '');
    sendJson(ctx.res, 200, { place });
  }

  async function handlePick(ctx) {
    const body = await readJson(ctx.req);
    const mode = body.mode;
    if (mode !== 'nearby' && mode !== 'list') throw badRequest('mode 仅支持 nearby 或 list');
    let category = '';
    if (body.category !== undefined && body.category !== null && body.category !== '') {
      category = normalizeCategory(body.category);
      if (!category) throw badRequest('不支持的美食分类');
    }
    const excludeIds = new Set();
    if (body.excludeIds !== undefined) {
      if (!Array.isArray(body.excludeIds)) throw badRequest('excludeIds 需为数组');
      for (const raw of body.excludeIds.slice(0, MAX_EXCLUDE_IDS)) {
        const val = cleanString(String(raw), 80);
        if (val) excludeIds.add(val);
      }
    }

    let candidates = [];
    let meta = { source: '', cached: false, stale: false, notice: '' };

    if (mode === 'list') {
      let list;
      if (body.listId !== undefined && body.listId !== null && body.listId !== '') {
        const listId = Number(body.listId);
        if (!Number.isInteger(listId) || listId <= 0) throw badRequest('listId 不合法');
        list = getOwnedList(listId, ctx.user.id);
      } else {
        list = db.prepare('SELECT * FROM lists WHERE user_id = ? ORDER BY is_default DESC, id ASC LIMIT 1').get(ctx.user.id);
      }
      if (!list) throw conflict('还没有可用的美食清单，请先添加几条', 'NO_CANDIDATES');
      const rows = db.prepare('SELECT * FROM items WHERE list_id = ? AND user_id = ? AND is_blocked = 0').all(list.id, ctx.user.id);
      candidates = rows
        .filter((row) => !category || row.category === category)
        .filter((row) => !excludeIds.has(String(row.id)) && !(row.external_id && excludeIds.has(row.external_id)))
        .map((row) => ({
          itemId: Number(row.id),
          externalId: row.external_id || null,
          name: row.name,
          category: row.category,
          categoryLabel: categoryLabel(row.category),
          distanceM: row.distance_m === null ? null : Number(row.distance_m),
          address: row.note ? `${row.note} · 来自「${list.name}」` : `来自「${list.name}」`,
          source: 'list',
        }));
      meta.source = '我的清单';
    } else {
      const { lat, lon } = parseLatLon(body.lat, body.lon);
      const result = await nearby.getNearby({ lat, lon, category, refresh: false });
      const blockedRows = db.prepare(
        'SELECT name, external_id FROM items WHERE user_id = ? AND is_blocked = 1',
      ).all(ctx.user.id);
      const blockedIds = new Set(blockedRows.map((r) => r.external_id).filter(Boolean));
      const blockedNames = new Set(blockedRows.map((r) => r.name.toLowerCase()));
      candidates = result.items
        .filter((item) => !excludeIds.has(item.id))
        .filter((item) => !blockedIds.has(item.id))
        .filter((item) => !blockedNames.has(item.name.toLowerCase()))
        .map((item) => ({
          externalId: item.id,
          name: item.name,
          category: item.category,
          categoryLabel: item.categoryLabel,
          distanceM: item.distanceM,
          address: item.address,
          lat: item.lat,
          lon: item.lon,
          source: 'nearby',
        }));
      meta = { source: result.source, cached: result.cached, stale: result.stale, notice: result.stale ? result.notice : '' };
    }

    if (candidates.length === 0) {
      const message = mode === 'nearby'
        ? `${meta.source || '公开地图数据源'} 在 5 公里内没有可抽取的候选：可能该区域未被公开地图收录（不代表附近没有餐馆）。可换地标 / 分类、恢复已排除的店，或在「我的清单」导入自己的美食`
        : '当前清单里没有可抽取的候选：换个分类、恢复被屏蔽的项，或添加几条美食';
      throw conflict(message, 'NO_CANDIDATES');
    }

    const chosen = candidates[crypto.randomInt(candidates.length)];
    const nowIso = new Date().toISOString();
    const historyInfo = db.prepare(
      `INSERT INTO history (user_id, item_id, item_name, category, distance_m, address, source, external_id, mode, accepted, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    ).run(
      ctx.user.id,
      chosen.itemId ?? null,
      chosen.name,
      chosen.category,
      chosen.distanceM ?? null,
      cleanString(chosen.address || '', 120),
      mode,
      chosen.externalId ?? null,
      mode,
      nowIso,
    );

    sendJson(ctx.res, 200, {
      pick: {
        historyId: Number(historyInfo.lastInsertRowid),
        mode,
        name: chosen.name,
        category: chosen.category,
        categoryLabel: chosen.categoryLabel,
        distanceM: chosen.distanceM ?? null,
        address: chosen.address || '',
        source: chosen.source,
        externalId: chosen.externalId ?? null,
        itemId: chosen.itemId ?? null,
        lat: chosen.lat ?? null,
        lon: chosen.lon ?? null,
      },
      candidateCount: candidates.length,
      mode,
      source: meta.source,
      cached: meta.cached,
      stale: meta.stale,
      notice: meta.notice,
    });
  }

  function handleAccept(ctx) {
    const row = db.prepare('SELECT * FROM history WHERE id = ? AND user_id = ?').get(ctx.params.id, ctx.user.id);
    if (!row) throw notFound('抽取记录不存在或无权访问', 'HISTORY_NOT_FOUND');
    db.prepare('UPDATE history SET accepted = 1 WHERE id = ? AND user_id = ?').run(row.id, ctx.user.id);
    sendJson(ctx.res, 200, { id: Number(row.id), accepted: true });
  }

  function handleGetHistory(ctx) {
    const rows = db.prepare('SELECT * FROM history WHERE user_id = ? ORDER BY id DESC LIMIT 50').all(ctx.user.id);
    sendJson(ctx.res, 200, {
      items: rows.map((row) => ({
        id: Number(row.id),
        itemId: row.item_id === null ? null : Number(row.item_id),
        name: row.item_name,
        category: row.category,
        categoryLabel: categoryLabel(row.category),
        distanceM: row.distance_m === null ? null : Number(row.distance_m),
        address: row.address || '',
        source: row.source,
        mode: row.mode,
        accepted: Boolean(row.accepted),
        createdAt: row.created_at,
      })),
    });
  }

  function handleClearHistory(ctx) {
    const info = db.prepare('DELETE FROM history WHERE user_id = ?').run(ctx.user.id);
    sendJson(ctx.res, 200, { deleted: Number(info.changes) });
  }

  function handleStats(ctx) {
    const one = (sql, ...params) => Number(db.prepare(sql).get(...params).c);
    const top = db.prepare(
      'SELECT category, COUNT(*) AS c FROM history WHERE user_id = ? GROUP BY category ORDER BY c DESC, category ASC LIMIT 1',
    ).get(ctx.user.id);
    sendJson(ctx.res, 200, {
      lists: one('SELECT COUNT(*) AS c FROM lists WHERE user_id = ?', ctx.user.id),
      items: one('SELECT COUNT(*) AS c FROM items WHERE user_id = ?', ctx.user.id),
      favorites: one('SELECT COUNT(*) AS c FROM items WHERE user_id = ? AND is_favorite = 1', ctx.user.id),
      blocked: one('SELECT COUNT(*) AS c FROM items WHERE user_id = ? AND is_blocked = 1', ctx.user.id),
      picks: one('SELECT COUNT(*) AS c FROM history WHERE user_id = ?', ctx.user.id),
      accepted: one('SELECT COUNT(*) AS c FROM history WHERE user_id = ? AND accepted = 1', ctx.user.id),
      topCategory: top ? { key: top.category, label: categoryLabel(top.category), count: Number(top.c) } : null,
      categories: CATEGORIES,
    });
  }

  const routes = [
    { method: 'POST', pattern: /^\/api\/auth\/register$/, handler: handleRegister, limit: 'auth' },
    { method: 'POST', pattern: /^\/api\/auth\/login$/, handler: handleLogin, limit: 'auth' },
    { method: 'POST', pattern: /^\/api\/auth\/logout$/, handler: handleLogout },
    { method: 'GET', pattern: /^\/api\/auth\/me$/, handler: handleMe, auth: true },
    { method: 'GET', pattern: /^\/api\/lists$/, handler: handleGetLists, auth: true },
    { method: 'POST', pattern: /^\/api\/lists$/, handler: handleCreateList, auth: true },
    { method: 'DELETE', pattern: /^\/api\/lists\/(\d+)$/, handler: handleDeleteList, auth: true },
    { method: 'GET', pattern: /^\/api\/lists\/(\d+)\/items$/, handler: handleGetItems, auth: true },
    { method: 'POST', pattern: /^\/api\/lists\/(\d+)\/items$/, handler: handleCreateItem, auth: true },
    { method: 'POST', pattern: /^\/api\/lists\/(\d+)\/import$/, handler: handleImport, auth: true },
    { method: 'GET', pattern: /^\/api\/lists\/(\d+)\/export\.csv$/, handler: handleExportCsv, auth: true },
    { method: 'PATCH', pattern: /^\/api\/items\/(\d+)$/, handler: handlePatchItem, auth: true },
    { method: 'DELETE', pattern: /^\/api\/items\/(\d+)$/, handler: handleDeleteItem, auth: true },
    { method: 'GET', pattern: /^\/api\/nearby$/, handler: handleNearby, auth: true, limit: 'nearby' },
    { method: 'GET', pattern: /^\/api\/geo\/search$/, handler: handleGeoSearch, auth: true, limit: 'nearby' },
    { method: 'POST', pattern: /^\/api\/pick$/, handler: handlePick, auth: true, limit: 'nearby' },
    { method: 'POST', pattern: /^\/api\/history\/(\d+)\/accept$/, handler: handleAccept, auth: true },
    { method: 'GET', pattern: /^\/api\/history$/, handler: handleGetHistory, auth: true },
    { method: 'DELETE', pattern: /^\/api\/history$/, handler: handleClearHistory, auth: true },
    { method: 'GET', pattern: /^\/api\/stats$/, handler: handleStats, auth: true },
  ];

  function serveStatic(ctx) {
    const { req, res, pathname } = ctx;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      throw new AppError(405, 'METHOD_NOT_ALLOWED', '请求方法不被支持');
    }
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendHtmlError(res, 404);
      return;
    }
    if (decoded.includes('\0') || decoded.includes('\\')) {
      sendHtmlError(res, 404);
      return;
    }
    const segments = decoded.split('/').filter(Boolean);
    if (segments.some((seg) => seg.startsWith('.'))) {
      sendHtmlError(res, 404);
      return;
    }
    const rel = segments.length === 0 ? 'index.html' : segments.join('/');
    const target = path.resolve(publicDir, rel);
    if (target !== publicDir && !target.startsWith(publicDir + path.sep)) {
      sendHtmlError(res, 404);
      return;
    }
    let stat;
    try { stat = fs.statSync(target); } catch { stat = null; }
    if (!stat || !stat.isFile()) {
      sendHtmlError(res, 404);
      return;
    }
    const ext = path.extname(target).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const body = fs.readFileSync(target);
    res.statusCode = 200;
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', ext === '.html' ? 'no-cache' : 'public, max-age=300');
    res.setHeader('Content-Length', body.length);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function handleError(err, ctx) {
    const { res } = ctx;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const isApi = ctx.pathname.startsWith('/api/') || ctx.pathname === '/health';
    if (err instanceof AppError) {
      if (err.status >= 500) {
        log('error', 'request_failed', { rid: ctx.rid, code: err.code, status: err.status, message: err.message, cause: err.details?.cause });
      }
      if (isApi) {
        const payload = { error: { code: err.code, message: err.message } };
        if (err.details && err.status < 500) payload.error.details = err.details;
        sendJson(res, err.status, payload);
      } else {
        sendHtmlError(res, err.status >= 500 ? 500 : 404);
      }
      return;
    }
    log('error', 'unhandled_error', {
      rid: ctx.rid, method: ctx.req.method, path: ctx.pathname,
      message: err?.message || 'unknown', stack: err?.stack || '',
    });
    if (isApi) {
      sendJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: '服务器开小差了，请稍后重试' } });
    } else {
      sendHtmlError(res, 500);
    }
  }

  async function handle(req, res) {
    const startedAt = process.hrtime.bigint();
    const rid = crypto.randomBytes(4).toString('hex');
    const secure = req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket.encrypted);
    setSecurityHeaders(res, secure);

    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      sendHtmlError(res, 404);
      return;
    }
    const pathname = url.pathname;
    const ctx = {
      req, res, url, pathname, rid, secure,
      params: {}, cookies: parseCookies(req.headers.cookie), user: null,
    };

    res.on('finish', () => {
      if (!logger) return;
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      log('info', 'request', {
        rid, method: req.method, path: pathname, status: res.statusCode,
        ms: Math.round(ms * 10) / 10, userId: ctx.user?.id ?? null,
      });
    });

    try {
      if (pathname === '/health') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.setHeader('Allow', 'GET, HEAD');
          throw new AppError(405, 'METHOD_NOT_ALLOWED', '请求方法不被支持');
        }
        handleHealth(ctx);
        return;
      }

      if (pathname.startsWith('/api/')) {
        ctx.user = getSessionUser(db, ctx.cookies.sid);
        const method = req.method === 'HEAD' ? 'GET' : req.method;
        let matched = null;
        const allowed = new Set();
        for (const route of routes) {
          const m = route.pattern.exec(pathname);
          if (!m) continue;
          if (route.method === method) {
            matched = route;
            ctx.params = { id: m[1] ? Number(m[1]) : undefined };
            break;
          }
          allowed.add(route.method);
        }
        if (!matched) {
          if (allowed.size > 0) {
            res.setHeader('Allow', [...allowed].join(', '));
            throw new AppError(405, 'METHOD_NOT_ALLOWED', '请求方法不被支持');
          }
          throw notFound('接口不存在', 'ROUTE_NOT_FOUND');
        }
        if (matched.auth && !ctx.user) throw unauthorized();
        if (matched.limit && rateLimits) {
          const limiter = rateLimits[matched.limit];
          if (!limiter.allow(`${getIp(req)}:${matched.limit}`)) throw tooMany();
        }
        await matched.handler(ctx);
        return;
      }

      serveStatic(ctx);
    } catch (err) {
      handleError(err, ctx);
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      try { handleError(err, { req, res, rid: '-', pathname: new URL(req.url || '/', 'http://localhost').pathname }); } catch { res.destroy(); }
    });
  });
  server.db = db;
  server.nearby = nearby;
  server.publicDir = publicDir;
  server.version = version;
  server.closeDb = closeDb;
  server.on('close', closeDb);
  return server;
}

// 供测试与脚本复用的常量
export const APP_CONSTANTS = { MAX_LIST_ITEMS, MAX_IMPORT_LINES, MAX_LISTS, MAX_EXCLUDE_IDS, CATEGORY_KEYS };
