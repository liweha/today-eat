# 今天吃什么 · Today Eat

> 方向：**效率工具** —— 用一次随机决策，终结「中午 / 晚上吃什么」的选择困难。

打开网页、允许定位，自动搜索当前位置 **5km 内**的真实餐饮 POI（优先高德地图，未配置 Key 或查不到时回退 OpenStreetMap Photon），按口味筛选后 **只抽一个**；也可以把常吃清单（粘贴文本 / CSV）导入进来参与抽取。抽中即采纳，全部记录可回溯。

| 项目 | 地址 |
|------|------|
| 线上访问地址 | https://uo00vb-ip-120-230-78-237.tunnelmole.net |
| 健康检查 | https://uo00vb-ip-120-230-78-237.tunnelmole.net/health |
| Git 仓库 | https://github.com/liweha/today-eat |
| 演示账号 | `demo` / `Demo@12345`（登录页可「一键体验演示账号」） |

> 线上环境由本机 `src/supervisor.mjs`（蓝绿发布守护进程）对外提供服务，公网入口为 Tunnelmole 提供的 HTTPS 反向隧道地址（固定子域，随隧道进程存活）；`/health` 返回的 `version` 即当前线上提交号前 7 位。

---

## 1. 功能一览

| # | 功能 | 说明 |
|---|------|------|
| F1 | 账号与数据隔离 | 注册 / 登录 / 退出；`scrypt` 加盐哈希；`HttpOnly` 会话 Cookie；清单、条目、历史全部按 `user_id` 隔离，越权一律 404 |
| F2 | 附近 5km 实时搜索 | 浏览器定位或输入地标（服务端地理编码）；后端优先调用高德地图 Web 服务`place/around`（`AMAP_KEY`），无 Key / 失败 / 0 结果时回退 Photon（OpenStreetMap），Haversine 严格过滤 ≤ 5000m，返回距离 / 分类 / 地址；10 分钟缓存 + 24 小时陈旧缓存兜底，空结果不缓存 |
| F3 | 随机抽一个 | 服务端 `crypto.randomInt` 等概率抽取；支持「附近 5km」与「我的清单」两种池、分类筛选、排除不想吃 / 刚抽过的；结果写入历史，「就吃这个」标记采纳 |
| F4 | 自定义美食清单 | 多清单增删；单条添加；**多行文本 / CSV 文件批量导入**；收藏、屏蔽、删除、搜索；CSV 导出；屏蔽项抽取时自动跳过 |
| F5 | 可视化抽签雷达（亮点） | SVG 雷达盘按方位与距离映射候选，抽中后高亮落点；滚动抽签动效；支持 `prefers-reduced-motion` |

## 2. 技术栈与架构

- **零运行时依赖**：Node.js ≥ 22.5 内置 `node:http`、`node:sqlite`（`DatabaseSync`）、`node:crypto`、`node:test`，不需要 `npm install` 任何第三方包即可运行。
- **前端**：原生 HTML / CSS / ESM 单页应用，无框架无构建工具链，`scripts/build.mjs` 做静态产物拷贝与校验；强 CSP（`default-src 'self'`）。
- **持久化**：SQLite 文件库（WAL），数据目录由 `DATA_DIR` 指定。
- **部署**：`src/supervisor.mjs` 对外监听单端口，内部蓝绿切换子进程；`POST /internal/deploy` 上传发布包 → 新版本健康检查通过才切流，失败保留旧版本；`POST /internal/rollback` 一键回滚。
- **外部数据**：`https://restapi.amap.com/v3/place/around`（高德地图 Web 服务，需 `AMAP_KEY`，中国大陆餐饮 POI 覆盖好）+ `https://photon.komoot.io/api/`（OpenStreetMap，负责地标地理编码与海外/兜底搜索，无需 Key）。高德失败或返回 0 条时自动回退 Photon，响应里的 `source` 字段如实标明来源。

```
浏览器 ──HTTPS──▶ Tunnelmole 反向隧道 ──▶ supervisor :3100 ──▶ 子进程 server.mjs（当前发布版本）
                                              │
                                              ├─ /internal/deploy    （x-deploy-token 校验，蓝绿切换）
                                              ├─ /internal/rollback  （回滚到上一版本）
                                              └─ /internal/status    （当前/上一版本与部署时间）
```

### 目录结构

```
today-eat/
├── .github/workflows/ci-cd.yml   # CI/CD：lint → test → build → 部署 → 冒烟 → 失败回滚
├── src/
│   ├── app.mjs                   # 路由、鉴权、清单/导入/抽取/历史/统计、静态托管、错误页
│   ├── db.mjs                    # SQLite 建表、迁移、种子数据、密码哈希与会话
│   ├── nearby.mjs                # Photon 搜索、5km 过滤、分类映射、缓存与降级
│   ├── security.mjs              # 安全响应头、限流、安全比较等
│   ├── utils.mjs                 # AppError、校验、Haversine、CSV 解析等
│   ├── server.mjs                # 单进程入口
│   └── supervisor.mjs            # 蓝绿发布守护进程
├── public/                       # index.html / app.js / styles.css / 404.html / 500.html / favicon.svg
├── scripts/                      # build.mjs / lint.mjs / seed.mjs
├── tests/                        # 39 条 node:test 自动化测试
├── docs/                         # DEPLOYMENT.md（部署与回滚手册）、ACCEPTANCE.md（手工验收清单）
├── spec.md                       # 需求规格、数据模型、接口契约、验收标准、任务拆解
├── AI_LOG.md                     # Vibe Coding 过程记录（含 AI 翻车与修正）
├── .env.example                  # 环境变量示例（真实 .env 不入库）
└── package.json
```

## 3. 本地启动

前置：Node.js ≥ 22.5（推荐 22 LTS）。无需安装依赖。

```bash
cp .env.example .env        # 可选：按需修改 PORT / DATA_DIR / DEPLOY_TOKEN
npm run seed                # 可选：手动写入种子数据（服务首次启动也会自动幂等写入）
npm run dev                 # 构建并启动单进程服务，默认 http://127.0.0.1:3000
# 或者以生产方式（蓝绿 supervisor）启动：
npm start                   # 构建并以 supervisor 方式监听 $PORT（默认 3000）
```

常用脚本：

| 命令 | 作用 |
|------|------|
| `npm run lint` | 自研静态检查：语法、危险模式、HTML 内联脚本 / CSP 约束 |
| `npm test` | 39 条 `node:test` 接口 / 安全 / 业务规则测试 |
| `npm run build` | 校验并产出 `dist/` 静态目录 |
| `npm run seed` | 幂等写入演示账号、默认清单、8 条示例美食与 1 条历史 |
| `npm start` | 生产模式：构建 + supervisor 蓝绿守护进程 |

环境变量（详见 `.env.example`）：`PORT`、`HOST`、`DATA_DIR`、`APP_VERSION`、`DEPLOY_TOKEN`、`COOKIE_SECURE`、`AMAP_KEY`（高德 Web 服务 Key，推荐配置；不配置则自动只用 Photon）。**真实 `.env`、数据库文件、发布包均已加入 `.gitignore`，仓库内不存在任何密钥或口令。**

## 4. 主要接口

统一错误体：`{"error":{"code":"...","message":"...","details":...}}`；写操作要求 `Content-Type: application/json`。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/health` | 健康检查，返回 `status / version / db / uptimeSec`；数据库异常返回 503 |
| POST | `/api/auth/register` · `/login` · `/logout`；GET `/api/auth/me` | 注册、登录、退出、当前用户 |
| GET / POST | `/api/lists`；DELETE `/api/lists/:id` | 清单列表 / 新建 / 删除（默认清单不可删） |
| GET / POST | `/api/lists/:id/items` | 清单条目列表（支持分类、关键词、收藏、屏蔽筛选）/ 单条添加 |
| POST | `/api/lists/:id/import` | 多行文本 / CSV 批量导入（去重、错行统计） |
| GET | `/api/lists/:id/export.csv` | 导出 CSV（UTF-8 BOM） |
| PATCH / DELETE | `/api/items/:id` | 修改条目（名称 / 分类 / 距离 / 备注 / 收藏 / 屏蔽）、删除 |
| GET | `/api/nearby?lat=&lon=&category=` | 附近 5km 实时餐饮候选 |
| GET | `/api/geo/search?q=` | 地标 → 坐标 |
| POST | `/api/pick` | 随机抽取（`mode`：`nearby` / `list`，可带分类、`excludeIds`） |
| POST | `/api/history/:id/accept`；GET / DELETE `/api/history` | 采纳 / 历史 / 清空 |
| GET | `/api/stats` | 清单数、条目数、收藏、屏蔽、抽取次数、采纳率、最常抽分类 |
| POST | `/internal/deploy` · `/internal/rollback`；GET `/internal/status` | 运维接口，需 `x-deploy-token` |

## 5. CI/CD 流水线

工作流：`.github/workflows/ci-cd.yml`，定义在 `main` 分支 push、PR 与手动触发时运行。

1. **verify（质量门禁）**：`npm ci` → `npm run lint` → `npm test`（39 条）→ `npm run build` → 打包 `release.tgz` 并上传 artifact。
2. **deploy（仅 main，needs: verify）**：下载 artifact → 校验 `DEPLOY_URL` / `DEPLOY_TOKEN` secrets → `POST $DEPLOY_URL/internal/deploy`（携带 `x-deploy-sha`）→ supervisor 启动新版本并等待其 `/health` 版本号匹配 → 再次从公网对 `/health` 做冒烟校验。
3. **失败阻断**：`verify` 任一步失败，`deploy` 不会执行；发布包不完整或新版本健康检查失败时 supervisor 不切流，旧版本继续服务。
4. **自动回滚**：`deploy` 阶段任何步骤失败（含冒烟校验超时），`if: failure()` 步骤调用 `/internal/rollback` 切回上一版本并输出当前健康状态。

仓库 Secrets：`DEPLOY_URL`（线上地址）、`DEPLOY_TOKEN`（与服务器 `.env` 中一致的部署令牌）。

## 6. 线上部署与回滚

- 部署手册：[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- 手工验收清单：[docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)

简要流程：服务器（Windows 本机）执行 `npm start` 启动 supervisor → 通过 Tunnelmole HTTPS 反向隧道暴露 HTTPS 入口 → 在 GitHub 仓库 Settings → Secrets 填写 `DEPLOY_URL`、`DEPLOY_TOKEN` → 向 `main` push 即自动发布。

回滚方式（任选其一）：
- 流水线内自动回滚（冒烟失败时触发）；
- 手动调用 `POST $DEPLOY_URL/internal/rollback`（`x-deploy-token` 头），回退到上一版本；
- 在 GitHub 上 Revert 触发重新走流水线发布。

## 7. 安全与运维

- 密码 `scrypt` 加盐哈希；会话令牌只存 SHA-256 摘要，Cookie `HttpOnly` + `SameSite=Lax`，HTTPS 下自动 `Secure`。
- 统一响应安全头：CSP（`default-src 'self'`）、`X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`，HTTPS 下加 HSTS。
- 静态资源目录白名单解析，阻断路径穿越与敏感文件访问（`/.env`、`/../package.json` 等均 404）。
- 登录 / 注册与附近搜索接口按 IP 限流；高德与 Photon 均失败时优先返回 24 小时内陈旧缓存并标记，无缓存才 502；`AMAP_KEY` 只存在服务器 `.env`，不会下发到前端或写入日志。
- 统一结构化 JSON 日志（不记录密码、Cookie 令牌、精确坐标），统一 404 / 500 页面与 API 错误体。
- 健康检查 `/health` 同时校验数据库可读，可直接用作可用性监控探针。
