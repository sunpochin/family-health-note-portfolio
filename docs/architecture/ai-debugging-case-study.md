<!--
檔案用途：整理兩則完全去識別化的家健錄真實 AI-Native 除錯交付案例，展示「假設 → 失敗驗證 → 觀測定位 → 根因修復 → 防呆鎖定」的工程流程。
所在層：docs/architecture；隨公開作品集 ALLOWLIST_DIRS 匯出，嚴禁寫入任何真實身分、私人帳號、金鑰或 operational identifier。
主要關聯：docs/architecture/ai-native-engineering.md、ai-eval/benchmarks/2026-12-gemini-vs-local-vlm.md、supabase/functions/medication-ai-draft/medicationAiDraft.ts、GitHub Issue #1436–#1445、#1513、#1533、#1540。
-->

# AI-Native 系統除錯交付案例（De-Identified Case Studies）

本文件收錄兩則家健錄（Family Health Note）在真實開發與評測過程中完成的去識別化除錯案例。所有帳號、藥袋影像與請求內容皆以合成識別碼或流程事件取代，不包含任何真實病人個資、email、token 或專案識別碼。

---

## 案例一：Edge Function 150 秒無日誌 `503`、牆鐘逾時與靜態錯誤白名單隔離（`#1436`–`#1445`）

### 1. 問題現象
藥袋辨識 Edge Function（`medication-ai-draft`）在線上環境呼叫時，偶發卡住約 **150 秒**後由 Gateway 回傳 `503 Service Unavailable`（`Content-Length: 0`），且函式日誌沒有輸出任何可定位卡點的錯誤訊息。

### 2. 假設與逐層驗證

| 階段 | 追蹤編號 | 工程假設 | 驗證動作與失敗訊號 |
| --- | --- | --- | --- |
| 第 1 輪 | `#1436`／PR `#1437` | 懷疑上游 Gemini API 掛住未回應，且 `GEMINI_MODEL` 放在 Secret 中只看得到 SHA256 digest，無法確認實際模型版本 | 在 `medicationAiDraft.ts` 顯式定義預設模型並加上 `GEMINI_TIMEOUT_MS = 45_000`（`AbortSignal.timeout(45_000)`），同時讓 `classifyDraftFailureReason()` 將 `TimeoutError` 歸類為 `gemini_timeout`。部署後實測**仍卡住超過 70 秒**，推翻「單純 Gemini 超時」假設。 |
| 第 2 輪 | `#1439`／PR `#1440` | 先保護照護者操作體驗，避免無盡等待 | 前端補齊兩階段進度提示、取消鈕與輪詢節流；仍需後端日誌定位真正卡住點。 |
| 第 3 輪 | `#1441`／PR `#1442` | 原本只在成功或 `catch` 時記錄日誌，無法區分哪個內部階段掛住 | 新增去識別化 `logStage(startedAt, stage, extra)`，先在 `auth_ok`、`entitlement_ok`、`photo_read`、`quota_logged`、`gemini_calling`、`gemini_ok` 輸出固定事件與 `elapsedMs`（不含任何病人或影像資料）。 |
| 第 4 輪 | `#1443`／PR `#1444` | 部署後仍看不到 `auth_ok`，代表請求在更早階段即已中斷 | 補齊全程階段日誌：`entry`（`withSupabase` 之外）→ `handler_enter` → `claims_ok` → `auth_ok` → `entitlement_ok` → `photo_read` → `quota_logged` → `gemini_calling` → `gemini_ok` → `patient_name_ok` → `quota_outcome_updated`。最終鎖定：**有 `handler_enter`，沒有 `claims_ok`！** |

### 3. 根因定位（`#1445`／PR `#1446`）
`@supabase/server@1.9.1` 的 `verifyUserJwt` 會將 JWT `sub` 映射為 **`ctx.userClaims.id`**（原始 `sub` 保留於 `ctx.jwtClaims.sub`），而 **`ctx.userClaims.sub` 恆為 `undefined`**。
因此 `medication-ai-draft` 與 `medication-ocr` 在 `handler_enter` 後立刻因 `!accountUserId` 進入提早回傳 `400` 分支，完全沒進 `care_access` 或 Gemini；同時因提早回傳時**沒有消費或取消 `POST` 上傳的圖片 `request.body`**，導致在 Edge Runtime 拖滿 **150 秒牆鐘上限**才回出 `503`。

### 4. 最終修正與防洩漏設計
1. **身分讀取相容與資源釋放**：兩支函式皆改讀 `(ctx.userClaims.id ?? ctx.jwtClaims?.sub) as string | undefined`，並在所有提早回傳 `4xx` 的分支執行 `void request.body?.cancel().catch(() => {})`。
2. **靜態白名單錯誤碼隔離（`classifyDraftFailureReason`）**：
   - 嚴禁把 `Error.message` 原文寫進日誌——當模型回傳損毀 JSON 時，`SyntaxError.message` 會夾帶部分原始回應片段，可能混入藥袋上的病人資訊。
   - 只輸出固定白名單代碼（如 `gemini_timeout`、`gemini_http_429`、`gemini_blocked_*`、`invalid_json`、`network_or_type_error`）。
3. **單元測試鎖死回歸**：更新 `medicationAiDraftFunction.test.ts` 與 `careAccessRpcIdentityBindingMigration.test.ts`，斷言不得再出現 `ctx.userClaims.sub`，並鎖住 `45_000 ms` 逾時上限與固定錯誤碼白名單。

---

## 案例二：`thinkingBudget=0` + `maxOutputTokens=512` 導致約 25% 結構化 JSON 截斷（`#1513` → `#1533`／`#1537`）

### 1. 問題與假設
在規劃降低藥袋辨識成本時，直覺假設是：對既有模型 `gemini-4-hydrogen` 加上 `thinkingConfig: { thinkingBudget: 0 }` 並壓低 `maxOutputTokens: 512`，就能大幅降低延遲與 token 費用，同時維持 JSON 結構完整度。

### 2. 實驗設計與意外發現（32 題純合成 Golden Dataset）
在調整正式線前，我們先用 `ai-eval/` 的 32 題純合成藥袋基準（24 題文字＋8 張合成藥袋圖片，詳見 [`2026-12-gemini-vs-local-vlm.md`](../../ai-eval/benchmarks/2026-12-gemini-vs-local-vlm.md)）跑雲端對照實測：

| 組別 / 模型設定 | Passed | Fatal | Major | Null Abstention | JSON Valid | Latency p50 / p95 (ms) | Thinking Tok | Total Tok |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 基線：`gemini-4-hydrogen`（預設） | 26/32 | 3.12% (1) | 15.62% (5) | 100.00% | 100.00% | 3173.9 / 5106.3 | 17,716 | 50,316 |
| 實驗組 2A：`gemini-4-hydrogen` + `thinkingBudget: 0` + `maxOutputTokens: 512` | 21/32 | 0.00% (0) | **34.38% (11)** | **50.00%** | **75.00%** | 2571.3 / 3415.2 | **10,238** | 42,940 |
| 實驗組 2B：`gemini-3.5-flash-lite` + `maxOutputTokens: 512`（無 `thinkingConfig`） | 18/32 | **0.00% (0)** | 43.75% (14) | **100.00%** | **100.00%** | **708.7 / 1202.7** | **0** | **20,366** |

### 3. 根因定位
1. `gemini-4-hydrogen` 即使傳入 `thinkingBudget: 0`，**仍強制輸出 `10,238` 個 thinking tokens**（僅較基線減少 `42.2%`）。
2. Gemini 的 `maxOutputTokens: 512` **會把 `thinkingTokens` 一併計入 512 上限**；結果在圖片解析度探針甚至出現 `thinking_tokens = 512`、`output_tokens = 0`，而 32 題中有 **8/32 題（25%）** 在思考階段撞滿上限導致 JSON 截斷（`invalid_json`），`JSON Valid` 由 `100%` 暴跌至 `75%`、`Null Abstention` 由 `100%` 跌至 `50%`。
3. 若未先跑離線／合成 Golden Dataset 就直接上線，約 1/4 藥袋掃描會直接失敗。

### 4. 最終修正與架構收斂（`#1533`／PR `#1537`）
1. **放棄對高思考模型硬切 `maxOutputTokens: 512`**，改評估預設零 thinking tokens 的 `gemini-3.5-flash-lite`。
2. **發現自由文字 Prompt 疊加規則的跨欄位干擾**：實驗 V4–V9 在自由文字 Prompt 擴充欄位負向規則時，調整 `strengthLabel` 會連帶影響 `brandName`／`genericName` 切分，使 `Major` 卡在 `15.62%–34.38%`。
3. **將欄位邊界移入 `responseSchema` 欄位 `description`（V10）**：維持原本 7 條核心安全 Prompt 不變，把欄位邊界直接綁定於 JSON Schema 解碼階段。兩次連續實測皆達成：
   - 通過率 `28/32 (87.50%)` 與 `30/32 (93.75%)`
   - `Fatal = 0.00%`、`PII Leak = 0.00%`、`Null Abstention = 100.00%`、`JSON Valid = 100.00%`
   - `Major = 6.25%–12.50%`（通過 `<= 15%` 門檻）
   - 計費 `prompt_tokens` 維持 `17,314`（`0` 額外開銷）、總 Token `20,401–20,486`（**-59.4%**）、`p50` 延遲 `656.83–662.82 ms`（**4.8× 加速**）
4. **跨語言契約同步**：以 `ai-eval/tests/test_source_parity.py` 直接解析 TypeScript `medicationAiDraft.ts` 原始碼，鎖死 `DEFAULT_GEMINI_MODEL`、7 條 Prompt 與 `responseSchema`（含各欄 `description`），防止後續改動漂移。

---

## 工程原則總結
- **可觀測性先於猜測**：沒有去識別化 stage log 與固定白名單錯誤碼，所有線上 503 排查都只會停在猜測。
- **評估先於參數最佳化**：沒有 32 題合成 Golden Dataset 與原始 JSON 檢查，`thinkingBudget=0` + `maxOutputTokens=512` 的 25% 截斷陷阱會直接流入正式環境。
- **安全性內建於結構**：用 `request.body.cancel()` 防資源掛住、用靜態錯誤碼防 PII 外洩、用 AST 與跨語言測試鎖死契約，讓每一次除錯結果沉澱成不會再犯的自動化護欄。
