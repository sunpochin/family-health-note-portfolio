<!--
檔案用途：說明家健錄在 AI-Native 工程治理、跨語言契約防漂移、線上 LLM 安全除錯與公開作品集淨化產線的系統設計。
所在層：docs/architecture；此路徑在公開匯出 allowlist 內，嚴禁寫入任何真實身分、私人帳號或內部機密。
主要關聯：ai-boundaries.md、ai-debugging-case-study.md、../adr/014-ai-data-rag-and-on-device-boundaries.md、../operations/ai-eval-harness.md、
         ../../ai-eval/benchmarks/2026-12-gemini-vs-local-vlm.md、../../ai-eval/benchmarks/2026-12-pgvector-hybrid-prefilter.md、
         ../../ai-eval/src/family_health_note_ai_eval/pgvector_benchmark.py、../../supabase/functions/medication-ai-draft/medicationAiDraft.ts。
-->

# AI-Native Systems & Python Engineering Architecture

這份文件整理家健錄（Family Health Note）在正式產品與獨立測試中落地 AI 能力時的系統架構與工程紀律：核心原則是 **「能用確定性程式與可審計規則解決的，絕不交給機率性模型；非得用模型的地方，必須用跨語言契約、病人隔離、成本上限與實測 Eval 關進安全籠子。」**

## 1. 四層 AI 技術選型邊界（Non-SaMD Discipline）

完整決策對照見 [`ai-boundaries.md`](./ai-boundaries.md) 與 [`ADR-014`](../adr/014-ai-data-rag-and-on-device-boundaries.md)：

| 層級 | 技術選型 | 代表實作 | 為什麼不用 LLM |
| --- | --- | --- | --- |
| **1. Deterministic Code** | 純函式、查表、SQL 邊界 | [`src/lib/careDueReminders.ts`](../../src/lib/careDueReminders.ts)、[`src/types/database/bpStandard.ts`](../../src/types/database/bpStandard.ts) | 血壓分級與到期日只有唯一正解，不能容忍機率漂移 |
| **2. Auditable Rules** | 可逐字測試的規則引擎 | [`src/lib/preVisitBrief.ts`](../../src/lib/preVisitBrief.ts)、[`src/lib/careAnomalySignals.ts`](../../src/lib/careAnomalySignals.ts) | 每個詞句受單元測試鎖死（禁診斷、禁自行調藥），且資料零外送 |
| **3. Bounded AI / Multimodal Draft** | Gemini Multimodal + 後置去識別化 + 人工確認草稿 | [`medicationAiDraft.ts`](../../supabase/functions/medication-ai-draft/medicationAiDraft.ts)、[`python-sidecar/`](../../python-sidecar/README.md) | 藥袋照片／口語混排結構化需要語意理解，但**永遠只能填草稿、綁定 `patient_id`** |
| **4. Explicit No-Go (SaMD Red Line)** | 明確禁止 | 診斷病因、因果推論、自動增減藥劑量、猜測裸藥成分 | 法規與病人安全不可跨越的紅線 |

## 2. TypeScript ↔ Python 跨語言契約防漂移

系統刻意採用 **Polyglot（TypeScript 主產品 + Python AI 評測與無狀態微服務）**，並透過自動化測試防止兩邊規格悄悄分叉：

1. **線上 Gemini 藥袋草稿 ↔ Python 安全評測（`ai-eval`）**：
   - 線上邊緣函式純邏輯 [`medicationAiDraft.ts`](../../supabase/functions/medication-ai-draft/medicationAiDraft.ts) 刻意不依賴 Deno 專屬 API，可直接被 Bun 與 Python 同時驗證。
   - [`ai-eval/tests/test_source_parity.py`](../../ai-eval/tests/test_source_parity.py) 直接解析 TypeScript 原始碼，鎖死 7 條 Prompt、OpenAPI `responseSchema`、劑量值域（`0.5–9`、級距 `0.5`、越界回 `null` 不夾值）、7 種劑型白名單、`DEFAULT_GEMINI_MODEL` 與 `PRE_VISIT_FORBIDDEN_PHRASES` 三語禁用詞。任一邊修改未同步，CI 立即失敗。
2. **FastAPI 語音草稿 Sidecar ↔ 前端 TypeScript 型別（`python-sidecar`）**：
   - [`python-sidecar/`](../../python-sidecar/README.md) 是無狀態 `FastAPI + Pydantic v2` 服務：零資料庫寫入權限（不含 Supabase client / service role）、音檔僅在記憶體處理（`≤ 10 MB`）、所有回應強制帶 `readonly human_review_required: true`。
   - [`test_openapi_parity.py`](../../python-sidecar/tests/test_openapi_parity.py) 在 CI 驗證 FastAPI 即時 OpenAPI Schema 與 [`src/lib/ai/voiceSidecarTypes.ts`](../../src/lib/ai/voiceSidecarTypes.ts) 逐字同步。
3. **公開零個資藥典檢索前 PII 遮蔽 ↔ Python Hybrid RRF 基準（`redactDrugSearchQueryPii.ts`）**：
   - [`redactDrugSearchQueryPii.ts`](../../src/lib/medication/redactDrugSearchQueryPii.ts) 在藥品搜尋送出前以零相依純函式移除已知顯示姓名、身分證／居留證（含官方 Modulo-10 加權驗證與台灣 10 碼健保藥碼防誤殺）、台印電話與信箱並限制 80 字上限，由 [`test_source_parity.py`](../../ai-eval/tests/test_source_parity.py) 與 [`public_drug_catalog_benchmark.py`](../../ai-eval/src/family_health_note_ai_eval/public_drug_catalog_benchmark.py) 鎖定跨語言一致性與 Recall/MRR/RRF 指標。

## 3. 真實除錯與成本守門案例

1. **靜態白名單錯誤碼與牆鐘逾時保護（`medicationAiDraft.ts`）**：
   - 設定 `GEMINI_TIMEOUT_MS = 45_000` 避免上游無回應撐滿 Edge Function 牆鐘上限回出無日誌 503。
   - 日誌只記錄 `classifyDraftFailureReason()` 抽出的固定白名單錯誤碼（例如 `gemini_timeout`、`gemini_http_429`），絕不直接記錄 `Error.message`——因為模型回傳壞掉 JSON 時，`SyntaxError.message` 會夾帶部分原始輸出，可能混入藥袋上的病人文字。
2. **跨病人遲到回應防護（三道防線）**：
   - 請求帶 `x-patient-id`、回應原樣帶回並在套用前以 `draftMatchesPatient()`（對應 Python `draft_matches_patient()`）驗證；切換病人時立即清空開啟中的草稿，避免慢速網路把 A 病人的藥單填進 B 病人表單。
3. **實測攔截 `thinkingBudget: 0` + `maxOutputTokens: 512` 截斷陷阱**：
   - 在 32 題合成 Golden Dataset 實測發現，`gemini-4-hydrogen` 即使傳入 `thinkingBudget: 0` 仍產生 10,238 thinking tokens 並佔用 `maxOutputTokens: 512` 配額，導致 **25%（8/32 題）JSON 截斷**；改評估預設零 thinking tokens 的 `gemini-3.5-flash-lite` 則維持 **Fatal 0%、JSON Valid 100%、p50 延遲 -77.7%、總 Token -59.5%**。完整數據見 [`2026-12-gemini-vs-local-vlm.md`](../../ai-eval/benchmarks/2026-12-gemini-vs-local-vlm.md)。
4. **去識別除錯脈絡與 `pgvector` 病人前置過濾基準**：
   - `#1436`–`#1445`（Edge Function 150 秒 503／`ctx.userClaims.sub` 恆為 `undefined`／`request.body.cancel()` 釋放）與 `#1513`–`#1537`（`thinkingBudget=0` 截斷與 `responseSchema` 欄位 `description` 收斂）的完整排查過程整理於 [`ai-debugging-case-study.md`](./ai-debugging-case-study.md)。
   - 純 Python 內嵌參數化 PostgreSQL `pgvector` HNSW + `tsvector` GIN 混合檢索基準位於 [`pgvector_benchmark.py`](../../ai-eval/src/family_health_note_ai_eval/pgvector_benchmark.py)，透過 `WHERE patient_id = %s` pre-filter 與 `set_config('hnsw.iterative_scan', %s, true)` 避免高頻雜訊病人造成的 Recall Starvation，離線 `--dry-run-sql` 狀態與本機 Docker 2 行重現指令見 [`2026-12-pgvector-hybrid-prefilter.md`](../../ai-eval/benchmarks/2026-12-pgvector-hybrid-prefilter.md)。

## 4. 公開作品集淨化產線（Security-First Allowlist Pipeline）

本公開快照由 [`scripts/portfolio/`](../../scripts/portfolio/allowlist.ts) 自動產生：
- **Default-Deny Allowlist**：僅明列路徑可進入公開輸出，預設拒絕所有遷移檔、金鑰設定、私有維運腳本與原生設定。
- **Fail-Closed 驗證**：缺少私有設定檔、掃描出現 `.csv`/`.sql`/真實 `.env*`、命中大小寫變體個資或任一語言測試（TypeScript `bun test --isolate` + Python `ruff` / `mypy --strict` / `pytest`）失敗時一律立即終止。
- **純高訊號匯出**：`ai-eval/` 只輸出實際可驗證的安全評測核心與多模態基準報告，排除尚未接線的純標準庫模擬實驗腳本，維持公開程式庫高訊噪比。
