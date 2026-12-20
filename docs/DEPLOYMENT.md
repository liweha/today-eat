# 部署与回滚手册（DEPLOYMENT）

本文档说明如何把「今天吃什么」部署到公网、配置 GitHub Actions 自动发布，以及故障时的回滚 / 恢复方式。

## 1. 运行环境

- Node.js ≥ 22.5（使用内置 `node:sqlite`、`node:http`，无第三方运行时依赖）
- 一个可执行 `node` 的主机（本实训为 Windows 本机），以及一个能把本机端口暴露为 HTTPS 的隧道（本实训使用 Tunnelmole 反向隧道提供 HTTPS 入口）

## 2. 生产环境变量（服务器 `.env`，不入库）

```dotenv
PORT=3100               # supervisor 对外监听端口
HOST=127.0.0.1          # 仅本机回环监听，公网流量经 HTTPS 反向隧道进入
DATA_DIR=D:/path/to/data # SQLite 数据目录（放在仓库之外或 data/，已 gitignore）
DEPLOY_TOKEN=<64 位随机字符串>  # 与 GitHub Secret DEPLOY_TOKEN 一致
COOKIE_SECURE=auto
AMAP_KEY=<高德 Web 服务 Key>     # 推荐；为空时仅用 OSM Photon（中国大陆部分区域 POI 很稀）
```

生成令牌：`node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`。

## 3. 启动服务（蓝绿 supervisor）

```bash
npm run build            # 产出 dist/
npm start                # = node scripts/build.mjs && node src/supervisor.mjs
# 或：node src/supervisor.mjs
```

启动后日志出现 `supervisor_listening` 且 `deployEnabled: true`，本地 `curl http://127.0.0.1:3100/health` 返回 `{"status":"ok","version":"..."}`。
首次启动会以当前仓库（bundled）作为活动版本，幂等写入演示账号及示例数据。

守护进程行为：

- 子进程（`server.mjs`）异常退出 600ms 后自动重启；
- `DATA_DIR/current.json` 记录活动版本与上一版本，进程重启后优先恢复上次成功发布的版本；
- 数据文件（`app.db*`）与 `releases/<sha>/` 均在 `DATA_DIR`，升级不丢数据。

## 4. 暴露公网 HTTPS

主方案（Tunnelmole，免费隧道、子域随进程固定；`node_modules/tunnelmole` 仅作本机隧道客户端，不属于项目依赖）：

```bash
tmole 3100          # 或：node path/to/tunnelmole.js 3100
```

日志输出 `https://<随机前缀>-ip-<本机公网IP>.tunnelmole.net` 即线上地址，进程存活期间地址不变。地址变化后需同步更新仓库 Secret `DEPLOY_URL`。

备用方案一（localhost.run 免费 SSH 隧道，无需注册；免费域名约每 20 分钟轮换一次，仅适合临时演示）：

```bash
ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=4 \
    -R 80:127.0.0.1:3100 nokey@localhost.run
```

备用方案二（cloudflared Quick Tunnel；本机出口 IP 触发过 Cloudflare 429 限流时不可用）：

```bash
cloudflared tunnel --url http://127.0.0.1:3100 --no-autoupdate
```

## 5. 配置 GitHub Secrets

仓库 → Settings → Secrets and variables → Actions：

| Secret | 值 |
|--------|-----|
| `DEPLOY_URL` | 如 `https://xxxxxxxx.app.lhr.life`（末尾不带 `/`） |
| `DEPLOY_TOKEN` | 与服务器 `.env` 的 `DEPLOY_TOKEN` 相同 |

## 6. 自动发布流程

`main` 分支 push → `.github/workflows/ci-cd.yml`：

1. `verify`：`npm ci` → `npm run lint` → `npm test` → `npm run build` → 打包 `release.tgz`；
2. `deploy`：`POST $DEPLOY_URL/internal/deploy`（`x-deploy-token`、`x-deploy-sha=<commit sha>`、body 为 tar.gz）；
3. supervisor 将发布包解压至 `DATA_DIR/releases/<sha>/`，启动子进程并等待其 `/health` 返回 `version == sha[0:7]`，通过后切流并优雅关闭旧进程；
4. 流水线再次访问公网 `/health` 做冒烟校验，确认线上版本等于本次提交号。

任意步骤失败：

- `verify` 失败 → `deploy` 不执行（门禁阻断）；
- 新版本启动 / 健康检查失败 → supervisor 不切流，旧版本继续服务，`/internal/deploy` 返回 502；
- 冒烟失败 → 工作流执行「失败自动回滚」步骤调用 `/internal/rollback`。

## 7. 手动操作与回滚

```bash
# 当前活动版本、上一版本与部署时间
curl -sS -H "x-deploy-token: $TOKEN" "$DEPLOY_URL/internal/status"

# 回滚到上一版本
curl -sS -X POST "$DEPLOY_URL/internal/rollback" \
  -H "x-deploy-token: $TOKEN" -H "Content-Type: application/json" -d '{}'

# 回滚到指定历史版本
curl -sS -X POST "$DEPLOY_URL/internal/rollback" \
  -H "x-deploy-token: $TOKEN" -H "Content-Type: application/json" -d '{"sha":"<完整或前 7 位 sha>"}'

# 回滚后校验
curl -sS "$DEPLOY_URL/health"
```

其他恢复手段：

- **代码回退**：GitHub 上对问题提交执行 Revert，推送后流水线重新构建并部署回健康版本；
- **进程恢复**：supervisor 退出后重新 `npm start`，会自动加载 `current.json` 记录的上次版本与同一 `DATA_DIR`；
- **隧道恢复**：重新执行第 4 步命令，把新地址写入 `DEPLOY_URL` secret；
- **数据备份**：停止写入后复制 `DATA_DIR/app.db*`（WAL 模式需连同 `-wal`、`-shm`）即可。

## 8. 故障排查

| 现象 | 排查 |
|------|------|
| `/internal/deploy` 返回 503 `DEPLOY_DISABLED` | 服务器 `.env` 未配置 `DEPLOY_TOKEN` 或 supervisor 未重启 |
| 返回 401 `BAD_DEPLOY_TOKEN` | GitHub Secret 与服务器 `.env` 不一致 |
| 返回 502 `DEPLOY_FAILED` | 查看 supervisor 日志中 `deploy_failed` 的 `message`（多为包结构不对或新版本启动失败） |
| 部署返回 200 但冒烟仍为旧版本 | 检查 `DEPLOY_URL` 是否指向当前隧道域名；`/internal/status` 的 `active.sha` 是否更新 |
| 附近搜索返回 502 `NEARBY_UPSTREAM` | 高德与 Photon 均不可达且无 24h 内缓存；检查 .env 中 AMAP_KEY 是否有效、服务器外网是否正常，稍后重试 |
| 附近结果为 0 但用户说附近有餐馆 | 先看响应 `source`：若为 Photon（OSM），说明该区域 OSM 未收录餐饮；在 `.env` 配置 `AMAP_KEY` 后重启并刷新；空结果不缓存，点「重新搜索」即可重新请求 |
| 页面 502 `UPSTREAM_UNAVAILABLE` | supervisor 正在切换版本或子进程重启中，数秒后自动恢复 |
