<!--
檔案用途：公開作品集 README 原稿，讓訪客先看到產品、AI/Python 系統實力、合成畫面與閱讀入口。
所在層：scripts/portfolio；build.ts 將本檔複製到公開輸出根目錄。
主要關聯：scripts/portfolio/build.ts、docs/architecture/portfolio-walkthrough.md、docs/architecture/ai-native-engineering.md、docs/operations/portfolio-pipeline.md。
為什麼：採單檔繁體中文在前、完整英文在後並附頂部頁內錨點跳轉（不拆兩檔），讓台灣面試官打開首頁即見中文、英文讀者一鍵跳到 #english；長篇工程說明集中於導讀，本檔只使用公開輸出內的路徑，避免下次匯出覆蓋人工整理或引入私有連結。
-->

# 家健錄 Family Health Note

[繁體中文](#繁體中文) · [English](#english)

<p align="center">
  <img src="public/pwa-screenshot-narrow.png" alt="繁體中文每日照護介面示意，使用虛構展示資料" width="220">
  <img src="public/pwa-screenshot-narrow-en.png" alt="English daily-care illustration with fictional demo readings" width="220">
</p>

*以上為固定虛構資料產生的介面示意；完整互動請啟動本機 Demo。 / Illustrative screens generated from fixed fictional data. Run the Demo to explore the interactive app.*

## 繁體中文

**共享照護筆記與 AI-Native 照護平台：讓看護好記錄、家屬看懂變化，回診時帶著整理好的事實與問題。**

核心技術棧：**TypeScript · Python 3.12+ · React 18 · FastAPI · FastMCP · Pydantic v2 · Supabase (PostgreSQL RLS) · Gemini Multimodal · uv / pytest / mypy (strict) · Bun / Playwright**，提供繁體中文、印尼文與英文介面。

> **淨化公開作品集版本（Sanitized portfolio edition）。** 本倉庫為使用虛構展示資料的精選原始碼快照。本機 Web Demo、離線 Python AI 安全評測套件（`ai-eval`）與無狀態 FastAPI 語音 Sidecar（`python-sidecar`）皆可在無私有憑證下於本機執行；資料庫 migration、維運型 Edge Functions 與 iOS／Android 原生專案未包含於公開快照。

[本機體驗 Demo](#本機體驗-demo-與離線驗證-python-ai-套件) · [AI 系統與 Python 工程](#ai-系統與-python-工程實作) · [系統架構](docs/architecture/overview.md) · [AI-Native 工程](docs/architecture/ai-native-engineering.md) · [工程導讀](docs/architecture/portfolio-walkthrough.md)

### AI 系統與 Python 工程實作

1. **具硬護欄的多模態 LLM、本機拍照預檢與個人基準線（已上線 / Production）。** 正式藥袋辨識模組（[medicationAiDraft.ts](supabase/functions/medication-ai-draft/medicationAiDraft.ts)）強制執行 `0.5–9`（間距 `0.5`）劑量驗證、劑型白名單、後置病人姓名去識別化、`patient_id` 往返綁定與靜態白名單失敗日誌（`45s` 逾時，零原始錯誤訊息外洩）；送出雲端前先由瀏覽器端 [medicationPhotoQuality.ts](src/lib/medication/medicationPhotoQuality.ts) 執行零增費、零資料外送的清晰度／光線／解析度預檢以節省配額；另有確定性統計的 28 照護日個人血壓基準線觀察（[personalBpBaseline.ts](src/lib/personalBpBaseline.ts)），受跨語言禁語守門保護。詳見 [AI 邊界](docs/architecture/ai-boundaries.md) 與 [AI-Native 工程](docs/architecture/ai-native-engineering.md)。
2. **跨語言 AI 安全評測（`ai-eval/`，CI 守門）。** 離線優先的 Python 3.12+ 評測套件（`uv`、`Pydantic v2`、`httpx`、`pytest`、`ruff`、`mypy --strict`），內含 32 題合成多模態 Golden Dataset（覆蓋半顆／總量陷阱／眼藥混淆／模糊棄權／中印混排／PII／注入攻擊等 8 類陷阱）、**OpenAI-Compatible 跨模型評測 Adapter**，以及原始碼解析一致性測試（`test_source_parity.py`），只要 Python 的 Prompt／Schema／護欄與 TypeScript 出現漂移即阻擋 CI。詳見 [ai-eval](ai-eval/README.md) 與 [評測套件指南](docs/operations/ai-eval-harness.md)。
3. **無狀態 FastAPI 語音 Sidecar 與唯讀 FastMCP Server（`python-sidecar/`，獨立原型、尚未接線正式 UI）。** 零資料庫寫入權限的 FastAPI 微服務（強制 `human_review_required: true`、音訊僅保留於記憶體、共用三語非醫療器材與 Prompt Injection 防護），支援**規則／LLM 雙軌抽取**（[llm_extractor.py](python-sidecar/src/family_health_note_voice_sidecar/llm_extractor.py)）與**唯讀 FastMCP Server**（[mcp_server.py](python-sidecar/src/family_health_note_voice_sidecar/mcp_server.py)），並透過 `test_openapi_parity.py` 驗證即時 OpenAPI → TypeScript 型別一致性；待 Stage-0 同意與供應商核准前刻意不承接正式前端流量。詳見 [python-sidecar](python-sidecar/README.md) 與 [Sidecar 設計](docs/product/voice-care-python-sidecar.md)。
4. **查詢前 PII 遮蔽、公開藥典 Hybrid RRF 與 `pgvector` 病人隔離基準（離線契約與基準驗證）。** 送出檢索前由零相依純函式 [redactDrugSearchQueryPii.ts](src/lib/medication/redactDrugSearchQueryPii.ts) 執行雙層 PII 遮蔽（含台灣身分證 Modulo-10 加權驗證與 10 碼健保藥碼防誤殺），搭配 **200 筆公開藥典目錄 Hybrid RRF 檢索基準**（[public_drug_catalog_benchmark.py](ai-eval/src/family_health_note_ai_eval/public_drug_catalog_benchmark.py)）及純 Python 參數化 `pgvector` 基準（[pgvector_benchmark.py](ai-eval/src/family_health_note_ai_eval/pgvector_benchmark.py)，磁碟零 `.sql`／`.csv` 檔），對照全域 HNSW 後置過濾（Recall Starvation）與 `WHERE patient_id = %s` 前置過濾 + `tsvector` GIN RRF（[基準現況與兩行 Docker 重現](ai-eval/benchmarks/2026-12-pgvector-hybrid-prefilter.md)），並附去識別除錯案例研究（[ai-debugging-case-study.md](docs/architecture/ai-debugging-case-study.md)）。

#### 已驗證 32 題合成基準測試（`ai-eval`，雲端 vs 地端 VLM）

實測於 32 題合成藥袋 Golden Dataset（[完整報告與 M4 Pro 吞吐數據](ai-eval/benchmarks/2026-12-gemini-vs-local-vlm.md)）：

| 模型 / 設定 | 通過數 | Fatal 率 | Major 率 | JSON 合法率 | 延遲 p50 / p95 | 總 Tokens | 核心工程發現 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `gemini-4-hydrogen`（預設） | 26/32 | 3.12% | 15.62% | 100.00% | 3174 / 5106 ms | 50,316 | 基線（含 `17,716` thinking tokens） |
| `gemini-4-hydrogen`（`thinkingBudget=0`, `maxOutput=512`） | 21/32 | 0.00% | 34.38% | **75.00%** | 2571 / 3415 ms | 42,940 | 抓出隱藏陷阱：thinking tokens 計入 `512` 上限，造成 25% JSON 被截斷 |
| `gemini-3.5-flash-lite`（`maxOutput=512`） | 18/32 | **0.00%** | 43.75% | **100.00%** | **709 / 1203 ms** | **20,366** | **p50 延遲 -77.7%、tokens -59.5%、0% Fatal**（下一步優化 Prompt） |
| 地端 `qwen2.5vl:7b`（Ollama） | 16/32 | 31.25% | 31.25% | 100.00% | 2387 / 7777 ms | 20,999 | 量化地端 7B 模型在中印混雜藥袋上的能力上限 |

### 解決什麼照護問題

| 對象 | 日常任務 |
| --- | --- |
| 看護 | 在手機上用熟悉的語言記錄生命徵象、用藥與照護事件 |
| 家屬 | 追蹤每位照護對象的趨勢、藥單變更與待辦照護任務 |
| 回診準備 | 帶著結構化的紀錄事實與待問問題與醫師討論 |

本系統只協助整理事實與提問，**不診斷、不建議調藥**。

### 三個核心產品與安全設計決策

1. **病人身分即資料邊界。** 所有健康紀錄、快取與草稿都歸屬於明確的 `patient_id`；完整系統透過 Supabase RLS 強制執行存取控制。[授權設計](docs/architecture/auth-and-rls.md) · [資料模型](docs/architecture/data-model.md) · [ADR-014](docs/adr/014-ai-data-rag-and-on-device-boundaries.md)
2. **保存紀錄與送出通知是兩個獨立結果。** 通知失敗不會撤銷已保存的量測數值，重試路徑也處理不確定送達與重複寫入問題。[生命徵象](docs/features/vitals.md) · [通知機制](docs/features/notifications.md)
3. **照護流程需要跨語言與交接。** 型別安全的三語文字與規則式就診前摘要，將每日紀錄串接到家屬檢視與回診溝通。[多語檢查](tests/unit/i18n.test.ts) · [就診前摘要](docs/features/pre-visit-brief.md)

### 本機體驗 Demo 與離線驗證 Python AI 套件

請使用 [.bun-version](.bun-version) 釘選的 Bun 版本，以及 Python 3.12+ 搭配 `uv`：

```bash
# 1. Web Demo（虛構病人、瀏覽器本機儲存，無須設定 Supabase）
bun install && bun run dev   # http://localhost:5100/demo

# 2. Python AI 安全評測 + TypeScript 原始碼一致性測試（100% 離線、零 API 費用）
(cd ai-eval && uv sync --frozen && uv run ruff check . && uv run mypy src tests && uv run pytest -v && uv run family-health-note-eval --format markdown)

# 3. 無狀態 FastAPI 語音 Sidecar + OpenAPI 一致性測試
(cd python-sidecar && uv sync --frozen && uv run ruff check . && uv run mypy src tests && uv run pytest -v && uv run family-health-note-voice-openapi --check)

# 4. 離線檢查 pgvector + tsvector 病人前置過濾 SQL 與 Recall Starvation（無須資料庫）
(cd ai-eval && uv run python -m family_health_note_ai_eval.pgvector_benchmark --dry-run-sql)
```

**後端範圍限制：** 將本應用指向空白 Supabase 專案無法直接運作完整系統。資料庫 migration、RLS policy、RPC 與維運型 Edge Functions 均未包含於公開快照；本快照提供純共用契約與離線 Python AI 套件，後端設計文件位於 `docs/`。

### 依興趣選擇閱讀入口

| 想了解的主題 | 推薦入口 |
| --- | --- |
| AI 系統、評測與跨語言一致性 | [AI-Native 工程](docs/architecture/ai-native-engineering.md) · [除錯案例研究](docs/architecture/ai-debugging-case-study.md) · [ai-eval](ai-eval/README.md) · [python-sidecar](python-sidecar/README.md) · [VLM 基準報告](ai-eval/benchmarks/2026-12-gemini-vs-local-vlm.md) · [pgvector 基準報告](ai-eval/benchmarks/2026-12-pgvector-hybrid-prefilter.md) |
| 系統架構與權衡取捨 | [架構總覽](docs/architecture/overview.md) → [工程導讀](docs/architecture/portfolio-walkthrough.md) |
| 病人授權與 AI 資料邊界 | [Auth 與 RLS](docs/architecture/auth-and-rls.md) → [ADR-014](docs/adr/014-ai-data-rag-and-on-device-boundaries.md) |
| 產品行為設計 | [醫療軌跡](docs/features/medical-trajectory.md) · [就診前摘要](docs/features/pre-visit-brief.md) |
| 實作程式碼與驗證 | [功能模組](src/features/) · [資料轉接與規則](src/lib/) · [單元測試](tests/unit/) |

### 公開快照範圍與開發驗證

公開匯出管線以白名單（allowlist）為基礎，會替換私有識別資訊並排除維運檔案與私有測試相依。快照範圍與驗證限制詳見 [工程導讀（snapshot boundaries）](docs/architecture/portfolio-walkthrough.md#snapshot-boundaries)。

```bash
bun run lint
bun run test:unit
bun run build
```

`test:unit` 使用 `bun test --isolate`，其餘可用腳本列於 [package.json](package.json)。`CHANGELOG.md` 內的連結可能指向私有原始碼倉庫；該檔案保留供 App 內版本更新說明頁使用。

### 授權條款

MIT — 見 [LICENSE](LICENSE)。

---

## English

**A shared care notebook & AI-native care platform: quick daily records for caregivers, clear trends and visit preparation for families.**

Built with **TypeScript · Python 3.12+ · React 18 · FastAPI · FastMCP · Pydantic v2 · Supabase (PostgreSQL RLS) · Gemini Multimodal · uv / pytest / mypy (strict) · Bun / Playwright**, with Traditional Chinese, Indonesian and English interfaces.

> **Sanitized portfolio edition.** This is a curated source snapshot with fictional demo data. The local web Demo, offline Python AI evaluation suite (`ai-eval`), and stateless FastAPI voice sidecar (`python-sidecar`) run locally without private credentials; database migrations, operational Edge Functions, and native iOS/Android shells are omitted.

[繁體中文](#繁體中文) · [Try the local Demo](#try-the-local-demo--verify-python-ai-suites) · [AI Systems & Python](#ai-systems--python-engineering) · [Architecture](docs/architecture/overview.md) · [AI-Native Engineering](docs/architecture/ai-native-engineering.md) · [Engineering walkthrough](docs/architecture/portfolio-walkthrough.md)

### AI Systems & Python Engineering

1. **Multimodal LLM Integration, Client Photo Preflight & Personal Baseline (Production).** Production Gemini medication-bag extraction ([medicationAiDraft.ts](supabase/functions/medication-ai-draft/medicationAiDraft.ts)) enforces `0.5–9` step-`0.5` dose validation, dosage-form whitelisting, post-hoc patient-name redaction, `patient_id` round-trip binding, and static-allowlist failure logging (`45s` timeout, zero raw error-message leakage). Before calling Gemini, browser-side [medicationPhotoQuality.ts](src/lib/medication/medicationPhotoQuality.ts) runs a zero-cost, zero-upload blur/lighting/resolution preflight to prevent wasted quota, paired with a deterministic 28-care-day personal BP baseline observer ([personalBpBaseline.ts](src/lib/personalBpBaseline.ts)) guarded against diagnostic phrasing. See [AI boundaries](docs/architecture/ai-boundaries.md) and [AI-Native Engineering](docs/architecture/ai-native-engineering.md).
2. **Cross-Language AI Safety Evaluation (`ai-eval/`, CI-Enforced).** Offline-first Python 3.12+ harness (`uv`, `Pydantic v2`, `httpx`, `pytest`, `ruff`, `mypy --strict`) with a 32-case synthetic multimodal Golden Dataset (8 safety categories including total-vs-single dose traps, blur abstention, mixed `zh`/`id` labels, PII redaction, and prompt injection), an **OpenAI-Compatible eval adapter** for cross-model comparison, and source-parsing parity tests (`test_source_parity.py`) that fail CI whenever Python prompt/schema/guardrails drift from TypeScript. See [ai-eval](ai-eval/README.md) and [Eval Harness Guide](docs/operations/ai-eval-harness.md).
3. **Stateless FastAPI Voice Sidecar & Read-Only FastMCP Server (`python-sidecar/`, Standalone Prototype — Not Wired to Production UI).** Zero-DB-write FastAPI microservice (`human_review_required: true`, in-memory-only audio, shared trilingual Non-SaMD & prompt-injection guardrails) featuring **rule + LLM dual-track extraction** ([llm_extractor.py](python-sidecar/src/family_health_note_voice_sidecar/llm_extractor.py)), a **read-only FastMCP server** ([mcp_server.py](python-sidecar/src/family_health_note_voice_sidecar/mcp_server.py)), and live OpenAPI → TypeScript type parity (`test_openapi_parity.py`); intentionally kept un-wired until Stage-0 consent & STT vendor approval. See [python-sidecar](python-sidecar/README.md) and [Sidecar Design](docs/product/voice-care-python-sidecar.md).
4. **Pre-Query PII Redaction, Drug Catalog Hybrid RRF & Patient-Scoped `pgvector` Benchmarks (Offline Contracts & Benchmarks).** Zero-dependency pre-query PII scrubber ([redactDrugSearchQueryPii.ts](src/lib/medication/redactDrugSearchQueryPii.ts), combining Taiwan ID Modulo-10 checksums to protect 10-digit NHI drug codes from false redaction), a **200-entry public drug catalog Hybrid RRF benchmark** ([public_drug_catalog_benchmark.py](ai-eval/src/family_health_note_ai_eval/public_drug_catalog_benchmark.py)), and a pure-Python parameterized `pgvector` harness ([pgvector_benchmark.py](ai-eval/src/family_health_note_ai_eval/pgvector_benchmark.py), zero `.sql`/`.csv` files on disk) comparing global HNSW post-filter Recall Starvation against `WHERE patient_id = %s` pre-filter + `tsvector` GIN RRF ([benchmark status & 2-line Docker repro](ai-eval/benchmarks/2026-12-pgvector-hybrid-prefilter.md)), paired with de-identified debugging studies ([ai-debugging-case-study.md](docs/architecture/ai-debugging-case-study.md)).

#### Verified 32-Case Synthetic Benchmark (`ai-eval`, Cloud vs Local VLM)

Measured on the 32-case synthetic medication Golden Dataset ([full report & M4 Pro throughput](ai-eval/benchmarks/2026-12-gemini-vs-local-vlm.md)):

| Model / Config | Passed | Fatal Rate | Major Rate | JSON Valid | Latency p50 / p95 | Total Tokens | Key Engineering Finding |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `gemini-4-hydrogen` (default) | 26/32 | 3.12% | 15.62% | 100.00% | 3174 / 5106 ms | 50,316 | Baseline (`17,716` thinking tokens) |
| `gemini-4-hydrogen` (`thinkingBudget=0`, `maxOutput=512`) | 21/32 | 0.00% | 34.38% | **75.00%** | 2571 / 3415 ms | 42,940 | Caught trap: thinking tokens count toward `512`, truncating 25% of JSON |
| `gemini-3.5-flash-lite` (`maxOutput=512`) | 18/32 | **0.00%** | 43.75% | **100.00%** | **709 / 1203 ms** | **20,366** | **-77.7% p50 latency, -59.5% tokens, 0% Fatal** (Prompt tuning next) |
| Local `qwen2.5vl:7b` (Ollama) | 16/32 | 31.25% | 31.25% | 100.00% | 2387 / 7777 ms | 20,999 | Quantified local 7B ceiling on mixed `zh`/`id` labels |

### What it helps people do

| For | Everyday task |
| --- | --- |
| Caregivers | Record vitals, medication and care events on a phone, in a familiar language |
| Family members | Follow trends, medication changes and upcoming care tasks for each patient |
| Clinic visits | Bring a structured summary of recorded facts and questions to discuss with the doctor |

The app organizes facts and questions; it does not diagnose or recommend medication changes.

### Three core product & security decisions

1. **Patient identity is a data boundary.** Health records, caches and drafts belong to an explicit `patient_id`; the full system enforces access through Supabase RLS. [Authorization design](docs/architecture/auth-and-rls.md) · [Data model](docs/architecture/data-model.md) · [ADR-014](docs/adr/014-ai-data-rag-and-on-device-boundaries.md)
2. **Saving a record and delivering a notification are separate outcomes.** Notification failures do not undo saved readings, and retry paths account for uncertain delivery and duplicate writes. [Vitals](docs/features/vitals.md) · [Notifications](docs/features/notifications.md)
3. **Care has to cross languages and handoffs.** Typed trilingual text and a rule-based pre-visit brief connect daily records to family review. [i18n checks](tests/unit/i18n.test.ts) · [Pre-visit brief](docs/features/pre-visit-brief.md)

### Try the local Demo & Verify Python AI Suites

Use the Bun version pinned in [.bun-version](.bun-version) and Python 3.12+ with `uv`:

```bash
# 1. Web Demo (fictional patients, browser storage, no Supabase needed)
bun install && bun run dev   # http://localhost:5100/demo

# 2. Python AI Safety Eval + TypeScript Source Parity (100% offline, $0 API cost)
(cd ai-eval && uv sync --frozen && uv run ruff check . && uv run mypy src tests && uv run pytest -v && uv run family-health-note-eval --format markdown)

# 3. Stateless FastAPI Voice Sidecar + OpenAPI Parity
(cd python-sidecar && uv sync --frozen && uv run ruff check . && uv run mypy src tests && uv run pytest -v && uv run family-health-note-voice-openapi --check)

# 4. Offline pgvector + tsvector Patient Pre-Filter SQL & Recall Starvation Check (no DB needed)
(cd ai-eval && uv run python -m family_health_note_ai_eval.pgvector_benchmark --dry-run-sql)
```

**Backend limitation:** pointing the app at an empty Supabase project will not make the full system work. Migrations, database policies, RPCs and operational Edge Functions are omitted. The snapshot includes pure shared contracts and offline Python AI packages; backend design is documented under `docs/`.

### Choose a reading path

| Interested in | Start here |
| --- | --- |
| AI Systems, Eval & Cross-Language Parity | [AI-Native Engineering](docs/architecture/ai-native-engineering.md) · [Debugging Case Studies](docs/architecture/ai-debugging-case-study.md) · [ai-eval](ai-eval/README.md) · [python-sidecar](python-sidecar/README.md) · [VLM Benchmark](ai-eval/benchmarks/2026-12-gemini-vs-local-vlm.md) · [pgvector Benchmark](ai-eval/benchmarks/2026-12-pgvector-hybrid-prefilter.md) |
| System structure and tradeoffs | [Architecture overview](docs/architecture/overview.md) → [Engineering walkthrough](docs/architecture/portfolio-walkthrough.md) |
| Patient authorization & AI Data Boundaries | [Auth and RLS](docs/architecture/auth-and-rls.md) → [ADR-014](docs/adr/014-ai-data-rag-and-on-device-boundaries.md) |
| Product behavior | [Medical trajectory](docs/features/medical-trajectory.md) · [Pre-visit brief](docs/features/pre-visit-brief.md) |
| Implementation and checks | [Feature modules](src/features/) · [Data adapters and rules](src/lib/) · [Unit tests](tests/unit/) |

### Snapshot scope and development

An allowlist-based export pipeline replaces private identifiers and excludes operational files and private test dependencies. See the [walkthrough](docs/architecture/portfolio-walkthrough.md#snapshot-boundaries) for scope and validation limits.

```bash
bun run lint
bun run test:unit
bun run build
```

`test:unit` uses `bun test --isolate`. Other available scripts are listed in [package.json](package.json). Links in `CHANGELOG.md` may point to the private source repository; the file is retained for the app's release-notes page.

### License

MIT — see [LICENSE](LICENSE).
