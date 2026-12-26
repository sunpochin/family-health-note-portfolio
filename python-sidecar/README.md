<!--
檔案用途：說明 python-sidecar 獨立語音照護草稿服務的架構、API 端點、安全紅線與本機開發指令。
所在層：python-sidecar 套件根目錄說明文件。
主要關聯：docs/product/voice-care-python-sidecar.md、src/lib/ai/voiceSidecarTypes.ts、.github/workflows/python-sidecar-ci.yml。
-->

# 家健錄跨語語音照護 Python Sidecar（`python-sidecar`）

無狀態 `FastAPI` + `Pydantic v2` 微服務，負責將中文／印尼文／英文口語照護日誌或門診醫囑拆解成**待人工確認的結構化草稿**，並透過 OpenAPI 自動同步前端 TypeScript 型別（[`src/lib/ai/voiceSidecarTypes.ts`](../src/lib/ai/voiceSidecarTypes.ts)）。

完整隱私邊界與上線前 Stage-0 閘門見 [`docs/product/voice-care-python-sidecar.md`](../docs/product/voice-care-python-sidecar.md)。

## 核心安全不變量

- **零資料庫直寫能力**：不含 Supabase client 或 service role key。
- **強制人工確認**：所有回應皆含 `human_review_required: true`，絕不自動存檔或推送通知。
- **零音檔留存**：音檔僅於記憶體內驗證大小（≤ 10 MB）與 MIME 白名單，轉錄後立即釋放。
- **共用 `ai-eval` 安全護欄**：直接複用 `../ai-eval` 的非診斷禁語、Prompt Injection 與三語一致性檢查。

## API 端點與唯讀 MCP Server

- `GET /health`：健康檢查，並明確回報 `db_write_enabled: false`。
- `POST /v1/voice-care/parse-transcript`：解析多語文字逐字稿為多領域待確認草稿（預設離線確定性抽取，可選設 `VOICE_EXTRACTOR_MODE=openai_compat` 啟用結構化 LLM 並於超時／異常自動降級回確定性基線）。
- `POST /v1/voice-care/parse-audio`：接受音檔並交由可插拔 `SpeechToTextProvider` 轉錄後解析（預設 fail-closed 回傳 503，避免未授權外送音檔）。
- `uv run family-health-note-mcp`：啟動唯讀 FastMCP Server，暴露 `validate_medication_draft`、`audit_clinical_safety`、`parse_care_transcript` 三項工具（零 DB 寫入權限）。

## 本機開發與驗證

```bash
cd python-sidecar
uv sync --frozen
uv run ruff check .
uv run mypy src tests
uv run pytest -v
uv run family-health-note-voice-openapi --check
```
