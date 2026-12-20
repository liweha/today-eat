# AI_LOG.md · Vibe Coding 过程记录

> 项目：**今天吃什么（Today Eat）** —— 基于定位的 5km 附近美食随机决策 Web 应用
> 开发方式：AI 编程工具辅助（Vibe Coding），人工负责需求判断、审查、纠偏与验收
> 代码仓库：https://github.com/liweha/today-eat
> 线上地址：https://uo00vb-ip-120-230-78-237.tunnelmole.net

本文件记录 6 轮主要迭代：每轮包含「提示词 → AI 产出 → 审查/测试发现的问题 → 修正与证据」。其中第 3、4、5 轮都包含 **AI 出错后被测试 / 流水线真实捕获** 的记录。

---

## 第 1 轮：把一句话需求变成可验收的 spec

**提示词（节选）**

> 方向选「效率工具」：给有选择困难的学生和上班族做一个「今天吃什么」网页。要求：根据用户定位自动搜索附近 5km 的美食，随机抽取一个；也可以让用户自定义导入附近美食清单。请先不要写代码，先产出 spec.md：目标用户与痛点、核心功能（至少 3 个业务闭环 + 1 个亮点）、数据模型、接口契约、验收标准、不少于 6 个可验证小任务。

**AI 产出**
- `spec.md` v1.0：5 个核心功能（账号与数据隔离、附近 5km 实时搜索、随机抽一个、自定义清单与 CSV 导入、可视化抽签雷达）、SQLite 数据模型、完整接口表、8 个可验证任务与验收标准。
- 主动约束了非目标：不做外卖下单、不接地图瓦片（避免额外 Key）、不伪造候选数据。

**人工判断**
- 认可「零外部运行时依赖」路线（Node 22 内置 `node:http` / `node:sqlite` / `node:test`），部署和 CI 无需装依赖。
- 把「附近数据」从「AI 生成示例数据」纠正为**实时公开数据源**，避免触碰「用写死数据冒充真实功能」红线。
- 补充「种子数据幂等、演示账号、/health 携带 version」以便 CI 部署后校验版本。

---

## 第 2 轮：后端骨架与接口实现

**提示词（节选）**

> 按 spec.md 写后端：`src/utils.mjs`（AppError、校验、Haversine、CSV 解析）、`src/security.mjs`、`src/db.mjs`（建表、scrypt 哈希、会话、种子数据）、`src/app.mjs`（认证、清单、条目、导入导出、抽取、历史、统计、静态托管、错误页）。注意所有查询必须带 user_id 条件。

**AI 产出**
- 9 张表 / 会话摘要存储 / 演示账号 `demo` + 8 条示例美食 + 1 条历史；统一 `AppError` 错误体；按 IP 限流；安全响应头与 CSP。

**审查发现的问题（后续被测试捕获）**
- `handleDeleteList` 里写了 `throw badRequest('默认清单不能删除', 'DEFAULT_LIST')` —— 但 `app.mjs` 中既没有 `badRequest` 这个辅助函数，参数顺序也与项目约定不符 → 运行时抛 `ReferenceError` 返回 500 而非 400。
- 错误统一处理分支只把 `/api/` 前缀当 JSON 接口，`/health` 出错时会回退成 HTML 错误页，与契约不符。

**修正**
- 改为 `throw new AppError(400, 'DEFAULT_LIST', '默认清单不能删除')`；错误分支改为 `isApi = pathname.startsWith('/api/') || pathname === '/health'`。
- 由 `tests/lists.test.mjs`（默认清单不可删除 → 400）与 `tests/api.test.mjs` 回归验证。

---

## 第 3 轮：附近 5km 数据源选型（AI 方案被网络现实打回）

**提示词（节选）**

> 附近搜索优先用 OpenStreetMap 数据。先尝试 Overpass API 查 5km 内 restaurant/cafe/fast_food，如果不行就换方案；要求严格按球面距离过滤 ≤5000m，10 分钟缓存，上游失败时用 24 小时内的陈旧缓存兜底并标记 stale。

**AI 产出**
- 第一版按 Overpass QL 实现，但实测 `overpass-api.de` 返回 406 / 超时，镜像也大量 429。

**人工验证与修正**
- 用脚本对多个公开源做了连通性/覆盖率探测后，改用 **Photon（`photon.komoot.io`，OpenStreetMap 数据）**：按 `restaurant / cafe / 美食` 三组关键词 + 外接矩形查询，再在本地用 Haversine 严格过滤 ≤ 5000m，不信任 bbox 边角。
- 分类不直接信任上游标签：结合 `amenity` 与店名关键词映射为「火锅烧烤 / 咖啡甜品 / 面食粉面 / 中式正餐 / 快餐简餐 / 其他」，并写进 `tests/nearby.test.mjs`（14 个假 POI 中 4 个符合条件，其中 1 个在 5km 外、1 个非餐饮、1 个无名称均被过滤）。
- 缓存与降级也由测试断言：命中缓存不再请求上游；上游全挂且无缓存 → 502 `NEARBY_UPSTREAM`；有陈旧缓存 → 200 + `stale:true`。

---

## 第 4 轮：前端单页 + 自动化测试（AI 把测试预期写错，被真实业务规则纠正）

**提示词（节选）**

> 写原生 JS 单页前端（登录、附近抽签雷达、我的清单与批量导入、抽取记录、统计），并补齐 `node:test` 自动化测试，至少覆盖认证、清单、导入导出、附近搜索、抽取、安全 6 组。跑 `npm test` 直到全部通过。

**AI 产出**
- `public/` 完整单页 + `tests/` 6 个测试文件共 33 条用例。

**测试捕获到的 3 个问题**

1. **抽取池预期写错（业务规则理解偏差）**
   - 现象：`tests/pick.test.mjs` 断言附近模式 `candidateCount === 4`，实际返回 3。
   - 原因：演示账号默认清单里「川味小炒」被设为**已屏蔽**，抽取时 Business Rule 是「已屏蔽项不参与抽取」；AI 写测试时忘了这条自己实现的规则。同理排除「蜀大侠火锅」后应为 2 而非 3。
   - 判断：**业务规则是对的，测试预期错了**。修正测试断言，并保留「屏蔽项跳过」的显式用例（`附近模式尊重「已屏蔽」清单项`）。
2. **CSV BOM 断言方式错误**
   - 现象：`assert.ok(csv.text.startsWith('\uFEFF'))` 失败。
   - 原因：测试 helper 用 `TextDecoder` 解码时默认会剥离 BOM，导致文本层面看不到 `\uFEFF`。
   - 修正：helper 同时返回原始 `bytes`，改为断言字节序列以 `EF BB BF` 开头（真实对应「Excel 打开不乱码」）。
3. **测试发现命令在 Node 22 + Windows 失效**
   - 现象：`node --test tests/` 不发现用例。
   - 修正：`package.json` 的 test 脚本改为 `node --test "tests/*.test.mjs"`。

**最终结果**：`npm run lint` 通过；`npm test` 33/33 通过（本地与 GitHub Actions 一致）。

---

## 第 5 轮：蓝绿部署守护进程与 CI/CD（两次真实流水线失败与修复）

**提示词（节选）**

> 写 `src/supervisor.mjs`：单端口对外，蓝绿切换子进程，新版本 `/health` 版本号匹配才切流，失败保留旧版本；提供 `/internal/deploy`、`/internal/rollback`、`/internal/status`，用 `x-deploy-token` 鉴权。再写 GitHub Actions：push/PR 自动 lint、test、build；main 通过后打包上传到 `/internal/deploy`，再对公网 `/health` 冒烟；失败自动回滚。

**AI 产出**
- supervisor + `.github/workflows/ci-cd.yml`（`verify` → `deploy` → 冒烟 → `if: failure()` 自动回滚）+ 仓库 Secrets `DEPLOY_URL` / `DEPLOY_TOKEN`。

**真实翻车 A（run 50612713538，deploy 阶段失败）**
- 日志：`发布包解压失败: tar (child): Cannot connect to D: resolve failed`。
- 原因：supervisor 直接 `spawnSync('tar', [..., targetDir])`，在 Windows 上 PATH 里是 Git 自带的 GNU tar，它把 `D:/...` 当成了「远程主机:路径」。AI 默认按 Linux 思维写跨平台调用，没有考虑 Windows 盘符。
- 第一次修正：改成相对路径 + `cwd`。结果 **真实翻车 B（run 50619123452）**：`tar: ..\releases\\cc020...: Cannot open: No such file or directory`（相对路径被 MSYS 参数转换弄坏）。
- 最终修正：在 `win32` 上显式使用系统自带 bsdtar（`C:\Windows\System32\tar.exe`），Linux 仍用 `tar`。修复前用临时端口 3199 的 supervisor 实例本地实测了 deploy→rollback 全流程（`deadbeef` → 回滚 `bundled`）。
- 结果：run **50619500695** 成功，`deploy_succeeded`，公网 `/health` 版本号变为 `f74d9eb`。

> 说明：两次失败运行里 `失败自动回滚` 步骤都自动执行并返回成功；因为彼时尚未产生过成功发布（`previousSha` 为空），回滚接口返回 404 `NO_PREVIOUS_RELEASE`，旧版本 `bundled` 始终在提供服务，未发生线上中断。这也是「部署失败不切流、旧版本兜底」的真实证据。

---

## 第 6 轮：失败阻断、回滚演练与沉淀

**故意制造失败验证质量门禁**

- 提交 `2be2090`：`experiment(nearby): 尝试把附近半径放宽到 8km（验证测试能否拦截）`（把 `RADIUS_M` 从 5000 改成 8000）。
- 流水线 run **50619741760**：`verify` 在「自动化测试」步骤失败（`nearby.test.mjs` 断言 `radiusM === 5000`），后续构建/打包全部 skipped，`deploy` 作业整体 **skipped**，公网版本保持 `f74d9eb` 未变 → 失败被阻断发布。
- 提交 `878b615`：`git revert` 该实验提交，流水线 run **50619899597** 通过并自动部署，公网 `/health` 版本变为 `878b615`。

**真实回滚演练**

对线上 `POST /internal/rollback`（携带 `x-deploy-token`，不暴露在仓库中）：

| 阶段 | `/health` version | 说明 |
|------|-------------------|------|
| 回滚前 | `878b615` | 当前线上版本，`previousSha = f74d9eb` |
| 回滚 | 响应 `{"ok":true,"sha":"f74d9eb...","version":"f74d9eb","previousSha":"878b615..."}` | 698 ms 切回上一版本 |
| 回滚后 | `f74d9eb` | `/internal/status` 显示 `active.version=f74d9eb`、`previousSha=878b615` |

完整输出见 `../deliverables/rollback-drill.txt`。随后再次触发流水线（AI_LOG 文档提交）即重新部署最新版本，形成「发布 → 回滚 → 再发布」闭环。

---

## 第 7 轮：发布链路加固（同一 sha 重复发布 + 免费隧道域名轮换）

- **现象 1**：重跑（re-run）一次已成功过的部署作业时失败：`DEPLOY_FAILED: [safe-delete] 操作失败 ... releases/7936dfb...`。
  **原因**：`handleDeploy` 先 `fs.rmSync(targetDir)` 再解压；同一 sha 重跑时 `targetDir` 正是当前活动版本目录，被本机安全删除策略拦截。
  **修复**：提交 `8fb47f0`，当目标目录正在服务或已存在时改用 `releases/<sha>-<时间戳>` 独立目录，不删除活动版本。修复后 run **50621735502** 通过，线上版本 `8fb47f0`。
- **现象 2**：免费 localhost.run 隧道域名会周期性轮换（原 `622ce3c22e2f23` → `86c5e67adae74f`），轮换窗口内正在进行的流水线冒烟会失败并由「失败自动回滚」把线上切回上一版本（run **50620855786** 即为此类：部署本身成功、公网冒烟失败、回滚到 `1a829b4`）。
  **处理**：脚本 `refresh-url.sh` 自动探测新域名并同步更新 GitHub Secret `DEPLOY_URL`；冒烟失败自动回滚到上一版本这一保护机制也因此得到真实检验。

---

## 第 8 轮：真实用户反馈「我附近明明有很多餐馆，却显示 0 家」

- **现象**：用户定位在 `23.3865, 113.1496`（广州花都区秀全街道风神公社一带），页面显示「附近 5km 内没有检索到公开地图收录的餐饮」，但用户明确表示周边餐馆很多。
- **排查（没有直接改前端文案，而是先验证数据）**：
  1. 用相同 bbox 直接请求 Photon，`restaurant / cafe / 美食 / 餐厅 / 餐馆 / 小吃` 全部返回 0 条；
  2. 反向地理编码确认坐标位于花都区秀全街道；
  3. 把 bbox 放大到 ~20km 才查到第一家肯德基（约 10km 外）→ 结论：**OSM 在该区域 5km 内没有任何餐饮 POI**，不是距离公式、缓存或前端过滤的 bug；
  4. 同步确认直接抓高德网页接口会被风控（`FAIL_SYS_USER_VALIDATE`），不可作为稳定数据源。
- **修复**：
  - 后端新增高德地图 Web 服务数据源（`AMAP_KEY` 只放服务器 `.env`）：`place/around`，`types=050000`、`radius=5000`，两页并发合并；距离仍用 Haversine 重算，不信任上游 `distance`；`amap_` 前缀避免与 OSM id 冲突；Key 缺失 / 无效 / 超时 / 0 结果自动回退 Photon；缓存 key 升到 `v2:`；**空结果不写缓存**，并在提示里明确「是数据源未收录，不代表附近没有餐馆」。
  - 前端：显示真实来源与数据源名；0 结果提示条带「重新搜索」按钮；抽取结果来源不再写死 OpenStreetMap。
  - 测试：新增 `tests/amap.test.mjs`（6 条，mock 高德 + mock Photon），覆盖分类映射、分页合并、5km 过滤、地址清洗（`["[]"]`）、Key 无效回退、失败回退、双空不缓存、未配置 Key 不请求高德；总测试数 33 → **39 条**。
- **反思**：第 3 轮选型时已经知道「中国部分城市 OSM 覆盖稀疏」，但只用成都春熙路的数据做了验证，把「能用」误当成「够用」；真实用户坐标一测就暴露。教训是数据源选型必须用多区域（含非核心城区）样本验证覆盖率，并给不可控的公开源准备可配置的国内备源。

---

## 人工把关小结

| AI 擅长 | 人工必须把关 |
|---------|--------------|
| 快速产出 spec、接口、页面、测试骨架 | 是否用真实数据源而非写死数据；业务规则（屏蔽项不参与抽取）是否前后一致 |
| 按错误信息定位并给出修复 | Windows / Linux 环境差异（PATH 里的 tar、路径转换）需要在真实环境跑一遍才能暴露 |
| 生成 CI/CD 配置 | Secrets 必须由人工加密写入，`.env`、`data/`、`deploy token` 绝不能进仓库 |
| 补测试断言 | 区分「实现错了」还是「测试预期错了」；用失败提交验证门禁真的会拦 |
