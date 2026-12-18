# 台南旅遊投票

朋友登入後勾選想去的地點、儲存投票，頁面即時顯示排名。每人一份投票，可以隨時回來改。

- 後端：`server.js`，Node 22 內建 `node:sqlite`，**零 npm 套件**。帳號、登入狀態、投票都存在 `data/app.db`。
- 前端：`public/index.html`（地點資料內嵌在檔案裡的 `var DATA = …`）。
- 註冊需要邀請碼（`INVITE_CODE`）；設 `REGISTRATION=closed` 則完全關閉註冊。管理者（`ADMIN_USERS`）登入後，底部有「管理成員」可以幫忘記密碼的朋友重設密碼。

## 在 NAS 上架起來

NAS 需要能跑 Docker Compose（Synology Container Manager、QNAP Container Station、Unraid、一般 Linux 都可以）。

```bash
git clone https://github.com/ethansadism/reels-to-travel.git
cd reels-to-travel
cp .env.example .env      # 改邀請碼、管理者帳號
```

### 方案 B：最快，5 分鐘有網址（不用動路由器）

```bash
docker compose --profile quick up -d --build
docker compose logs cloudflared | grep trycloudflare
```

會印出一個 `https://xxxx.trycloudflare.com` 網址，直接丟給朋友。缺點是容器重啟後網址會變。

### 方案 A：固定網址 `你的名字.duckdns.org`（自動 HTTPS）

1. 到 <https://www.duckdns.org> 用 Google 登入，新增一個子網域，記下 token，填進 `.env` 的 `DUCKDNS_SUBDOMAIN`、`DUCKDNS_TOKEN`。
2. 路由器把外部 **80、443** port 轉到 NAS 的 80、443（NAS 自己的管理頁面若佔用 80/443，請先改掉它的 port）。
3. 啟動：

   ```bash
   docker compose --profile duckdns up -d --build
   ```

   Caddy 會自動申請 Let's Encrypt 憑證，約 1 分鐘後就能用 `https://你的名字.duckdns.org` 開。

> 如果你的網路是電信商 CGNAT（拿不到公開 IP），方案 A 不會通，請用方案 B。

### 區網內測試

不管哪個方案，`http://NAS的IP:3000` 都能直接打開。

## 日常操作

| 要做的事 | 指令 |
| --- | --- |
| 更新網站（改了 `public/index.html` 或 `server.js`） | `git pull && docker compose --profile duckdns up -d --build` |
| 備份 | 複製 `data/app.db`（停機或直接複製都可以，SQLite WAL 模式） |
| 看紀錄 | `docker compose logs -f app` |
| 朋友忘記密碼 | 管理者登入後在瀏覽器網址列開 `/api/admin/users` 看帳號；重設密碼見下 |

重設密碼（管理者要先在瀏覽器登入，再從開發者工具 Console 執行）：

```js
fetch('/api/admin/reset-password',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'小明',newPassword:'1234'})}).then(r=>r.json()).then(console.log)
```

## 本機開發

```bash
INVITE_CODE=abc ADMIN_USERS=ethan node server.js   # 需要 Node 22.13 以上
# 開 http://localhost:3000
```

## API

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| GET | `/api/me` | 目前登入者與自己的投票 |
| POST | `/api/register` | `{username, password, displayName?, invite}` |
| POST | `/api/login` | `{username, password}` |
| POST | `/api/logout` | |
| GET | `/api/votes` | 開票結果 `{counts, voters}` |
| PUT | `/api/votes` | `{placeIds: [...]}`，整份覆蓋自己的投票 |
| POST | `/api/password` | `{oldPassword, newPassword}` |
| GET | `/api/admin/users` | 管理者：成員列表 |
| POST | `/api/admin/reset-password` | 管理者：`{username, newPassword}` |
