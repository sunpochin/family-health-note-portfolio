<!--
檔案用途：公開作品集 README 原稿，讓訪客先看到產品、AI/Python 系統實力、合成畫面與閱讀入口。
所在層：scripts/portfolio；build.ts 將本檔複製到公開輸出根目錄。
主要關聯：scripts/portfolio/build.ts、docs/architecture/portfolio-walkthrough.md、docs/architecture/ai-native-engineering.md、docs/operations/portfolio-pipeline.md。
為什麼：長篇工程說明集中於導讀；本檔只使用公開輸出內的路徑，避免下次匯出覆蓋人工整理或引入私有連結。
-->

# 家健錄 Family Health Note

**A shared care notebook & AI-native care platform: quick daily records for caregivers, clear trends and visit preparation for families.**

Built with **TypeScript · Python 3.12+ · React 18 · FastAPI · Pydantic v2 · Supabase (PostgreSQL RLS) · Gemini Multimodal · uv / pytest / mypy (strict) · Bun / Playwright**, with Traditional Chinese, Indonesian and English interfaces.

> **Sanitized portfolio edition.** This is a curated source snapshot with fictional demo data. The local web Demo, offline Python AI evaluation suite (`ai-eval`), and stateless FastAPI voice sidecar (`python-sidecar`) run locally without private credentials; database migrations, operational Edge Functions, and native iOS/Android shells are omitted.

[Try the local Demo](#try-the-local-demo) · [AI Systems & Python](#ai-systems--python-engineering) · [Architecture](docs/architecture/overview.md) · [AI-Native Engineering](docs/architecture/ai-native-engineering.md) · [Engineering walkthrough](docs/architecture/portfolio-walkthrough.md)

<p align="center">
  <img src="public/pwa-screenshot-narrow-en.png" alt="English daily-care illustration with fictional demo readings" width="220">
  <img src="public/pwa-screenshot-narrow.png" alt="Traditional Chinese daily-care illustration with fictional demo readings" width="220">
</p>

*Illustrative screens generated from fixed fictional data. Run the Demo to explore the interactive app.*

## AI Systems & Python Engineering

1. **Multimodal LLM Integration with Hard Guardrails.** Production Gemini medication-bag extraction ([medicationAiDraft.ts](supabase/functions/medication-ai-draft/medicationAiDraft.ts)) enforces `0.5–9` step-`0.5` dose validation, dosage-form whitelisting, post-hoc patient-name redaction, `patient_id` round-trip binding, and static-allowlist failure logging (`45s` timeout, zero raw error-message leakage). See [AI boundaries](docs/architecture/ai-boundaries.md) and [AI-Native Engineering](docs/architecture/ai-native-engineering.md).
2. **Cross-Language AI Safety Evaluation (`ai-eval/`).** Offline-first Python 3.12+ harness (`uv`, `Pydantic v2`, `httpx`, `pytest`, `ruff`, `mypy --strict`) with a 32-case synthetic multimodal Golden Dataset and source-parsing parity tests (`test_source_parity.py`) that fail CI whenever Python prompt/schema/guardrails drift from TypeScript. See [ai-eval](ai-eval/README.md) and [Eval Harness Guide](docs/operations/ai-eval-harness.md).
3. **Stateless FastAPI Voice Sidecar (`python-sidecar/`).** Zero-DB-write FastAPI microservice (`human_review_required: true`, in-memory-only audio, shared trilingual Non-SaMD & prompt-injection guardrails) with live OpenAPI → TypeScript type parity (`test_openapi_parity.py`). See [python-sidecar](python-sidecar/README.md) and [Sidecar Design](docs/product/voice-care-python-sidecar.md).

### Verified 32-Case Synthetic Benchmark (`ai-eval`, Cloud vs Local VLM)

Measured on the 32-case synthetic medication Golden Dataset ([full report & M4 Pro throughput](ai-eval/benchmarks/2026-12-gemini-vs-local-vlm.md)):

| Model / Config | Passed | Fatal Rate | Major Rate | JSON Valid | Latency p50 / p95 | Total Tokens | Key Engineering Finding |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `gemini-4-hydrogen` (default) | 26/32 | 3.12% | 15.62% | 100.00% | 3174 / 5106 ms | 50,316 | Baseline (`17,716` thinking tokens) |
| `gemini-4-hydrogen` (`thinkingBudget=0`, `maxOutput=512`) | 21/32 | 0.00% | 34.38% | **75.00%** | 2571 / 3415 ms | 42,940 | Caught trap: thinking tokens count toward `512`, truncating 25% of JSON |
| `gemini-3.5-flash-lite` (`maxOutput=512`) | 18/32 | **0.00%** | 43.75% | **100.00%** | **709 / 1203 ms** | **20,366** | **-77.7% p50 latency, -59.5% tokens, 0% Fatal** (Prompt tuning next) |
| Local `qwen2.5vl:7b` (Ollama) | 16/32 | 31.25% | 31.25% | 100.00% | 2387 / 7777 ms | 20,999 | Quantified local 7B ceiling on mixed `zh`/`id` labels |

## What it helps people do

| For | Everyday task |
| --- | --- |
| Caregivers | Record vitals, medication and care events on a phone, in a familiar language |
| Family members | Follow trends, medication changes and upcoming care tasks for each patient |
| Clinic visits | Bring a structured summary of recorded facts and questions to discuss with the doctor |

The app organizes facts and questions; it does not diagnose or recommend medication changes.

## Three core product & security decisions

1. **Patient identity is a data boundary.** Health records, caches and drafts belong to an explicit `patient_id`; the full system enforces access through Supabase RLS. [Authorization design](docs/architecture/auth-and-rls.md) · [Data model](docs/architecture/data-model.md) · [ADR-014](docs/adr/014-ai-data-rag-and-on-device-boundaries.md)
2. **Saving a record and delivering a notification are separate outcomes.** Notification failures do not undo saved readings, and retry paths account for uncertain delivery and duplicate writes. [Vitals](docs/features/vitals.md) · [Notifications](docs/features/notifications.md)
3. **Care has to cross languages and handoffs.** Typed trilingual text and a rule-based pre-visit brief connect daily records to family review. [i18n checks](tests/unit/i18n.test.ts) · [Pre-visit brief](docs/features/pre-visit-brief.md)

## Try the local Demo & Verify Python AI Suites

Use the Bun version pinned in [.bun-version](.bun-version) and Python 3.12+ with `uv`:

```bash
# 1. Web Demo (fictional patients, browser storage, no Supabase needed)
bun install && bun run dev   # http://localhost:5100/demo

# 2. Python AI Safety Eval + TypeScript Source Parity (100% offline, $0 API cost)
(cd ai-eval && uv sync --frozen && uv run ruff check . && uv run mypy src tests && uv run pytest -v && uv run jiajian-eval --format markdown)

# 3. Stateless FastAPI Voice Sidecar + OpenAPI Parity
(cd python-sidecar && uv sync --frozen && uv run ruff check . && uv run mypy src tests && uv run pytest -v && uv run jiajian-voice-openapi --check)
```

**Backend limitation:** pointing the app at an empty Supabase project will not make the full system work. Migrations, database policies, RPCs and operational Edge Functions are omitted. The snapshot includes pure shared contracts and offline Python AI packages; backend design is documented under `docs/`.

## Choose a reading path

| Interested in | Start here |
| --- | --- |
| AI Systems, Eval & Cross-Language Parity | [AI-Native Engineering](docs/architecture/ai-native-engineering.md) · [ai-eval](ai-eval/README.md) · [python-sidecar](python-sidecar/README.md) · [VLM Benchmark](ai-eval/benchmarks/2026-12-gemini-vs-local-vlm.md) |
| System structure and tradeoffs | [Architecture overview](docs/architecture/overview.md) → [Engineering walkthrough](docs/architecture/portfolio-walkthrough.md) |
| Patient authorization & AI Data Boundaries | [Auth and RLS](docs/architecture/auth-and-rls.md) → [ADR-014](docs/adr/014-ai-data-rag-and-on-device-boundaries.md) |
| Product behavior | [Medical trajectory](docs/features/medical-trajectory.md) · [Pre-visit brief](docs/features/pre-visit-brief.md) |
| Implementation and checks | [Feature modules](src/features/) · [Data adapters and rules](src/lib/) · [Unit tests](tests/unit/) |

## 中文摘要

家健錄協助看護用手機記錄每日照護，讓家屬查看趨勢、整理藥單變更與回診問題。介面提供繁中、印尼文、英文；系統只整理事實與提問，不診斷、不建議調藥。

這份公開作品集包含去識別化的前端（React / TypeScript）、AI 安全評測套件（Python `ai-eval/`）、無狀態語音 FastAPI Sidecar（`python-sidecar/`）、線上 Gemini 藥袋草稿純邏輯與設計文件，可直接啟動本機 Demo 並離線驗證雙語言測試。完整後端 migration、維運腳本與原生專案未公開。

## Snapshot scope and development

An allowlist-based export pipeline replaces private identifiers and excludes operational files and private test dependencies. See the [walkthrough](docs/architecture/portfolio-walkthrough.md#snapshot-boundaries) for scope and validation limits.

```bash
bun run lint
bun run test:unit
bun run build
```

`test:unit` uses `bun test --isolate`. Other available scripts are listed in [package.json](package.json). Links in `CHANGELOG.md` may point to the private source repository; the file is retained for the app's release-notes page.

## License

MIT — see [LICENSE](LICENSE).
