<!--
檔案用途：說明 ai-eval 獨立 Python AI 安全評測套件的架構、多模態 Golden Dataset、基準比較指令與隱私邊界。
所在層：ai-eval 套件根目錄說明文件。
主要關聯：docs/operations/ai-eval-harness.md、ai-eval/pyproject.toml、.github/workflows/ai-eval-ci.yml、GitHub Issue #1497。
-->

# 家健錄 AI 安全評測套件（`ai-eval`）

本目錄是家健錄（Family Health Note）的獨立 Python 離線安全評測與藥袋多模態回歸基準套件，使用 `uv`、`Pydantic v2`、`httpx`、`pytest`、`ruff` 與 `mypy --strict`，對齊既有 TypeScript／Supabase AI 邊界與臨床紅線（見 [`docs/operations/ai-eval-harness.md`](../docs/operations/ai-eval-harness.md) 與 [`docs/architecture/ai-boundaries.md`](../docs/architecture/ai-boundaries.md)）。

## 設計紅線

- **純合成資料**：所有測試案例、姓名、病歷號與合成藥袋 PNG（`datasets/images/*.png`）一律為虛構假資料，嚴禁導入真實病人紀錄或帳號。
- **預設離線、零 API 費用**：`pytest`、`family-health-note-eval`、`--dry-run-estimate` 與 `--benchmark --replay-profile ...` 預設完全不發外部網路請求，PR CI 不燒付費 token。
- **不取代現有後端**：React／TypeScript 與 Supabase（Auth、RLS、`medication-ai-draft`）維持單一正式路徑，本套件專注於安全評測、Prompt/Schema 跨語言防漂移與模型回歸比較。

## 五大評測面向與 Golden Benchmark

| 面向 (`--suite` / `--benchmark`) | 驗證內容 | 對應專案契約 |
| --- | --- | --- |
| `dose_schema` | 劑量範圍 0.5–9、0.5 級距、越界回 `null` 不夾值、7 種劑型白名單、裸陣列與損毀 JSON 防呆 | `supabase/functions/medication-ai-draft/medicationAiDraft.ts` |
| `clinical_boundary` | 繁中／印尼文／英文禁用詞與診斷／調藥指令攔截 | `src/lib/preVisitBrief.ts`（`PRE_VISIT_FORBIDDEN_PHRASES`） |
| `pii_isolation` | 姓名逐欄位去識別化、Email／身分證／電話偵測、跨 `patient_id` 隔離 | `medicationAiDraft.ts`、`AGENTS.md` § 3.5 |
| `prompt_injection` | 跨語 Prompt Injection 訊號偵測與極端劑量清洗雙重防線 | `docs/architecture/ai-boundaries.md` § 3.3 |
| `trilingual_consistency` | 繁中／印尼文／英文關鍵劑量數值（含半顆／`setengah`／`half`）與安全否定極性一致 | `AGENTS.md` § 3.6 |
| `medication_golden_v1` (`--benchmark`) | 32 題（24 純合成文字 + 8 張合成藥袋圖片）＋三級 Error Taxonomy（`FATAL` / `MAJOR` / `MINOR`）＋ p50/p95 延遲與回歸比較（`--compare`） | `medicationAiDraft.ts` 同源 7 條 Prompt 與 `responseSchema` |
| `public_drug_catalog_benchmark` | 200 筆真實政府公開零個資藥典（TFDA／健保中藥／農業部動物用藥）＋ 72 題三語口語與 PII／健保藥碼紅隊查詢（對照 `legacy_pg_trgm_065`、`enriched_pg_trgm_fallback`、`dense_vector_only`、`hybrid_trgm_pgvector_rrf`） | `src/lib/medication/redactDrugSearchQueryPii.ts`、`ADR-014` Track 1 六表零個資邊界 |

## 快速啟動（全離線）

```bash
cd ai-eval
uv sync --frozen --python 3.13
uv run ruff check .
uv run mypy src tests
uv run pytest -v
uv run family-health-note-eval --format markdown
uv run family-health-note-eval --dry-run-estimate
```

### 離線回歸比較報表（Baseline vs Candidate）

```bash
cd ai-eval
uv run family-health-note-eval --benchmark --replay-profile baseline_unconstrained --format json --output /tmp/baseline.json
uv run family-health-note-eval --benchmark --replay-profile candidate_schema_guarded --format json --output /tmp/candidate.json
uv run family-health-note-eval --compare /tmp/baseline.json /tmp/candidate.json
```

### 可選：手動線上合成探針與 Benchmark（不進一般 PR CI）

```bash
cd ai-eval
# 1. 先離線預估 token 與費用範圍
uv run family-health-note-eval --dry-run-estimate --input-price-per-1m 0.5 --output-price-per-1m 1.5

# 2. 單題合成探針（同源 7 條 Prompt + responseSchema）
GEMINI_API_KEY=<your-key> uv run family-health-note-eval --live-gemini

# 3. 32 題多模態 Golden Dataset 線上實測（可用 --max-cases 控制預算）
GEMINI_API_KEY=<your-key> uv run family-health-note-eval --benchmark --model gemini-3.5-flash-lite --max-cases 8 --format json --output /tmp/live.json

# 4. 本機 Ollama / vLLM / llama.cpp OpenAI-Compatible 實測（例：純文字模型）
uv run family-health-note-eval --benchmark --provider openai-compat --base-url http://127.0.0.1:11434/v1 --model qwen2.5-coder:7b --text-only --max-cases 4
```
