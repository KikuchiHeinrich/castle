# 城堡联机服务

网页仍可由 GitHub Pages 提供。联机时，浏览器连接独立的 API 和 WebSocket 服务。游客和 Google 玩家可以创建 2–4 人房间，从匹配大厅直接入座，或使用六位房间码加入。

## 本地双人验证

安装 Node.js 22 或更新版本，然后在仓库根目录执行以下命令。

```sh
cd server
npm ci
npm test
npm run dev
```

另开一个终端，在仓库根目录启动网页服务器。

```sh
python3 -m http.server 8766 --bind 127.0.0.1
```

1. 打开 `http://localhost:8766/` 和 `http://127.0.0.1:8766/`。两个地址分别保存游客身份和房间设置。
2. 在两个页面打开「联机」，服务器地址均填 `http://localhost:8787`，各自用不同昵称登录。
3. 第一位玩家创建公开双人房间。第二位玩家在匹配大厅看到空位后直接加入。房间满员后从列表移除，两人准备后由房主开局。关闭公开选项后，可用房间码或邀请链接入座。
4. 当前玩家可以整备、出牌、开战或弃牌。关闭并重新打开页面，使用原来的身份和房间码重连。

默认持久化目录为 `server/.local`。重启服务后，房间和游客签名密钥沿用此目录中的数据。一个目录由一个本地服务进程使用。可用 `server/.env` 配置 `PORT`、`HOST`、`CASTLE_DATA_DIRECTORY`、`ALLOWED_ORIGINS`、`GOOGLE_CLIENT_ID`、`SESSION_SECRET`。自定义前端来源时，在 `ALLOWED_ORIGINS` 填逗号分隔的完整源，例如 `http://localhost:8766,http://127.0.0.1:8766`。

`npm test` 包含本地 HTTP/WebSocket 集成测试，需要可监听回环端口。`npm run worker:check` 编译 Cloudflare 部署包。`npm run worker:dev` 在本地 Workers 运行时启动同一房间逻辑，使用下面的环境设置。

## 部署到 Cloudflare

1. 在 `server/wrangler.toml` 设置生产前端的 `ALLOWED_ORIGINS`。当前配置是 `https://kikuchiheinrich.github.io`，源只填协议加域名。SQLite Durable Objects 用于房间与 Google 身份，可以在 Workers Free 中使用。 [Cloudflare Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)
2. 在 `server` 中用 `npx wrangler@4.169.0 login` 授权 Cloudflare。生成至少 32 字节的随机签名密钥，保存到 `SESSION_SECRET`。Cloudflare 可能会在第一次保存密钥时提示创建 Worker。私钥仅保存在 Worker Secret 中。 [Cloudflare Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
3. 运行 `npm run deploy`，记录输出的 HTTPS Worker 地址，将该地址填入网页「联机」的服务器地址。如果希望所有访客共用默认服务器，可在发布 GitHub Pages 前把该地址填入 `index.html` 中的 `CASTLE_MULTIPLAYER_URL`。

```sh
cd server
npm ci
npm run worker:check
npx wrangler@4.169.0 secret put SESSION_SECRET
npm run deploy
```

用 Wrangler 本地联调时，可以把本地开发值放入 `server/.dev.vars`，包括 `SESSION_SECRET` 和用于联调的 `ALLOWED_ORIGINS`。生产密钥或本地身份与房间文件均应留在部署环境。

## 可选 Google 登录

在 Google Auth Platform 创建类型为「Web application」的 OAuth 客户端。把访问游戏的源加入「Authorized JavaScript origins」，例如 `https://kikuchiheinrich.github.io`。本地验证时可加入 `http://localhost:8766`。将公开 Client ID 填入 `wrangler.toml` 中的 `GOOGLE_CLIENT_ID`，重新部署。Node 联调时同一配置可写入 `server/.env`。浏览器使用 Google Identity Services 的 JavaScript 回调，所需凭据为公开的 Client ID。Google 登录使用经过服务器校验的 ID Token 和一次性 nonce。 [Google Identity Services 准备指南](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)

Google 玩家使用同一账号重登可恢复身份和昵称。游客身份保存在当前浏览器，有效期 30 天。房间从当前对局开始保留该对局的座位昵称，玩家可在大厅重连时使用更新后的昵称。

## 重连和准备规则

- 匹配大厅只列出房主选择公开、至少有一人在线、尚未开局且有空位的房间。列表只发送房间码、已占座位数、容量和起始筹码。浏览器通过独立 WebSocket 接收列表更新，连接不可用时使用 HTTP 查询。点击入座时仍由房间服务核对最新状态。
- 至少两位已连接玩家准备后，房主可以开局。开始后，新玩家需要等到房主在对局结束时开新一局。
- 同一身份在同一房间保持一个连接，重连会接管原座位。房主主动离开会转交房主权限。若房主掉线且对局已结束，权限转交给在线玩家。
- 有其他玩家在线时，轮到掉线玩家操作会等待约 60 秒，然后自动弃牌。结算时仍有资格的掉线玩家会在约 60 秒后自动准备。在线玩家自行准备进入下一回合。全员离线时暂停自动操作，直至有人重连。
- 已淘汰玩家可离开房间，其他玩家照常进行。对局中离开的参赛者保留原座位，可从同一账号重连。
- 大厅掉线席位在两分钟后释放。最后一位玩家主动离开时关闭大厅，全员掉线的大厅两分钟后清理，连接中的大厅无活动约 30 分钟后清理，开局后的房间无活动约 12 小时后清理。

服务器按房间顺序处理操作，保存新状态后再广播。每位玩家只收到自己的手牌、公开牌以及规则允许显示的摊牌数据。连接使用 30 秒内有效的一次性房间凭证。
