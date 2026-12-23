<!--
檔案用途：規劃與界定「跨語語音照護日誌與診間醫囑拆解 Python Sidecar」的產品邊界、隱私威脅模型、與 #800／#1381 的分工、成本與上線前閘門。
所在層：docs/product；設計規格與 Stage-0 審查前置文件（前端尚未接線，須待明示同意升版與供應商拍板後才開放線上流量）。
主要關聯：python-sidecar/、src/lib/ai/voiceSidecarTypes.ts、ai-eval/、docs/architecture/ai-boundaries.md、
         docs/product/clinical-care-ops.md、issues #800、#1381、#1478、#1479。
-->

# 跨語語音照護日誌與診間醫囑拆解 Python Sidecar（#1479）

對應 issue：[#1479](https://github.com/sunpochin/family-health-note/issues/1479)（依賴 [#1478](https://github.com/sunpochin/family-health-note/issues/1478) `ai-eval/` 安全評測基線）

## 1. 為什麼要做與 #800／#1381 的邊界

家庭照護現場常發生兩個高摩擦時刻：(a) 看護手邊正忙著照顧長輩，沒空連開四個表單記錄血壓、進食、排便與頭暈；(b) 門診 5 分鐘醫師一口氣講完調藥與觀察重點，出了診間很難同時讓家屬、外籍看護與長輩各自看懂。

本模組**不重做**既有的兩條語音路徑，而是扮演下游結構化拆解引擎：

| 專案元件 | 負責範圍 | 不做的事 |
| --- | --- | --- |
| `#800` `VoiceInputDraft`／`useVoiceInput` | 血壓頁瀏覽器語音轉暫存文字、取消與病人切換釋放 | 不拆解多領域欄位、不呼叫後端 AI |
| `#1381` 語音交班 MVP | 30 秒生活觀察原文與翻譯草稿人工核對 | 不拆成血壓／飲食／排便／門診三版醫囑 |
| **`#1479` `python-sidecar/`（本文件）** | 獨立 FastAPI + Pydantic v2 無狀態 Sidecar：接收逐字稿或記憶體音檔 → 拆出多領域待確認草稿 ＋ 診間三版交接摘要 ＋ OpenAPI 同步 TS 型別 | **絕不直寫 Supabase 正式表、不保留原始音檔、不做醫療診斷** |

## 2. 不可破壞的安全與隱私紅線

1. **物理隔離資料庫寫入權**：`python-sidecar/` 不引入 Supabase client、不持有 `SUPABASE_SERVICE_ROLE_KEY`，在架構上不可能直接寫入任何正式健康表。
2. **Human-in-the-loop 強制欄位**：回傳模型固定帶 `human_review_required: true`（`Literal[True]`）；前端未來接線時必須由授權照護者逐項確認後，走既有 JWT ＋ `patient_id` RLS 寫入路徑。
3. **零長期音檔留存**：`/v1/voice-care/parse-audio` 僅於記憶體內驗證 MIME 白名單與 10 MB 上限，轉錄後立即釋放，不落盤、不存 Storage、不在日誌印出原文或音檔片段。
4. **共用 `ai-eval` 安全護欄**：直接依賴 `family-health-note-ai-eval` 執行三語非診斷禁語檢查（`PRE_VISIT_FORBIDDEN_PHRASES`）、Prompt Injection 偵測（含全形與中英混排邊界正規化）、三語一致性驗證與病人姓名／個資去識別化；一旦偵測到 Prompt Injection，在 `care_log` 與 `clinical_visit` 兩種模式下皆於抽取前 fail-closed 抑制所有臨床草稿與紅旗提醒，退回人工核對。
5. **否定語意、條件醫囑與異常防呆**：明確區分「沒有頭暈／tidak pusing／no dizziness」與對比轉折子句（如「沒有發燒卻有呼吸困難」）；「Denies poor appetite／沒有食慾不佳」等非否定成語受外部否定詞翻轉，而「沒胃口／tidak nafsu makan」維持症狀本意。「有排便」僅記為排便發生 (`color_flag="unknown"`)，須有明確正常描述且無矛盾才判定為 `normal`。緊鄰逗號的血壓與脈搏（如 `血壓 120/80，心跳 72`）可保留脈搏，多筆血壓一律加上警告，並拒收小數脈搏殘片（如 `77,5`）。飲食份量整段驗證後才輸出（支援 `1/2` 等無歧義分數、拒收 `100-200 ml` 等區間），同時保護印尼文小數逗號並排除藥水與拒食句誤入飲食草稿；超出生理常理或異常負號血壓（如 `900/500`、`BP −120/80`）一律拒收並回傳警告；不支援之分數／非每日頻率／超出 1–5 詞表的口語劑量（如 `six tablets`）／條件式或 PRN 用藥／分數劑量與不可剝半衝突／曖昧多段醫囑皆 fail-closed 退回中性人工核對提示，不產出定額服藥指示。容器建置（`Dockerfile` + `Dockerfile.dockerignore`）採顯式 `*.py` 與 `py.typed` 雙重白名單，防止 `__pycache__`、`.env*` 或本機測試音檔進入映像層。

## 3. 被否決的替代方案

| 被否決方案 | 為什麼不採用 |
| --- | --- |
| 把現有 Supabase Auth／RLS／CRUD 搬進 Python FastAPI | 多養一層授權與資料代理只會擴大攻擊面並破壞既有 RLS 單一真相來源。 |
| 由 Sidecar 持有 service role 直接寫入 `blood_pressure_records` 等表 | 違反 `docs/architecture/ai-boundaries.md` §3.3「AI 草稿永遠不自動寫入」紅線；若語音誤辨病人或數字將造成不可逆健康紀錄汙染。 |
| 把未經確認的語音草稿自動推送 Telegram／LINE 通知 | 語音辨識誤差會導致家屬收到假緊急警報（警報疲勞或恐慌）；通知必須維持「人類確認寫入正式紀錄後」才觸發。 |

## 4. 設計期合成工作負載成本預估與 Stage-0 核准清單（尚未開放線上流量）

本 PR 交付**完整可執行之 Python Sidecar、OpenAPI → TypeScript 純型別檔與自動化測試／CI**，刻意**不接上正式前端 UI**（Issue `#1479` 中需待 Stage-0 拍板之後續項目維持未勾選，不因本離線引擎 PR 而視為已完成上線）。

### 4.1 設計期成本與保留條件試算（以單一家庭照護節奏估算）

| 假設情境 | 每日用量（合成假設） | 月用量 | 預估月費與資料保留假設 |
| --- | --- | --- | --- |
| 外接 OpenAI Whisper API（`whisper-1` / `gpt-4o-mini-transcribe` 等級） | 60 則語音／日 × 平均 30 秒（30 分／日） | 約 900 分／月（\$0.006／分） | 約 **\$5.4／月**；須於啟用前確認 API Zero-Data-Retention／條款與 `/privacy` 揭露 |
| 自架 Faster-Whisper（CPU small 模型於獨立無狀態容器） | 同上 30 分／日（單執行緒 worker 池上限 8） | 900 分／月（約 15 CPU 小時推論） | 僅固定容器／VPS 算力配額（約 \$10–20／月），音檔不離開自控節點 |

### 4.2 串接前端前的 Stage-0 必要核准項目

- [ ] 選定 STT 供應商（自架 Faster-Whisper 或外部 Whisper API）、條款資料保留條件與每月成本上限／每日配額。
- [ ] 更新 `/privacy`、`HealthDataNoticePage` 與 `CURRENT_HEALTH_CONSENT_VERSION`（明示音訊外送處理者、零留存政策與拒絕時的手動輸入退路）。
- [ ] 設定 Sidecar 部署環境之網域、驗證中介層（驗證使用者 Supabase JWT，拒絕未認證流量）與嚴格 CORS 白名單。

## 5. 本機驗證指令

```bash
cd python-sidecar
uv sync --frozen
uv run ruff check .
uv run mypy src tests
uv run pytest -v
uv run family-health-note-voice-openapi --check
```
