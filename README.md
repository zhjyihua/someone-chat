# SomeoneChat — 匿名随机 1 对 1 聊天

免注册的真人匿名随机聊天网站，支持 English / 日本語 / 한국어 / 中文。
Node 单服务：静态托管 + WebSocket 匹配/中继 + 举报/封禁。唯一依赖 `ws`。

## 本地运行

```bash
npm install
ADMIN_TOKEN=换成你的管理员令牌 node server.js
# 打开 http://localhost:3000
```

跑集成测试（自动起服务器、模拟多用户匹配/聊天/举报/跨语言）：

```bash
npm test
```

## 环境变量

| 变量 | 说明 | 默认 |
|---|---|---|
| `PORT` | 监听端口 | 3000 |
| `ADMIN_TOKEN` | 管理员接口令牌；不设置则管理员接口禁用 | （空） |
| `CROSS_LANG_MS` | 等待多久后允许跨语言匹配（毫秒） | 20000 |

## 部署到 Render（免费）

1. 把本目录推到一个 GitHub 仓库。
2. 打开 render.com → New → Blueprint，选择该仓库（仓库根目录已有 `render.yaml`，会自动建好 Web Service）。
   或手动：New → Web Service → 选仓库 → Build Command 填 `npm install`，Start Command 填 `node server.js`，Health Check Path 填 `/healthz`。
3. 在 Environment 里加 `ADMIN_TOKEN`（自己设一个长随机字符串）。
4. 部署完成后访问 Render 给的 `https://<服务名>.onrender.com`。

注意：Render 免费实例闲置会休眠，首次访问要等约 30 秒冷启动；WebSocket 在 Render 上可正常工作。
`reports.jsonl` 写在实例本地磁盘，免费实例重启/重新部署后会丢失——正式运营请改接持久存储（如 Render Disk 或外部数据库）。

也可以用 Docker 部署到任意支持容器的平台（Fly.io、Railway、自有 VPS）：

```bash
docker build -t someonechat .
docker run -p 3000:3000 -e ADMIN_TOKEN=你的令牌 someonechat
```

## 管理员接口

```bash
# 查看举报列表（含被举报 IP 与最近 20 条消息）
curl "https://你的域名/admin/reports?token=你的令牌"

# 手动封禁 IP（hours 可选，默认 24）
curl -X POST "https://你的域名/admin/ban?token=你的令牌" \
  -H 'Content-Type: application/json' -d '{"ip":"1.2.3.4","hours":24}'
```

## 安全机制（已实现）

- 开始前 18+ 勾选确认（服务端二次校验，未勾选拒绝入队）
- 举报：立即结束聊天，保存最近 20 条消息 + 双方会话 ID + IP 到 `reports.jsonl`；同一 IP 累计 3 次举报自动封禁 24 小时
- 拉黑：拉黑后换人不再配到同一会话
- 联系方式过滤：手机号、长数字串、邮箱、URL、微信/QQ/Line/Telegram 等关键词在发送时拦截（不投递，发送方收到提醒）
- 限流：每连接每秒 ≤2 条、单条 ≤500 字、同 IP ≤3 个并发连接
- 消息不落盘：仅内存中继，会话结束即清除（举报时保存的 20 条除外）
- 在线人数为服务器真实连接数

## 上线前必读（运营责任）

匿名随机聊天是高风险品类：骚扰、性内容、未成年风险、诈骗引流都会出现。内置机制只是第一道防线，**正式公开运营前请务必**：

1. 安排人工审核：每天查看 `/admin/reports`，及时封禁违规 IP。
2. 确认你所在地区对这类服务的法律要求（实名、内容审核、日志留存、未成年保护等），必要时咨询律师；部分地区要求 ICP 备案等资质。
3. 考虑升级：更强的敏感词库、图片审核（本版无图片功能）、行为风控、举报工单系统。
4. 把 `reports.jsonl` 迁移到持久存储，并给管理员接口加访问日志。

本项目为技术演示与自用起点，不构成合规承诺。
