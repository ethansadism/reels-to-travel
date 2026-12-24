# ReelsToTravel

朋友登入後勾選想去的地點、儲存投票，頁面即時顯示排名。每人一份投票，可以隨時回來改。

- 後端：`server.js`，Node 22 內建 `node:sqlite`，**零 npm 套件**。帳號、登入狀態、投票都存在 `data/app.db`。
- 前端：`public/index.html`（地點資料內嵌在檔案裡的 `var DATA = …`）。
- 註冊需要邀請碼（`INVITE_CODE`）；設 `REGISTRATION=closed` 則完全關閉註冊。管理者（`ADMIN_USERS`）登入後，底部有「管理成員」可以幫忘記密碼的朋友重設密碼。

## 讓 AI 助理排行程

行程有版本紀錄；開通 AI 金鑰後，助理可以直接讀、改行程。見 [docs/agent-api.md](docs/agent-api.md)。測試：`node --test test/*.test.js`。

## Muse 的 Google Sheet 同步

Muse 建好 Google Sheet（一個檔案多張工作表，每張＝一個投票頁）並分享給網站的服務帳號後，管理者在網站上按「匯入 Muse 的表格…」貼上連結，之後每小時自動同步。畫面上的彈出視窗有給 Muse 的提示詞（含欄位格式）。

- 設定服務帳號與金鑰：[docs/google-service-account.md](docs/google-service-account.md)（金鑰放 NAS 的 `data/google-sa.json`，不進 repo）
- 設計意圖與未來權限分級：[docs/intent.md](docs/intent.md)
- 「行程」頁：選投票頁 → 票數>0 的地點進候選池 → 所有登入者共同排第幾天、順序。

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
| GET | `/api/votes` | 登入者：開票結果 `{counts, voters}`（沒登入回 401） |
| PUT | `/api/votes` | `{placeIds: [...]}`，整份覆蓋自己的投票 |
| POST | `/api/password` | `{oldPassword, newPassword}` |
| GET | `/api/sheets/config` | 登入者：服務帳號 email（放進給 Muse 的提示詞） |
| GET | `/api/catalog` | 登入者：Sheet 匯入的投票頁與地點、同步狀態 |
| POST | `/api/sheets` | 管理者：`{url}` 加入 Sheet 並立即同步 |
| POST | `/api/sheets/remove` | 管理者：`{id}` 停用 Sheet（票保留） |
| POST | `/api/sync` | 登入者：立即同步（最短間隔 15 秒） |
| GET | `/api/plan` | 登入者或 AI 金鑰：行程 `{days, rev, startDate, defaultMode, items:[{placeId, day, pos, start, stay, memo}], legs, stops}` |
| POST | `/api/plan/move` | 登入者：`{placeId, day (null=候選池), index?}` |
| POST | `/api/plan/note` | 登入者：`{placeId, start?, stay?, memo?}`（沒寫的不動，null 清掉） |
| POST | `/api/plan/leg` | 登入者：`{from, to, mode, minutes, km, note}` 或 `{from, to, remove: true}`，兩站要相鄰 |
| POST | `/api/plan/estimate` | 登入者：`{from, to, mode?}` 估算兩站交通（呼叫 OSM 地址查詢與 Valhalla 路線（機車模式；OSRM 備援），標「估算」）；AI 金鑰不能用 |
| POST | `/api/plan/stop` | 登入者：新增（`{name, address?, kind, day}`）或修改（帶 `id`）自訂地點 |
| POST | `/api/plan/settings` | 登入者：`{startDate?, defaultMode?}` |
| POST | `/api/plan/days` | 登入者：`{days}` 設定天數（1–14） |
| GET | `/api/admin/users` | 管理者：成員列表 |
| POST | `/api/admin/reset-password` | 管理者：`{username, newPassword}` |
