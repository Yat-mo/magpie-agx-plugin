# AGX · Gemini Web（magpie-agx-plugin）

Magpie 原生外掛：把你已登入嘅 **Gemini 網頁版**（經 Dia 瀏覽器）接到 Magpie 與 Alma，公開成 OpenAI Responses／Chat Completions／Anthropic Messages 相容嘅模型，唔使 API key。

> English: a dependency-free Bun/JS Magpie plugin that bridges your Dia-signed-in Gemini Web session (`/agent` or `/app`) into Magpie/Alma as `agx/gemini-4-*` models, with streaming thoughts and tool calling. An optional cookie bridge shares the same login with the Python `agx` task runtime.

## 做乜

- **模型**：按帳號即時清單（`otAQ7b`）公開 `agx/gemini-4-carbon`、`agx/gemini-4-neon`、`agx/gemini-4-hydrogen`、`agx/gemini-auto`；純文字、串流思考（`reasoning_content`／`reasoning_summary_text`）、工具呼叫（`tool_calls`／`function_call`／`tool_use`）。
- **帳號**：Dia Personal 有多個 Google 槽位時，自動揀最高等級（Ultra）並鎖定 `authuser`（例如 `/u/8`）。
- **通道**：帳號支援就行 `/agent`（FEATURE_MODE_REMY），否則退回普通網頁對話 `/app`。
- **工具參數還原**：Gemini 網頁會把裸網址渲染成 `[https://x/](https://x/)`，模型自己避唔到；插件把工具參數入面呢種自動連結還原做裸網址（`url`、`curl` 指令等），模型刻意寫嘅 `[標籤](網址)` 會原樣保留。
- **Cookie 橋（可選）**：把同一個登入寫去 Python `agx` 讀嘅 `cookie.txt`，等 Alma 嘅 `agx` MCP 工具（`agx_task_start`、`agx_task_status`…）用同一個帳號派後台任務。

## 安裝與註冊

- 本機路徑註冊喺 `~/.config/magpie/plugins.json`，Magpie 熱重載託管，唔使另開服務。
- 依賴：Bun 或 Node ≥ 22；冇第三方套件（只用 `node:*` 內建模組）。
- 入口：`index.mjs`（`AgxGeminiWebPlugin`）；`opencode.mjs` 係 OpenCode 相容出口。

## 登入

1. **一鍵（Dia Personal）**：外掛會由本機 Dia 讀 `.google.com` cookie 並解密（macOS 鑰匙串會彈視窗，撳「允許」；唔好揀「永遠允許」），然後同步頁面參數、找出可用模型。
2. **手動**：貼 `__Secure-1PSID=…` Cookie 或者瀏覽器「Copy as cURL」。
3. Cookie 過期（1061／401）時可自動由 Dia 重讀一次（見 `auto_refresh_dia`）。

## 設定

| 鍵 | 預設 | 說明 |
| --- | --- | --- |
| `auto_refresh_dia` | `true` | Cookie 過期時由 Dia Personal 重讀一次（會彈鑰匙串）。 |
| `stream_thoughts` | `true` | 把 Gemini 思考摘要轉成 reasoning 串流。 |
| `default_max_effort` | `false` | 呼叫方冇指定強度時預設 Deep Think（max）。 |
| `agent_mode` | `true` | 用 `/agent` 通道；關閉則強制 `/app`。 |
| `expose_effort_aliases` | `false` | 額外公開 `-max`／`-xhigh` 模型別名。 |
| `agx_cookie_bridge` | `true` | 每次刷新／匯入後把 cookie 寫去 agx 嘅 cookie 檔（0600）。 |
| `agx_cookie_bridge_path` | 空 | 覆寫寫入位置；留空＝`~/.config/agx/cookie.txt`（跟 `$AGX_HOME`／`$XDG_CONFIG_HOME`）。 |
| `authuser` | 空 | 優先鎖定嘅帳號 slot（`/u/N`，例如 `"8"`）；留空＝自動探索。冇 UI 掣，要寫入 `~/.config/magpie/plugins.json` 該插件條目嘅 `options`（例 `"options": {"authuser": "8"}`），Magpie 會熱重載。 |

**配額輪替**：同一個 cookie 罐入面可以有多個 Google 帳號，Gemini Web 嘅 code=8（Resource exhausted）係**計喺單一 `/u/N` slot**，唔係成個登入態。插件收到 code=8 而且未輸出過任何字時，會把該 slot 標入 30 分鐘冷靜期（只在記憶體，重啟即清），跳過佢重新探索並用下一個健康帳號重試一次；log 會記一行 `[agx] quota code=8 on /u/6; cooling 30 min, rotated to /u/8`。冷靜期內嘅請求直接用健康帳號，冷靜期過後優先返回 pin 嘅 slot。冷靜期以 `rpc_prefix`（頁面 `eptZe`，即實際會打嘅 slot）為準，`authuser` 只作後備。全部 slot 都在冷靜期時先會回 429。

## Cookie 橋：畀 Python agx 任務執行時使用

- 外掛喺三個時機寫入：由 Dia 刷新後、手動匯入後、對話中同步更新後。
- 一次性手動同步：`bun run bridge-cookies`（只會輸出狀態同路徑，唔會輸出 cookie）。
- Python agx 第一次要同步頁面狀態，並綁定同一個槽位：
  ```bash
  cd ../agx-main
  /opt/homebrew/bin/python3.12 src/__main__.py config set auth.authuser 8
  /opt/homebrew/bin/python3.12 src/__main__.py sync
  ```
- 之後 Alma 經 MCP `agx` 派工（`agx_task_start` …）就會用呢個登入。

## 測試

```bash
bun test
```

## 私隱

- Cookie、token 同頁面動態參數唔會寫入 log、工具輸出或任何 0600 以外嘅檔案。
- 外掛只向 `gemini.google.com` 及其 Google 靜態資源發請求；對話內容會經 Gemini 網頁版送到 Google，按 Google 自己嘅私隱政策處理。

## 授權

MIT（見 `package.json`）。
