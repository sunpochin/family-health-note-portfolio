<!--
檔案用途：記錄 pgvector HNSW + tsvector GIN 與 patient_id pre-filter 基準腳本的離線 --dry-run-sql 驗證結果與本機 Docker 重現步驟。
所在層：ai-eval/benchmarks；純合成基準紀錄，絕不捏造未執行之資料庫延遲或 buffer 數字。
主要關聯：ai-eval/src/family_health_note_ai_eval/pgvector_benchmark.py、ai-eval/tests/test_pgvector_benchmark.py、GitHub Issue #1540。
-->

# `pgvector` HNSW + `tsvector` GIN 與 `patient_id` Pre-Filter 基準（2026-12）

> **誠實執行狀態聲明**：執行本次 Phase C（Issue #1540）的環境中 **Docker daemon 未啟動**（`docker info` 無法連線），因此本報告**未執行真實 PostgreSQL 容器查詢**，亦**不填入任何推測或模擬的 `Execution Time`、`Planning Time` 或 `Shared Hit/Read Blocks` 數值**。下方僅記錄已實跑驗證的 `--dry-run-sql` 離線檢查結果，並附上 2 行本機 Docker 重現指令。

## 1. 設計重點與安全紅線

1. **零 `.sql`／`.csv` 檔（遵守 `scripts/portfolio/checkLogic.ts`）**：所有 PostgreSQL DDL 與查詢語句皆以靜態參數化字串常數內嵌於 [`pgvector_benchmark.py`](../src/family_health_note_ai_eval/pgvector_benchmark.py)，並由 [`test_pgvector_benchmark.py`](../tests/test_pgvector_benchmark.py) 以 AST 斷言禁用 f-string／`.format()`／字串拼接。
2. **Transaction-local 參數化設定**：PostgreSQL 的 `SET LOCAL` 不支援 extended query 綁定參數，實作改以 `SELECT set_config('hnsw.ef_search', %s, true)` 與 `SELECT set_config('hnsw.iterative_scan', %s, true)`（效果等同 `SET LOCAL hnsw.iterative_scan = strict_order`），並偵測 `pg_extension.extversion >= 0.8.0` 才啟用 `iterative_scan`，相容 `pgvector 0.7.x` 與 `0.8.x`。
3. **避免 `EXPLAIN` buffer 指標灌水**：PostgreSQL `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` 的父節點 `Shared Hit Blocks`／`Shared Read Blocks` 已含子節點累計值，解析器只取根節點 `Plan`，不遞迴相加。
4. **中文與合成藥名檢索設定**：`search_tsv` 使用 `to_tsvector('simple', ...)` 搭配空白切詞與 `plainto_tsquery('simple', %s)`，避免英文 snowball stemmer 誤切繁體中文與合成藥品代碼；正式環境若需無空白中文斷詞，應再評估 `pg_trgm` 或 `pgroonga`。

## 2. 離線 `--dry-run-sql` 驗證結果

執行指令：

```bash
cd ai-eval
uv run python -m family_health_note_ai_eval.pgvector_benchmark --dry-run-sql --format json
```

已驗證輸出摘要（純離線幾何與 SQL 契約檢查，`live_db_executed: false`）：

| 檢核項目 | 實跑結果 | 說明 |
| --- | --- | --- |
| 合成語料規模 | `2,012` 筆（雜訊 `2,000` + 目標病人 `patient-target-01` 僅 `12` 筆） | 固定隨機種子 `202612`，向量維度 `16`，完全不含真實個資 |
| `post_filter_global_topk` 離線幾何 `recall@5` | **`0.00%`** | 模擬高頻雜訊病人向量貼近查詢時，全域 Top-5 全數被雜訊佔滿，目標病人出現 Recall Starvation |
| `pre_filter` 精確集合 `recall@5` | **`100.00%`** | `WHERE patient_id = %s` 先行鎖定病人範圍（實機應搭配 `hnsw.iterative_scan = strict_order`） |
| 實機 PostgreSQL `Execution Time` / `Planning Time` | **未執行（Docker 未啟動）** | 絕不捏造延遲數字 |
| 實機 `Shared Hit / Read Blocks` 與掃描節點 | **未執行（Docker 未啟動）** | 待下方 2 行指令於有 Docker daemon 之本機補測 |

## 3. 本機 Docker 實機重現指令（2 行）

> 需要支援 `hnsw.iterative_scan = strict_order` 時請確保映像內 `pgvector >= 0.8.0`（例如 `pgvector/pgvector:0.8.0-pg16`；若用 `pgvector/pgvector:pg16` 舊版，腳本會自動偵測版本並安全跳過 `iterative_scan`）。

```bash
docker run --rm -d --name pgvec-verify -e POSTGRES_PASSWORD=pgvec-local-demo -p 55432:5432 pgvector/pgvector:0.8.0-pg16
(cd ai-eval && PGVECTOR_BENCH_DSN="postgresql://postgres:pgvec-local-demo@127.0.0.1:55432/postgres" uv run --with "psycopg[binary]>=3.2" python -m family_health_note_ai_eval.pgvector_benchmark --output-markdown benchmarks/2026-12-pgvector-hybrid-prefilter-live.md); docker stop pgvec-verify
```

執行完成後，`benchmarks/2026-12-pgvector-hybrid-prefilter-live.md` 會填入真實 PostgreSQL 版本、`pgvector` 版本、`Planning / Execution Time`、`Shared Hit / Read Blocks`、掃描節點與 `cross_tenant_leaks`（預期 `0`）；最後一條 `docker stop pgvec-verify` 因 `--rm` 會一併清除容器。
