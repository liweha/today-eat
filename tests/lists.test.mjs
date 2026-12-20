// T5：清单 CRUD + 文本 / CSV 导入 + 收藏 / 屏蔽 + 导出
import test from 'node:test';
import assert from 'node:assert/strict';
import { startApp, createFakePhoton, signup } from './helpers.mjs';

async function freshUser(name = 'list_user') {
  const app = await startApp({ fetchImpl: createFakePhoton().fetchImpl });
  const client = await signup(app, name);
  return { app, client, listId: client.defaultListId };
}

test('清单管理：新建、重名 409、删除自定义清单 204、默认清单不可删除、上限 12 个', async () => {
  const { app, client, listId } = await freshUser('list_crud');
  try {
    const created = await client.post('/api/lists', { name: '公司周边' });
    assert.equal(created.status, 201);
    assert.equal(created.data.list.name, '公司周边');
    assert.equal(created.data.list.isDefault, false);
    assert.equal(created.data.list.itemCount, 0);
    const newId = created.data.list.id;

    const dup = await client.post('/api/lists', { name: '公司周边' });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.error.code, 'LIST_NAME_TAKEN');

    const badName = await client.post('/api/lists', { name: '   ' });
    assert.equal(badName.status, 400);

    const listAll = await client.get('/api/lists');
    assert.equal(listAll.data.lists.length, 2);
    assert.equal(listAll.data.lists[0].isDefault, true);

    const delDefault = await client.del(`/api/lists/${listId}`);
    assert.equal(delDefault.status, 400);
    assert.equal(delDefault.data.error.code, 'DEFAULT_LIST');

    const delNew = await client.del(`/api/lists/${newId}`);
    assert.equal(delNew.status, 204);

    for (let i = 0; i < 11; i += 1) {
      const res = await client.post('/api/lists', { name: `备用清单${i + 1}` });
      assert.equal(res.status, 201, `第 ${i + 1} 个自定义清单应创建成功`);
    }
    const over = await client.post('/api/lists', { name: '超出上限的清单' });
    assert.equal(over.status, 409);
    assert.equal(over.data.error.code, 'LIST_LIMIT');
  } finally {
    await app.close();
  }
});

test('单条添加：校验名称/分类/距离/备注，重复名称返回 200 + duplicate:true', async () => {
  const { app, client, listId } = await freshUser('list_add');
  try {
    const ok = await client.post(`/api/lists/${listId}/items`, { name: '楼下煎饼果子', category: '快餐', distanceM: 150, note: '加两个蛋' });
    assert.equal(ok.status, 201);
    assert.deepEqual(
      { name: ok.data.item.name, category: ok.data.item.category, categoryLabel: ok.data.item.categoryLabel, distanceM: ok.data.item.distanceM, note: ok.data.item.note, source: ok.data.item.source },
      { name: '楼下煎饼果子', category: 'fastfood', categoryLabel: '快餐简餐', distanceM: 150, note: '加两个蛋', source: 'custom' },
    );

    const dup = await client.post(`/api/lists/${listId}/items`, { name: '楼下煎饼果子', category: '快餐' });
    assert.equal(dup.status, 200);
    assert.equal(dup.data.duplicate, true);
    assert.equal(dup.data.item.id, ok.data.item.id);

    const noName = await client.post(`/api/lists/${listId}/items`, { name: '', category: '中餐' });
    assert.equal(noName.status, 400);
    const longName = await client.post(`/api/lists/${listId}/items`, { name: '店'.repeat(61), category: '中餐' });
    assert.equal(longName.status, 400);
    const badCat = await client.post(`/api/lists/${listId}/items`, { name: '测试店', category: '外星料理' });
    assert.equal(badCat.status, 400);
    const badDist = await client.post(`/api/lists/${listId}/items`, { name: '测试店', category: '中餐', distanceM: 12.5 });
    assert.equal(badDist.status, 400);
    const hugeDist = await client.post(`/api/lists/${listId}/items`, { name: '测试店', category: '中餐', distanceM: 200000 });
    assert.equal(hugeDist.status, 400);
    const longNote = await client.post(`/api/lists/${listId}/items`, { name: '测试店', category: '中餐', note: '注'.repeat(121) });
    assert.equal(longNote.status, 400);

    const list = await client.get(`/api/lists/${listId}/items`);
    assert.equal(list.data.items.length, 1);
    assert.equal(list.data.list.itemCount, 1);
  } finally {
    await app.close();
  }
});

test('文本导入：整行格式「名称, 分类, 距离(米), 备注」，表头/注释行忽略，错行与重复行分别计入 errors / skipped', async () => {
  const { app, client, listId } = await freshUser('list_import');
  try {
    const text = [
      '名称,分类,距离(米),备注',
      '兰州拉面, 面食粉面, 300, 加蛋',
      '蜀大侠火锅, 火锅烧烤, 1200',
      '瑞幸咖啡, 咖啡, 180, 生椰拿铁',
      '# 这是注释行，应被忽略',
      '兰州拉面, 面食粉面, 300',
      '坏分类店, 不知道分类, 100',
      '距离坏店, 中餐, 很远',
      '注'.repeat(61) + ', 中餐, 100',
    ].join('\r\n');

    const first = await client.post(`/api/lists/${listId}/import`, { text });
    assert.equal(first.status, 200);
    assert.equal(first.data.imported, 3);
    assert.equal(first.data.skipped, 1);
    assert.equal(first.data.totalItems, 3);
    assert.equal(first.data.errorCount, 3);
    assert.deepEqual(first.data.errors.map((e) => e.line), [7, 8, 9]);
    assert.match(first.data.errors[0].reason, /分类/);
    assert.match(first.data.errors[1].reason, /距离/);
    assert.match(first.data.errors[2].reason, /名称/);

    const items = (await client.get(`/api/lists/${listId}/items`)).data.items;
    const byName = Object.fromEntries(items.map((it) => [it.name, it]));
    assert.equal(byName['兰州拉面'].category, 'noodles');
    assert.equal(byName['兰州拉面'].categoryLabel, '面食粉面');
    assert.equal(byName['兰州拉面'].distanceM, 300);
    assert.equal(byName['兰州拉面'].note, '加蛋');
    assert.equal(byName['蜀大侠火锅'].category, 'hotpot_bbq');
    assert.equal(byName['蜀大侠火锅'].distanceM, 1200);
    assert.equal(byName['蜀大侠火锅'].note, '');
    assert.equal(byName['瑞幸咖啡'].category, 'cafe');
    assert.equal(items.every((it) => it.source === 'custom'), true);

    const again = await client.post(`/api/lists/${listId}/import`, { text });
    assert.equal(again.data.imported, 0);
    assert.equal(again.data.skipped, 4);
    assert.equal(again.data.totalItems, 3);

    const empty = await client.post(`/api/lists/${listId}/import`, { text: '   \n  ' });
    assert.equal(empty.status, 400);
    const tooManyLines = await client.post(`/api/lists/${listId}/import`, {
      text: Array.from({ length: 201 }, (_, i) => `店${i}, 中餐, 100`).join('\n'),
    });
    assert.equal(tooManyLines.status, 400);
    const tooLong = await client.post(`/api/lists/${listId}/import`, { text: '店, 中餐\n'.repeat(4000) });
    assert.equal(tooLong.status, 400);
  } finally {
    await app.close();
  }
});

test('收藏 / 屏蔽 / 备注更新与查询筛选；导出 CSV 可读且含表头', async () => {
  const { app, client, listId } = await freshUser('list_patch');
  try {
    const a = await client.post(`/api/lists/${listId}/items`, { name: 'A 店, "带引号"', category: '中餐', distanceM: 500, note: '备注, 含逗号' });
    const b = await client.post(`/api/lists/${listId}/items`, { name: 'B 店', category: '咖啡', distanceM: 80 });
    assert.equal(a.status, 201);

    const fav = await client.patch(`/api/items/${a.data.item.id}`, { isFavorite: true });
    assert.equal(fav.status, 200);
    assert.equal(fav.data.item.isFavorite, true);
    const blocked = await client.patch(`/api/items/${b.data.item.id}`, { isBlocked: true });
    assert.equal(blocked.data.item.isBlocked, true);
    const noted = await client.patch(`/api/items/${b.data.item.id}`, { note: '改为屏蔽中' });
    assert.equal(noted.data.item.note, '改为屏蔽中');

    const badPatch = await client.patch(`/api/items/${b.data.item.id}`, { isFavorite: 'yes' });
    assert.equal(badPatch.status, 400);
    assert.equal((await client.patch(`/api/items/${b.data.item.id}`, {})).status, 400);
    assert.equal((await client.patch(`/api/items/${b.data.item.id}`, { note: 'x'.repeat(121) })).status, 400);
    assert.equal((await client.patch('/api/items/99999', { isFavorite: true })).status, 404);

    const all = await client.get(`/api/lists/${listId}/items`);
    assert.equal(all.data.items.length, 2);
    assert.equal(all.data.items[0].id, a.data.item.id, '收藏项排在前面');
    assert.equal(all.data.items[1].id, b.data.item.id, '被屏蔽项排到最后');
    assert.equal(all.data.list.blockedCount, 1);

    const favOnly = await client.get(`/api/lists/${listId}/items?filter=favorite`);
    assert.equal(favOnly.data.items.length, 1);
    assert.equal(favOnly.data.items[0].name, 'A 店, "带引号"');
    const blockedOnly = await client.get(`/api/lists/${listId}/items?filter=blocked`);
    assert.equal(blockedOnly.data.items.length, 1);
    assert.equal(blockedOnly.data.items[0].name, 'B 店');
    const search = await client.get(`/api/lists/${listId}/items?q=` + encodeURIComponent('B 店'));
    assert.equal(search.data.items.length, 1);
    assert.equal((await client.get(`/api/lists/${listId}/items?filter=bogus`)).status, 400);

    const csv = await client.get(`/api/lists/${listId}/export.csv`);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.match(csv.headers.get('content-disposition'), /attachment/);
    assert.deepEqual([...csv.bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], 'CSV 以 UTF-8 BOM 开头，便于 Excel 打开');
    assert.ok(csv.text.startsWith('\uFEFF'));
    const lines = csv.text.replace(/^\uFEFF/, '').trim().split('\r\n');
    assert.equal(lines[0], '名称,分类,距离(米),备注');
    assert.equal(lines[1], '"A 店, ""带引号""",中餐,500,"备注, 含逗号"');
    assert.equal(lines[2], 'B 店,咖啡甜品,80,改为屏蔽中');
    assert.equal(lines.length, 3);

    // 重新导入导出的 CSV（含表头与转义）不应产生脏数据
    const other = await client.post('/api/lists', { name: '回导验证' });
    const reimport = await client.post(`/api/lists/${other.data.list.id}/import`, { text: lines.join('\n') });
    assert.equal(reimport.status, 200);
    assert.equal(reimport.data.imported, 2);
    assert.equal(reimport.data.errorCount, 0);

    const removed = await client.del(`/api/items/${b.data.item.id}`);
    assert.equal(removed.status, 204);
    assert.equal((await client.del(`/api/items/${b.data.item.id}`)).status, 404);
    const stats = await client.get('/api/stats');
    assert.equal(stats.data.items, 3);
    assert.equal(stats.data.favorites, 1);
    assert.equal(stats.data.blocked, 0);
  } finally {
    await app.close();
  }
});

test('单清单最多 300 项：达到上限后再添加返回 409 LIST_FULL', async () => {
  const { app, client, listId } = await freshUser('list_limit');
  try {
    const lines = Array.from({ length: 200 }, (_, i) => `批量店${i + 1}, 中餐, ${100 + i}`).join('\n');
    const first = await client.post(`/api/lists/${listId}/import`, { text: lines });
    assert.equal(first.data.imported, 200);
    const lines2 = Array.from({ length: 100 }, (_, i) => `续批店${i + 1}, 快餐, ${100 + i}`).join('\n');
    const second = await client.post(`/api/lists/${listId}/import`, { text: lines2 });
    assert.equal(second.data.imported, 100);
    assert.equal(second.data.totalItems, 300);

    const overflow = await client.post(`/api/lists/${listId}/items`, { name: '第 301 家', category: '中餐' });
    assert.equal(overflow.status, 409);
    assert.equal(overflow.data.error.code, 'LIST_FULL');

    const third = await client.post(`/api/lists/${listId}/import`, { text: '第 301 家, 中餐, 50\n第 302 家, 中餐, 60' });
    assert.equal(third.status, 200);
    assert.equal(third.data.imported, 0);
    assert.equal(third.data.errorCount, 2);
    assert.match(third.data.errors[0].reason, /上限/);
  } finally {
    await app.close();
  }
});
