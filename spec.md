# 今天吃什么 · 需求与实现规格（spec.md）

> 版本：v1.0（2026-12-20）  
> 方向：效率工具 —— 用一次随机决策，终结「中午/晚上吃什么」的选择困难。  
> 一句话定位：**为在校学生与年轻上班族，提供一个基于实时定位、自动搜索 5km 内附近美食并公平抽取一个的轻量 Web 应用，同时支持导入自己的美食清单。**

## 1. 背景与目标

### 1.1 目标用户与核心痛点

- **目标用户**：在校学生、年轻上班族、合租/小团队里负责「今天吃啥」的人。
- **典型场景**：中午 11:40  or 傍晚 18:00，打开手机/电脑，不知道附近有什么、也不想在几十个外卖选项里反复横跳。
- **现有做法的问题**：外卖平台按广告和评分排序，越刷越纠结；同事群里问一圈没人拍板；自己列清单又懒得维护。
- **我们的解法**：定位 → 实时搜索附近 5km 的餐饮 POI → 按口味筛选/排除不想吃的 → **一次只抽一个**，抽中即可采纳或再抽；自己的常吃清单（粘贴文本/CSV 导入）也能参与抽取。

### 1.2 成功标准

1. 打开线上地址，使用演示账号可登录，重启/重新部署后清单与历史仍在。
2. 允许定位后，5 秒左右拿到附近 5km 内真实餐饮候选，点击抽取出现唯一结果。
3. 可粘贴多行文本或上传 CSV 导入自定义清单，刷新后仍在，且不同账号之间互不可见。
4. 主分支任意一次推送都会自动执行 lint → test → build → 部署，部署失败自动保留上一版本。
5. 仓库中不存在任何真实密钥、`.env` 或数据库口令；`.env.example` 可指导本地启动。

## 2. 范围

### 2.1 核心功能（业务闭环）

| # | 功能 | 说明 | 类型 |
|---|------|------|------|
| F1 | 账号与数据隔离 | 注册/登录/退出；密码 `scrypt` 加盐哈希；会话 Cookie 仅 `HttpOnly`；清单、条目、抽取历史全部按 `user_id` 隔离，越权访问统一返回 404。 | 核心 |
| F2 | 附近 5km 实时搜索 | 浏览器定位或输入地标（服务端 Photon 地理编码）；后端优先调用高德地图 Web 服务（配置 `AMAP_KEY` 时）实时搜索 5km 内餐饮 POI，未配置 / 失败 / 0 结果时回退 OpenStreetMap Photon；按 Haversine 公式严格过滤 ≤ 5000m，返回距离、地址、分类与数据来源；10 分钟缓存 + 24 小时陈旧缓存兜底，空结果不缓存。 | 核心 |
| F3 | 随机抽一个 | 服务端使用 `crypto.randomInt` 等概率抽取；支持「附近 5km」与「我的清单」两种池、分类筛选、排除不想吃/刚抽过的；结果写入抽取历史；「就吃这个」标记已采纳。 | 核心 |
| F4 | 自定义美食清单 | 多清单增删；单条添加；**多行文本/CSV 文件批量导入**（名称、分类、距离、备注）；收藏、屏蔽、删除、搜索；CSV 导出；抽取时自动跳过已屏蔽项。 | 核心 |
| F5 | 可视化抽签雷达 | 将候选按方位与距离投影到 SVG 雷达盘，抽中后高亮落点，抽取过程有滚动动效，并支持减少动态效果偏好。 | 亮点 |

### 2.2 非目标（本期不做）

- 不做外卖下单、支付、真实商户营业状态校验。
- 不做地图瓦片与导航（避免引入外部地图 Key 与额外密钥管理）。
- 不承诺 OSM 在所有城市的数据密度；覆盖稀疏时会明确提示并引导导入自定义清单，而不是伪造候选。

## 3. 数据模型（SQLite，`node:sqlite`）

```
users(id PK, username UNIQUE COLLATE NOCASE, nickname, password_hash, created_at)
lists(id PK, user_id FK→users, name, is_default, created_at, updated_at)
items(id PK, list_id FK→lists, user_id FK→users, name, category, distance_m,
      note, source['custom'|'nearby'], external_id, is_favorite, is_blocked, created_at)
sessions(token_hash PK, user_id FK→users, expires_at, created_at)
history(id PK, user_id FK→users, item_id, item_name, category, distance_m,
        address, source, external_id, mode, accepted, created_at)
nearby_cache(cache_key PK, payload, fetched_at)
```

- 用户注册时自动创建默认清单「我的常吃清单」（`is_default=1`）。
- `items.user_id` 与 `lists.user_id` 双写并全部查询带 `WHERE user_id = ?`，防止 ID 枚举越权。
- 抽取历史冗余保存快照字段，列表条目删除后历史仍可读。
- 种子数据：演示账号 `demo / Demo@12345`，默认清单含 8 条示例美食与 1 条已采纳历史；启动时幂等写入。

## 4. 接口契约

统一约定：请求/响应均为 JSON（部署与导出接口除外）；写操作要求 `Content-Type: application/json`；Cookie `sid` 为 HttpOnly 会话令牌；错误统一返回 `{"error":{"code":"...","message":"...","details":...}}`。

### 4.1 健康检查

- `GET /health` → `200 {"status":"ok","service":"today-eat","version":"dev|a1b2c3d","time":"ISO","uptimeSec":n,"db":"ok","node":"v22.x"}`
- 数据库不可用时返回 `503 {"status":"error","db":"unavailable"}`。

### 4.2 认证 `/api/auth/*`

| 方法 | 路径 | 请求体 | 成功响应 | 失败 |
|------|------|--------|----------|------|
| POST | `/api/auth/register` | `{username, password, nickname?}` | `201 {user}` + Set-Cookie | 400 校验失败；409 `USERNAME_TAKEN` |
| POST | `/api/auth/login` | `{username, password}` | `200 {user}` + Set-Cookie | 400；401 `INVALID_CREDENTIALS` |
| POST | `/api/auth/logout` | 无 | `204` + 清除 Cookie | — |
| GET | `/api/auth/me` | — | `200 {user}` | 401 `UNAUTHORIZED` |

校验规则：用户名 2–20 位中文/字母/数字/下划线；密码 8–72 位且同时含字母与数字；昵称 ≤ 20 字符。

### 4.3 附近与地理编码

- `GET /api/nearby?lat=&lon=&category=&refresh=1`
  - `lat∈[-90,90]`，`lon∈[-180,180]`；`category` 可选（见 §4.6）。
  - `200 {"center":{"lat":..,"lon":..},"radiusM":5000,"source":"高德地图 · AMap 或 OpenStreetMap · Photon","fetchedAt":"ISO","cached":false,"stale":false,"count":16,"items":[{id,name,category,categoryLabel,distanceM,address,lat,lon}]}`
  - `502 NEARBY_UPSTREAM`：上游全部超时/失败且无可用缓存。
- `GET /api/geo/search?q=春熙路`
  - `200 {"place":{label,lat,lon}}`；无结果 `404 PLACE_NOT_FOUND`；上游失败 `502 GEO_UPSTREAM`。

### 4.4 清单与条目（均需登录）

| 方法 | 路径 | 请求/查询 | 成功响应 |
|------|------|-----------|----------|
| GET | `/api/lists` | — | `{lists:[{id,name,isDefault,itemCount,blockedCount}]}` |
| POST | `/api/lists` | `{name}` | `201 {list}`；超过 12 个 → 409 |
| DELETE | `/api/lists/:id` | — | `204`；默认清单 → 400 |
| GET | `/api/lists/:id/items` | `?q=&filter=all|favorite|blocked` | `{list, items:[...]}` |
| POST | `/api/lists/:id/items` | `{name, category?, distanceM?, note?, externalId?}` | `201 {item}`（重复返回 `200 {item,duplicate:true}`） |
| POST | `/api/lists/:id/import` | `{text}` 每行 `名称, 分类, 距离(米), 备注` | `{imported, skipped, totalItems, errors:[{line,reason}]}` |
| GET | `/api/lists/:id/export.csv` | — | `text/csv` 附件 |
| PATCH | `/api/items/:id` | `{isFavorite?, isBlocked?, note?, category?}` | `{item}` |
| DELETE | `/api/items/:id` | — | `204` |

导入限制：文本 ≤ 20000 字符、有效行 ≤ 200、单清单 ≤ 300 项、名称 ≤ 60 字符、备注 ≤ 120 字符、距离为 0–100000 的整数；分类为空按「其他」，无法识别则报错并跳过该行；重复名称跳过并计入 `skipped`；不得使用他人清单 ID（404）。

### 4.5 抽取与历史

- `POST /api/pick`
  - 请求：`{mode:"nearby"|"list", lat?, lon?, listId?, category?, excludeIds?:[]}`
  - `200 {"pick":{historyId,mode,name,category,categoryLabel,address,distanceM,source,externalId?,itemId?},"candidateCount":n,"source":"...","cached":false,"stale":false,"notice":""}`
  - `409 NO_CANDIDATES`：筛选/排除后没有可选候选；`502 NEARBY_UPSTREAM`：附近数据不可用。
  - 约束：附近模式同样受「我的清单」中 `is_blocked=1` 的同名/同 `external_id` 项屏蔽；`excludeIds` 最多 50 个；候选数 > 0 时等概率抽取。
- `POST /api/history/:id/accept` → `{id, accepted:true}`（仅本人，重复调用幂等）。
- `GET /api/history` → `{items:[{id,name,category,categoryLabel,address,distanceM,source,mode,accepted,createdAt}]}`（最近 50 条）。
- `DELETE /api/history` → `{deleted:n}`。
- `GET /api/stats` → `{lists,items,favorites,blocked,picks,accepted,topCategory}`。

### 4.6 分类枚举

| key | 中文标签 | 识别规则（OSM 映射摘要） |
|-----|----------|--------------------------|
| `chinese` | 中餐 | 默认 restaurant / food_court |
| `hotpot_bbq` | 火锅烧烤 | 名称或 cuisine 含 火锅/串串/烧烤/烤肉/bbq/hotpot |
| `noodles` | 面食粉面 | 含 面/粉/米线/抄手/饺子/noodle/ramen/dumpling |
| `fastfood` | 快餐简餐 | amenity=fast_food 或 汉堡/披萨/快餐/小吃 |
| `cafe` | 咖啡甜品 | amenity=cafe 或 咖啡/奶茶/甜品/面包/茶 |
| `other` | 其他 | 其余 |

## 5. 非功能需求

- **安全**：密钥只存在 `.env` 与 GitHub Secrets；前端不含任何密钥；CSP `default-src 'self'`；安全响应头；登录失败不区分「用户不存在/密码错误」；登录/注册接口限流；静态服务拒绝路径穿越；所有用户文本以 `textContent` 渲染，前端无 `innerHTML`。
- **可靠性**：上游 Photon 单次超时 7s，按关键词顺序查询并缓存；超时优先返回 10 分钟内缓存，其次 24 小时内陈旧缓存并标记 `stale`；无缓存才报 502。部署采用子进程蓝绿切换，新版本健康检查失败自动保留旧版本。
- **可观测性**：每个请求输出一行 JSON 日志（时间、rid、方法、路径、状态码、耗时、用户 ID，不记录密码/令牌/精确坐标）；`/health` 返回版本、运行时长、DB 状态；GitHub Actions 定时巡检 `/health`。
- **可访问性/兼容性**：语义化标签、表单 label、`aria-live` 结果提示、键盘可操作、375px 起响应式、尊重 `prefers-reduced-motion`。

## 6. 验收标准

1. 未登录访问 `/api/lists` 返回 401；注册后自动登录并拥有默认清单。
2. 用户 B 读取/修改/删除用户 A 的清单、条目、历史均得到 404；A 的数据不受影响。
3. 传入成都春熙路坐标 `30.657,104.081`，`/api/nearby` 返回的每个条目距离均 ≤ 5000m，且带名称、分类、地址。
4. 连续调用 `/api/pick`，结果始终属于候选集合；`excludeIds` 中的条目不再被抽中；候选为空返回 409。
5. 导入文本 `兰州拉面, 面食, 300, 加蛋` 后，清单条目数 +1、分类为「面食粉面」、距离 300；重复导入同名称计入 skipped。
6. `/health` 返回 200 且 `db:"ok"`；未知 API 返回 JSON 404；未知页面返回自定义 404 页面；`GET /.env` 不得泄露内容。
7. 推送 main 后 GitHub Actions 依次通过 lint、test、build、deploy，且线上 `/health.version` 等于新提交短 SHA；PR 存在失败测试时禁止合并。
8. 旧版本回滚：工作流手动指定历史 SHA 部署后，`/health.version` 回到旧 SHA，数据仍在。

## 7. Vibe Coding 小任务清单（≥6，均可验证）

| # | 小任务 | 验收标准 | 对应测试/证据 |
|---|--------|----------|----------------|
| T1 | 仓库骨架 + SQLite 初始化 + `/health` | `npm run lint` 通过；`/health` 返回 `db:"ok"` | `tests/api.test.mjs` 健康检查 |
| T2 | 注册/登录/退出 + 会话 Cookie + 数据隔离 | 越权访问均 404；错误密码 401；Cookie 含 HttpOnly | `tests/auth.test.mjs` |
| T3 | 附近 5km 搜索（Photon + Haversine + 缓存） | 只保留 ≤5000m 且有名称的餐饮；缓存命中不重复请求上游；上游失败且无缓存 → 502 | `tests/nearby.test.mjs` |
| T4 | 随机抽取与采纳（nearby/list 双模式） | 结果来自候选；excludeIds 生效；无候选 409；采纳幂等 | `tests/pick.test.mjs` |
| T5 | 清单 CRUD + 文本/CSV 导入 + 收藏/屏蔽 + 导出 | 导入计数正确、非法行返回错误、屏蔽项不参与抽取、导出 CSV 可读 | `tests/lists.test.mjs` |
| T6 | 前端单页应用（登录、雷达抽签、清单、历史） | 关键流程可手工走通；无 `innerHTML`；`npm run build` 产出 dist | `scripts/lint.mjs` + 手工验收清单 |
| T7 | 蓝绿零停机部署 + 自动回滚 | 部署新 SHA 后 `/health.version` 更新；健康检查失败保留旧版本；rollback 接口恢复旧版本 | 部署日志 + 第 7 章截图 |
| T8 | CI/CD 工作流 + 分支保护 + 失败阻断演练 | PR 失败检查阻断合并；修复后通过并自动部署；有成功/失败/恢复记录 | GitHub Actions 运行记录 + 第 7 章截图 |
| T9 | 安全与运维加固 | 安全头、CSP、404/500 页面、限流、`.env` 不入库、定时健康巡检 | `tests/security.test.mjs` + `.github/workflows/monitor.yml` |

## 8. 设计取舍

- **为什么零运行时依赖**：Node 22 已内置 `http`、`node:sqlite`、`crypto`、`fetch`、`node:test`，无需 Express/ORM/前端框架。安装秒级完成、CI 稳定、攻击面小，也避免部署沙箱下载依赖失败。
- **为什么高德优先、Photon 兜底**：OSM 在中国大陆的餐饮 POI 覆盖非常稀疏（实测广州花都秀全街道 5km 内为 0），只用 Photon 会出现「附近明明很多餐馆却抽不到」。因此高德作为首选数据源（需 `AMAP_KEY`，只存服务端 `.env`，不下发前端），无 Key / 请求失败 / 返回 0 时自动回退 Photon（同时覆盖海外）；空结果不缓存并在提示中说明「数据源未收录 ≠ 附近没有餐馆」。
- **为什么随机放在服务端**：使用 `crypto.randomInt` 保证等概率，避免前端可篡改结果；同时便于测试与记录历史。
- **为什么自建蓝绿部署**：托管沙箱只暴露单端口，不提供原生滚动发布；由 supervisor 监听公网端口、子进程运行新版本、健康检查通过后切流，失败自动保留旧版本，用最小复杂度实现可验证的零停机与回滚。
