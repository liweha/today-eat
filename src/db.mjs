// SQLite 持久化：建表、索引、幂等种子数据
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from './security.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  nickname TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lists_user ON lists(user_id);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  distance_m INTEGER,
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'custom',
  external_id TEXT,
  is_favorite INTEGER NOT NULL DEFAULT 0,
  is_blocked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_list ON items(list_id);
CREATE INDEX IF NOT EXISTS idx_items_user ON items(user_id);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id INTEGER,
  item_name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  distance_m INTEGER,
  address TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'nearby',
  external_id TEXT,
  mode TEXT NOT NULL DEFAULT 'nearby',
  accepted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_history_user_time ON history(user_id, id DESC);

CREATE TABLE IF NOT EXISTS nearby_cache (
  cache_key TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
);
`;

export function openDb(dbPath = ':memory:') {
  let db;
  if (dbPath === ':memory:') {
    db = new DatabaseSync(':memory:');
  } else {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

const DEMO_USERNAME = 'demo';
const DEMO_PASSWORD = 'Demo@12345';

const DEMO_ITEMS = [
  ['兰州牛肉面', 'noodles', 320, '加蛋加辣，雨天首选', 1, 0],
  ['楼下麻辣烫', 'hotpot_bbq', 450, '自选菜，二十块管饱', 0, 0],
  ['沙县小吃', 'fastfood', 260, '赶时间就它，稳定输出', 0, 0],
  ['轻食沙拉碗', 'other', 600, '想控制热量的时候', 0, 0],
  ['瑞幸咖啡', 'cafe', 180, '下午提神，顺便来个贝果', 0, 0],
  ['老街砂锅粥', 'chinese', 880, '天冷想喝点热的', 0, 0],
  ['川味小炒', 'chinese', 1100, '两三个人一起吃更划算', 0, 1],
  ['日式咖喱饭', 'fastfood', 750, '不知道吃啥时的保底选项', 0, 0],
];

/** 幂等写入演示账号、默认清单、示例条目和一条历史。 */
export function seedDemo(db) {
  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(DEMO_USERNAME);
  if (existing) return { created: false, userId: Number(existing.id) };

  const now = new Date().toISOString();
  const info = db
    .prepare('INSERT INTO users (username, nickname, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(DEMO_USERNAME, '干饭小队长', hashPassword(DEMO_PASSWORD), now);
  const userId = Number(info.lastInsertRowid);

  const listInfo = db
    .prepare('INSERT INTO lists (user_id, name, is_default, created_at, updated_at) VALUES (?, ?, 1, ?, ?)')
    .run(userId, '我的常吃清单', now, now);
  const listId = Number(listInfo.lastInsertRowid);

  const insertItem = db.prepare(
    `INSERT INTO items (list_id, user_id, name, category, distance_m, note, source, is_favorite, is_blocked, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'custom', ?, ?, ?)`,
  );
  for (const [name, category, distance, note, favorite, blocked] of DEMO_ITEMS) {
    insertItem.run(listId, userId, name, category, distance, note, favorite, blocked, now);
  }

  db.prepare(
    `INSERT INTO history (user_id, item_id, item_name, category, distance_m, address, source, mode, accepted, created_at)
     VALUES (?, NULL, ?, ?, ?, ?, 'list', 'list', 1, ?)`,
  ).run(userId, '兰州牛肉面', 'noodles', 320, '来自「我的常吃清单」', now);

  return { created: true, userId, listId };
}

export { DEMO_USERNAME, DEMO_PASSWORD };
