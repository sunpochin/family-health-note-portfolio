"""
檔案用途：以純 Python 內嵌參數化 PostgreSQL DDL／查詢，驗證 pgvector HNSW + tsvector GIN
混合檢索與 patient_id pre-filter 防召回飢餓基準。
所在層：ai-eval/src/family_health_note_ai_eval 獨立基準腳本
          （維持扁平 .py 結構，絕不產生 .sql/.csv）。
主要關聯：ai-eval/tests/test_pgvector_benchmark.py、
ai-eval/benchmarks/2026-12-pgvector-hybrid-prefilter.md、GitHub Issue #1540。
"""

from __future__ import annotations

import argparse
import importlib
import json
import math
import os
import random
import re
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field

DEFAULT_TOP_K = 5
DEFAULT_EF_SEARCH = 40
DEFAULT_RRF_K = 60
DEFAULT_NOISE_DOCS = 2000
DEFAULT_TARGET_DOCS = 12
DEFAULT_VECTOR_DIMS = 16
DEFAULT_SEED = 202612
TARGET_PATIENT_ID = "patient-target-01"
NOISE_PATIENT_IDS = ("patient-noise-01", "patient-noise-02")
DEFAULT_QUERY_TEXT = "示範降壓錠 飯後"

# 所有 DDL 與查詢皆為靜態字串常數並使用 %s 參數化綁定；絕不使用 f-string 或 .format() 拼接 SQL，
# 以杜絕注入風險並通過 ruff S608 與作品集禁止 .sql 檔紅線。
CREATE_EXTENSION_SQL = "CREATE EXTENSION IF NOT EXISTS vector;"

CREATE_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS pgvec_bench_docs (
    id BIGSERIAL PRIMARY KEY,
    patient_id TEXT NOT NULL,
    doc_kind TEXT NOT NULL CHECK (doc_kind IN ('medication', 'care_note')),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    embedding vector(16) NOT NULL,
    search_tsv tsvector GENERATED ALWAYS AS (
        to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(content, ''))
    ) STORED
);
""".strip()

CREATE_PATIENT_INDEX_SQL = """
CREATE INDEX IF NOT EXISTS idx_pgvec_bench_docs_patient_id
    ON pgvec_bench_docs (patient_id);
""".strip()

CREATE_HNSW_INDEX_SQL = """
CREATE INDEX IF NOT EXISTS idx_pgvec_bench_docs_embedding_hnsw
    ON pgvec_bench_docs USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);
""".strip()

CREATE_GIN_INDEX_SQL = """
CREATE INDEX IF NOT EXISTS idx_pgvec_bench_docs_search_tsv_gin
    ON pgvec_bench_docs USING gin (search_tsv);
""".strip()

TRUNCATE_TABLE_SQL = "TRUNCATE TABLE pgvec_bench_docs RESTART IDENTITY;"
ANALYZE_TABLE_SQL = "ANALYZE pgvec_bench_docs;"

INSERT_DOC_SQL = """
INSERT INTO pgvec_bench_docs (patient_id, doc_kind, title, content, embedding)
VALUES (%s, %s, %s, %s, %s::vector);
""".strip()

PROBE_PGVECTOR_VERSION_SQL = "SELECT extversion FROM pg_extension WHERE extname = 'vector';"
PROBE_PG_VERSION_SQL = "SHOW server_version;"

# PostgreSQL SET LOCAL 不支援 extended query 綁定參數；改用 set_config(..., true)
# 才能安全參數化，效果等同 SET LOCAL hnsw.ef_search 與 iterative_scan = strict_order。
SET_EF_SEARCH_SQL = "SELECT set_config('hnsw.ef_search', %s, true);"
SET_ITERATIVE_SCAN_SQL = "SELECT set_config('hnsw.iterative_scan', %s, true);"

# 反模式對照組：先做全域 HNSW Top-K，再於外層過濾 patient_id。
# 當高頻雜訊病人佔滿全域 Top-K 時，目標病人的有效紀錄會被完全擠掉（Recall Starvation）。
POST_FILTER_VECTOR_QUERY = """
WITH global_topk AS (
    SELECT id, patient_id, title, (embedding <=> %s::vector) AS cosine_distance
    FROM pgvec_bench_docs
    ORDER BY embedding <=> %s::vector
    LIMIT %s
)
SELECT id, patient_id, title, cosine_distance
FROM global_topk
WHERE patient_id = %s
ORDER BY cosine_distance ASC, id ASC;
""".strip()

# 正向對照組 1：先以 patient_id 過濾，再依 cosine distance 排序
# （pgvector >= 0.8 會搭配 iterative_scan='strict_order'）。
PRE_FILTER_VECTOR_QUERY = """
SELECT id, patient_id, title, (embedding <=> %s::vector) AS cosine_distance
FROM pgvec_bench_docs
WHERE patient_id = %s
ORDER BY embedding <=> %s::vector
LIMIT %s;
""".strip()

# 正向對照組 2：vector HNSW 與 tsvector GIN 兩條分支皆先鎖定 patient_id，再以 RRF 融合排序。
# 使用 'simple' 字典避免繁中與合成藥名被英文詞幹器誤切；正式多語環境可再接 bigram/pgroonga。
PRE_FILTER_HYBRID_RRF_QUERY = """
WITH vector_candidates AS (
    SELECT
        id,
        patient_id,
        title,
        ROW_NUMBER() OVER (ORDER BY embedding <=> %s::vector, id ASC) AS rank_v
    FROM pgvec_bench_docs
    WHERE patient_id = %s
    ORDER BY embedding <=> %s::vector, id ASC
    LIMIT %s
),
lexical_candidates AS (
    SELECT
        id,
        patient_id,
        title,
        ROW_NUMBER() OVER (
            ORDER BY ts_rank_cd(search_tsv, plainto_tsquery('simple', %s)) DESC, id ASC
        ) AS rank_l
    FROM pgvec_bench_docs
    WHERE patient_id = %s
      AND search_tsv @@ plainto_tsquery('simple', %s)
    ORDER BY ts_rank_cd(search_tsv, plainto_tsquery('simple', %s)) DESC, id ASC
    LIMIT %s
)
SELECT
    COALESCE(v.id, l.id) AS id,
    COALESCE(v.patient_id, l.patient_id) AS patient_id,
    COALESCE(v.title, l.title) AS title,
    (
        COALESCE(1.0 / (%s::double precision + v.rank_v), 0.0)
        + COALESCE(1.0 / (%s::double precision + l.rank_l), 0.0)
    ) AS rrf_score
FROM vector_candidates v
FULL OUTER JOIN lexical_candidates l ON v.id = l.id
ORDER BY rrf_score DESC, id ASC
LIMIT %s;
""".strip()

# 獨立定義靜態 EXPLAIN 常數，避免在執行期拼接 SQL 字串觸發安全檢查誤報。
EXPLAIN_POST_FILTER_VECTOR_QUERY = """
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
WITH global_topk AS (
    SELECT id, patient_id, title, (embedding <=> %s::vector) AS cosine_distance
    FROM pgvec_bench_docs
    ORDER BY embedding <=> %s::vector
    LIMIT %s
)
SELECT id, patient_id, title, cosine_distance
FROM global_topk
WHERE patient_id = %s
ORDER BY cosine_distance ASC, id ASC;
""".strip()

EXPLAIN_PRE_FILTER_VECTOR_QUERY = """
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
SELECT id, patient_id, title, (embedding <=> %s::vector) AS cosine_distance
FROM pgvec_bench_docs
WHERE patient_id = %s
ORDER BY embedding <=> %s::vector
LIMIT %s;
""".strip()

EXPLAIN_PRE_FILTER_HYBRID_RRF_QUERY = """
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
WITH vector_candidates AS (
    SELECT
        id,
        patient_id,
        title,
        ROW_NUMBER() OVER (ORDER BY embedding <=> %s::vector, id ASC) AS rank_v
    FROM pgvec_bench_docs
    WHERE patient_id = %s
    ORDER BY embedding <=> %s::vector, id ASC
    LIMIT %s
),
lexical_candidates AS (
    SELECT
        id,
        patient_id,
        title,
        ROW_NUMBER() OVER (
            ORDER BY ts_rank_cd(search_tsv, plainto_tsquery('simple', %s)) DESC, id ASC
        ) AS rank_l
    FROM pgvec_bench_docs
    WHERE patient_id = %s
      AND search_tsv @@ plainto_tsquery('simple', %s)
    ORDER BY ts_rank_cd(search_tsv, plainto_tsquery('simple', %s)) DESC, id ASC
    LIMIT %s
)
SELECT
    COALESCE(v.id, l.id) AS id,
    COALESCE(v.patient_id, l.patient_id) AS patient_id,
    COALESCE(v.title, l.title) AS title,
    (
        COALESCE(1.0 / (%s::double precision + v.rank_v), 0.0)
        + COALESCE(1.0 / (%s::double precision + l.rank_l), 0.0)
    ) AS rrf_score
FROM vector_candidates v
FULL OUTER JOIN lexical_candidates l ON v.id = l.id
ORDER BY rrf_score DESC, id ASC
LIMIT %s;
""".strip()

DDL_STATEMENTS: tuple[str, ...] = (
    CREATE_EXTENSION_SQL,
    CREATE_TABLE_SQL,
    CREATE_PATIENT_INDEX_SQL,
    CREATE_HNSW_INDEX_SQL,
    CREATE_GIN_INDEX_SQL,
)

INDEX_SCAN_NODE_TYPES = frozenset({"Index Scan", "Index Only Scan", "Bitmap Index Scan"})
_VERSION_PATTERN = re.compile(r"^(\d+)\.(\d+)")


class _CursorProtocol(Protocol):
    def execute(self, query: str, params: Sequence[Any] | None = None) -> Any: ...
    def executemany(self, query: str, params_seq: Sequence[Sequence[Any]]) -> Any: ...
    def fetchone(self) -> tuple[Any, ...] | None: ...
    def fetchall(self) -> list[tuple[Any, ...]]: ...
    def __enter__(self) -> _CursorProtocol: ...
    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> Any: ...


class _ConnectionProtocol(Protocol):
    def cursor(self) -> _CursorProtocol: ...
    def transaction(self) -> Any: ...
    def close(self) -> None: ...


class _PsycopgModuleProtocol(Protocol):
    def connect(self, conninfo: str) -> _ConnectionProtocol: ...


@dataclass(frozen=True)
class SyntheticDoc:
    """純合成照護／藥品文件紀錄，用於無 PII 基準測試。"""

    doc_id: int
    patient_id: str
    doc_kind: Literal["medication", "care_note"]
    title: str
    content: str
    embedding: tuple[float, ...]


@dataclass(frozen=True)
class SyntheticCorpus:
    """合成語料與查詢向量集合。"""

    docs: tuple[SyntheticDoc, ...]
    query_embedding: tuple[float, ...]
    query_text: str
    target_patient_id: str
    noise_docs_count: int
    target_docs_count: int


class ExplainMetrics(BaseModel):
    """自 PostgreSQL EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) 擷取的結構化效能指標。"""

    model_config = ConfigDict(frozen=True)

    planning_time_ms: float | None = None
    execution_time_ms: float | None = None
    node_types: tuple[str, ...] = ()
    index_names: tuple[str, ...] = ()
    has_index_scan: bool = False
    has_seq_scan: bool = False
    shared_hit_blocks: int = Field(ge=0, default=0)
    shared_read_blocks: int = Field(ge=0, default=0)
    total_cost: float | None = None
    actual_rows: int | None = None


class StrategyBenchmarkResult(BaseModel):
    """單一檢索策略的實機量測結果。"""

    model_config = ConfigDict(frozen=True)

    strategy: str
    row_count: int = Field(ge=0)
    recall_at_k: float = Field(ge=0.0, le=1.0)
    cross_tenant_leaks: int = Field(ge=0)
    explain: ExplainMetrics


class BenchmarkSuiteResult(BaseModel):
    """完整 Docker pgvector 基準結果（僅限真實資料庫量測產生，不填入推測值）。"""

    model_config = ConfigDict(frozen=True)

    pg_version: str
    pgvector_version: str
    iterative_scan_supported: bool
    top_k: int = Field(gt=0)
    ef_search: int = Field(gt=0)
    noise_docs_count: int = Field(gt=0)
    target_docs_count: int = Field(gt=0)
    results: tuple[StrategyBenchmarkResult, ...]


def supports_iterative_scan(extversion: str) -> bool:
    """判斷 pgvector 版本是否支援 hnsw.iterative_scan（需 >= 0.8.0）。"""
    match = _VERSION_PATTERN.match(extversion.strip())
    if match is None:
        return False
    major = int(match.group(1))
    minor = int(match.group(2))
    return (major, minor) >= (0, 8)


def _normalize_vector(values: Sequence[float]) -> tuple[float, ...]:
    norm = math.sqrt(sum(v * v for v in values))
    if norm == 0.0:
        raise ValueError("embedding 向量範數不可為 0")
    return tuple(v / norm for v in values)


def cosine_distance(a: Sequence[float], b: Sequence[float]) -> float:
    """計算兩個已正規化或未正規化向量的 cosine distance（1 - cosine similarity）。"""
    if len(a) != len(b):
        raise ValueError("向量維度不一致")
    dot = sum(x * y for x, y in zip(a, b, strict=True))
    norm_a = math.sqrt(sum(x * x for x in a))
    norm_b = math.sqrt(sum(y * y for y in b))
    if norm_a == 0.0 or norm_b == 0.0:
        raise ValueError("cosine distance 向量範數不可為 0")
    return 1.0 - (dot / (norm_a * norm_b))


def format_vector_literal(vec: Sequence[float]) -> str:
    """將向量安全格式化為 pgvector 文字常值，拒絕 NaN／Infinity。"""
    if not vec:
        raise ValueError("embedding 向量不可為空")
    formatted: list[str] = []
    for value in vec:
        if not math.isfinite(value):
            raise ValueError("embedding 向量包含非有限數值")
        formatted.append(f"{value:.6f}")
    return "[" + ",".join(formatted) + "]"


def build_synthetic_corpus(
    *,
    noise_docs: int = DEFAULT_NOISE_DOCS,
    target_docs: int = DEFAULT_TARGET_DOCS,
    dims: int = DEFAULT_VECTOR_DIMS,
    seed: int = DEFAULT_SEED,
    query_text: str = DEFAULT_QUERY_TEXT,
) -> SyntheticCorpus:
    """建立刻意製造高頻雜訊病人擠壓效應（Recall Starvation）的純合成語料。"""
    if noise_docs <= 0 or target_docs <= 0 or dims < 4:
        raise ValueError("noise_docs 與 target_docs 須 > 0，dims 須 >= 4")

    rng = random.Random(seed)  # noqa: S311 - 基準測試只需可重現的合成亂數，非密碼學用途
    base_raw = [1.0 if idx == 0 else 0.0 for idx in range(dims)]
    query_vec = _normalize_vector(base_raw)

    docs: list[SyntheticDoc] = []
    next_id = 1

    # 雜訊病人向量刻意緊貼查詢向量（小角度擾動），模擬高頻租戶佔滿全域 HNSW Top-K。
    for idx in range(noise_docs):
        noise_patient = NOISE_PATIENT_IDS[idx % len(NOISE_PATIENT_IDS)]
        jitter = [rng.uniform(-0.08, 0.08) for _ in range(dims)]
        raw_vec = [base_raw[d] + jitter[d] for d in range(dims)]
        if idx % 3 == 0:
            title = f"合成照護紀錄 {idx + 1}"
            content = f"合成維生素 SYNVIT-{idx % 10:02d} 睡前 記錄"
            kind: Literal["medication", "care_note"] = "care_note"
        else:
            title = f"合成雜訊藥品 SYN-NOISE-{idx % 25:02d}"
            content = f"例行 確認 示範眼藥水 SYN-EYE-{idx % 5:02d} 備註"
            kind = "medication"
        docs.append(
            SyntheticDoc(
                doc_id=next_id,
                patient_id=noise_patient,
                doc_kind=kind,
                title=title,
                content=content,
                embedding=_normalize_vector(raw_vec),
            )
        )
        next_id += 1

    # 目標病人的向量刻意帶較大偏移，確保真實語意距離仍合法但會被全域 Top-K 雜訊擠掉，
    # 同時包含空白切詞的繁中關鍵字讓 tsvector('simple') GIN 索引能穩定命中。
    for idx in range(target_docs):
        spread = 0.55 + (idx * 0.04)
        ortho = [0.0 for _ in range(dims)]
        ortho[1 + (idx % (dims - 1))] = spread
        raw_vec = [base_raw[d] + ortho[d] for d in range(dims)]
        is_exact_lexical = idx < 4
        if is_exact_lexical:
            title = f"示範降壓錠 SYN-BP-TAB-{idx + 1:02d}"
            content = "示範降壓錠 飯後 溫水 合成紀錄"
            kind = "medication"
        else:
            title = f"示範照護摘要 SYN-NOTE-{idx + 1:02d}"
            content = "飯後 記錄 合成觀察 示範項目"
            kind = "care_note"
        docs.append(
            SyntheticDoc(
                doc_id=next_id,
                patient_id=TARGET_PATIENT_ID,
                doc_kind=kind,
                title=title,
                content=content,
                embedding=_normalize_vector(raw_vec),
            )
        )
        next_id += 1

    return SyntheticCorpus(
        docs=tuple(docs),
        query_embedding=query_vec,
        query_text=query_text,
        target_patient_id=TARGET_PATIENT_ID,
        noise_docs_count=noise_docs,
        target_docs_count=target_docs,
    )


def _walk_plan_nodes(
    node: dict[str, Any],
    node_types: list[str],
    index_names: list[str],
) -> None:
    node_type = node.get("Node Type")
    if isinstance(node_type, str):
        node_types.append(node_type)
    index_name = node.get("Index Name")
    if isinstance(index_name, str) and index_name not in index_names:
        index_names.append(index_name)
    children = node.get("Plans")
    if isinstance(children, list):
        for child in children:
            if isinstance(child, dict):
                _walk_plan_nodes(child, node_types, index_names)


def parse_explain_json(
    payload: str | Sequence[dict[str, Any]] | dict[str, Any],
) -> ExplainMetrics:
    """解析 PostgreSQL EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) 並避免重複加總父子節點 buffer。"""
    parsed: Any = json.loads(payload) if isinstance(payload, str) else payload

    if isinstance(parsed, list):
        if not parsed or not isinstance(parsed[0], dict):
            raise ValueError("EXPLAIN JSON 陣列必須包含至少一個計畫物件")
        root = parsed[0]
    elif isinstance(parsed, dict):
        root = parsed
    else:
        raise ValueError("EXPLAIN JSON 格式不合法，預期 dict 或 list[dict]")

    plan = root.get("Plan")
    if not isinstance(plan, dict):
        raise ValueError("EXPLAIN JSON 缺少根節點 Plan")

    node_types: list[str] = []
    index_names: list[str] = []
    _walk_plan_nodes(plan, node_types, index_names)

    # PostgreSQL EXPLAIN (ANALYZE, BUFFERS) 的父節點 buffer 指標已累計所有子節點；
    # 必須只讀取根節點 Plan 的 Shared Hit/Read Blocks，絕不可遞迴相加以免灌水。
    raw_hit = plan.get("Shared Hit Blocks", 0)
    raw_read = plan.get("Shared Read Blocks", 0)
    shared_hit = int(raw_hit) if isinstance(raw_hit, (int, float)) else 0
    shared_read = int(raw_read) if isinstance(raw_read, (int, float)) else 0

    planning_ms = root.get("Planning Time")
    execution_ms = root.get("Execution Time")
    total_cost = plan.get("Total Cost")
    actual_rows = plan.get("Actual Rows")

    return ExplainMetrics(
        planning_time_ms=float(planning_ms) if isinstance(planning_ms, (int, float)) else None,
        execution_time_ms=float(execution_ms) if isinstance(execution_ms, (int, float)) else None,
        node_types=tuple(node_types),
        index_names=tuple(index_names),
        has_index_scan=any(nt in INDEX_SCAN_NODE_TYPES for nt in node_types),
        has_seq_scan=any(nt == "Seq Scan" for nt in node_types),
        shared_hit_blocks=max(0, shared_hit),
        shared_read_blocks=max(0, shared_read),
        total_cost=float(total_cost) if isinstance(total_cost, (int, float)) else None,
        actual_rows=int(actual_rows) if isinstance(actual_rows, (int, float)) else None,
    )


def compute_exact_vector_ground_truth(
    corpus: SyntheticCorpus,
    top_k: int,
) -> tuple[int, ...]:
    """以精確 cosine distance 計算目標病人的 Top-K 文件 ID 基準集合。"""
    if top_k <= 0:
        raise ValueError("top_k 須 > 0")
    target_docs = [doc for doc in corpus.docs if doc.patient_id == corpus.target_patient_id]
    ranked = sorted(
        target_docs,
        key=lambda doc: (cosine_distance(doc.embedding, corpus.query_embedding), doc.doc_id),
    )
    return tuple(doc.doc_id for doc in ranked[:top_k])


def simulate_post_filter_recall_starvation(
    corpus: SyntheticCorpus,
    top_k: int,
) -> float:
    """離線幾何模擬全域 Top-K post-filter 的召回飢餓（非 PostgreSQL 執行時間量測）。"""
    global_topk = sorted(
        corpus.docs,
        key=lambda doc: (cosine_distance(doc.embedding, corpus.query_embedding), doc.doc_id),
    )[:top_k]
    survived_ids = [doc.doc_id for doc in global_topk if doc.patient_id == corpus.target_patient_id]
    truth = compute_exact_vector_ground_truth(corpus, top_k)
    return compute_recall_at_k(survived_ids, truth, top_k)


def compute_exact_hybrid_rrf_ground_truth(
    corpus: SyntheticCorpus,
    top_k: int,
    rrf_k: int = DEFAULT_RRF_K,
) -> tuple[int, ...]:
    """計算目標病人內精確 vector + simple token 詞頻的 RRF Top-K 基準集合。"""
    if top_k <= 0 or rrf_k <= 0:
        raise ValueError("top_k 與 rrf_k 須 > 0")
    target_docs = [doc for doc in corpus.docs if doc.patient_id == corpus.target_patient_id]
    vector_ranked = sorted(
        target_docs,
        key=lambda doc: (cosine_distance(doc.embedding, corpus.query_embedding), doc.doc_id),
    )[:top_k]
    vec_rank_map = {doc.doc_id: rank for rank, doc in enumerate(vector_ranked, start=1)}

    query_tokens = [tok for tok in corpus.query_text.split() if tok]
    lexical_scored: list[tuple[int, int]] = []
    for doc in target_docs:
        tokens = f"{doc.title} {doc.content}".split()
        # plainto_tsquery('simple', ...) 以 AND 邏輯匹配所有查詢詞；這裡對齊此語意。
        if query_tokens and all(tok in tokens for tok in query_tokens):
            hit_count = sum(tokens.count(tok) for tok in query_tokens)
            lexical_scored.append((hit_count, doc.doc_id))
    lexical_ranked = sorted(lexical_scored, key=lambda item: (-item[0], item[1]))[:top_k]
    lex_rank_map = {doc_id: rank for rank, (_, doc_id) in enumerate(lexical_ranked, start=1)}

    candidate_ids = set(vec_rank_map) | set(lex_rank_map)
    fused: list[tuple[float, int]] = []
    for doc_id in candidate_ids:
        score = 0.0
        if doc_id in vec_rank_map:
            score += 1.0 / (rrf_k + vec_rank_map[doc_id])
        if doc_id in lex_rank_map:
            score += 1.0 / (rrf_k + lex_rank_map[doc_id])
        fused.append((score, doc_id))
    fused.sort(key=lambda item: (-item[0], item[1]))
    return tuple(doc_id for _, doc_id in fused[:top_k])


def compute_recall_at_k(
    retrieved_ids: Sequence[int],
    ground_truth_ids: Sequence[int],
    k: int,
) -> float:
    """計算 recall@k（對齊目標病人精確 Top-K 集合）。"""
    if k <= 0:
        raise ValueError("k 須 > 0")
    truth = set(ground_truth_ids[:k])
    if not truth:
        return 0.0
    hits = set(retrieved_ids[:k]) & truth
    return len(hits) / len(truth)


def compute_cross_tenant_leaks(
    rows: Sequence[tuple[Any, ...]],
    expected_patient_id: str,
) -> int:
    """計算回傳結果中 patient_id 不符目標病人的跨租戶洩漏筆數（欄位索引 1 為 patient_id）。"""
    return sum(1 for row in rows if len(row) < 2 or row[1] != expected_patient_id)


def _apply_session_settings(
    cur: _CursorProtocol,
    *,
    ef_search: int,
    iterative_scan_supported: bool,
) -> None:
    cur.execute(SET_EF_SEARCH_SQL, (str(ef_search),))
    if iterative_scan_supported:
        cur.execute(SET_ITERATIVE_SCAN_SQL, ("strict_order",))


def run_live_benchmark(
    dsn: str,
    *,
    top_k: int = DEFAULT_TOP_K,
    ef_search: int = DEFAULT_EF_SEARCH,
    rrf_k: int = DEFAULT_RRF_K,
    noise_docs: int = DEFAULT_NOISE_DOCS,
    target_docs: int = DEFAULT_TARGET_DOCS,
) -> BenchmarkSuiteResult:
    """於真實 PostgreSQL + pgvector 容器執行基準並回傳實測 EXPLAIN ANALYZE 指標。"""
    if not dsn.strip():
        raise ValueError("缺少 PostgreSQL DSN，無法執行實機基準")

    psycopg_mod: _PsycopgModuleProtocol = importlib.import_module("psycopg")
    corpus = build_synthetic_corpus(noise_docs=noise_docs, target_docs=target_docs)
    query_vec_literal = format_vector_literal(corpus.query_embedding)
    vec_truth = compute_exact_vector_ground_truth(corpus, top_k)
    hybrid_truth = compute_exact_hybrid_rrf_ground_truth(corpus, top_k, rrf_k)

    conn = psycopg_mod.connect(dsn)
    try:
        with conn.transaction(), conn.cursor() as cur:
            for ddl in DDL_STATEMENTS:
                cur.execute(ddl)
            cur.execute(TRUNCATE_TABLE_SQL)
            cur.executemany(
                INSERT_DOC_SQL,
                [
                    (
                        doc.patient_id,
                        doc.doc_kind,
                        doc.title,
                        doc.content,
                        format_vector_literal(doc.embedding),
                    )
                    for doc in corpus.docs
                ],
            )
            cur.execute(ANALYZE_TABLE_SQL)
            cur.execute(PROBE_PG_VERSION_SQL)
            pg_ver_row = cur.fetchone()
            pg_version = str(pg_ver_row[0]) if pg_ver_row else "unknown"
            cur.execute(PROBE_PGVECTOR_VERSION_SQL)
            vec_ver_row = cur.fetchone()
            pgvector_version = str(vec_ver_row[0]) if vec_ver_row else "unknown"

        iterative_supported = supports_iterative_scan(pgvector_version)
        strategies: list[tuple[str, str, str, tuple[Any, ...], tuple[int, ...]]] = [
            (
                "post_filter_global_topk",
                POST_FILTER_VECTOR_QUERY,
                EXPLAIN_POST_FILTER_VECTOR_QUERY,
                (query_vec_literal, query_vec_literal, top_k, corpus.target_patient_id),
                vec_truth,
            ),
            (
                "pre_filter_vector_hnsw",
                PRE_FILTER_VECTOR_QUERY,
                EXPLAIN_PRE_FILTER_VECTOR_QUERY,
                (query_vec_literal, corpus.target_patient_id, query_vec_literal, top_k),
                vec_truth,
            ),
            (
                "pre_filter_hybrid_rrf",
                PRE_FILTER_HYBRID_RRF_QUERY,
                EXPLAIN_PRE_FILTER_HYBRID_RRF_QUERY,
                (
                    query_vec_literal,
                    corpus.target_patient_id,
                    query_vec_literal,
                    top_k,
                    corpus.query_text,
                    corpus.target_patient_id,
                    corpus.query_text,
                    corpus.query_text,
                    top_k,
                    rrf_k,
                    rrf_k,
                    top_k,
                ),
                hybrid_truth,
            ),
        ]

        results: list[StrategyBenchmarkResult] = []
        for name, data_sql, explain_sql, params, truth in strategies:
            with conn.transaction(), conn.cursor() as cur:
                _apply_session_settings(
                    cur,
                    ef_search=ef_search,
                    iterative_scan_supported=iterative_supported,
                )
                cur.execute(explain_sql, params)
                explain_row = cur.fetchone()
                if explain_row is None:
                    raise RuntimeError(f"策略 {name} 未回傳 EXPLAIN JSON")
                explain_metrics = parse_explain_json(explain_row[0])

                cur.execute(data_sql, params)
                rows = cur.fetchall()

            retrieved_ids = [int(row[0]) for row in rows]
            results.append(
                StrategyBenchmarkResult(
                    strategy=name,
                    row_count=len(rows),
                    recall_at_k=compute_recall_at_k(retrieved_ids, truth, top_k),
                    cross_tenant_leaks=compute_cross_tenant_leaks(rows, corpus.target_patient_id),
                    explain=explain_metrics,
                )
            )

        return BenchmarkSuiteResult(
            pg_version=pg_version,
            pgvector_version=pgvector_version,
            iterative_scan_supported=iterative_supported,
            top_k=top_k,
            ef_search=ef_search,
            noise_docs_count=noise_docs,
            target_docs_count=target_docs,
            results=tuple(results),
        )
    finally:
        # 基準測試結束一律清空暫存列，避免殘留合成資料影響後續同容器重測。
        try:
            with conn.transaction(), conn.cursor() as cur:
                cur.execute(TRUNCATE_TABLE_SQL)
        except Exception:  # noqa: S110 - 關閉前的清理失敗不可掩蓋主流程例外
            pass
        conn.close()


def format_dry_run_payload(
    *,
    top_k: int = DEFAULT_TOP_K,
    ef_search: int = DEFAULT_EF_SEARCH,
    noise_docs: int = DEFAULT_NOISE_DOCS,
    target_docs: int = DEFAULT_TARGET_DOCS,
) -> dict[str, Any]:
    """組裝純離線 --dry-run-sql 輸出資料結構（不含任何虛構延遲數字）。"""
    corpus = build_synthetic_corpus(noise_docs=noise_docs, target_docs=target_docs)
    simulated_post_filter_recall = simulate_post_filter_recall_starvation(corpus, top_k)
    return {
        "mode": "dry-run-sql",
        "live_db_executed": False,
        "corpus": {
            "total_docs": len(corpus.docs),
            "noise_docs": corpus.noise_docs_count,
            "target_docs": corpus.target_docs_count,
            "target_patient_id": corpus.target_patient_id,
            "vector_dims": DEFAULT_VECTOR_DIMS,
            "top_k": top_k,
            "ef_search": ef_search,
            "query_text": corpus.query_text,
            "offline_post_filter_recall_at_k": round(simulated_post_filter_recall, 4),
            "offline_pre_filter_exact_recall_at_k": 1.0,
        },
        "ddl": list(DDL_STATEMENTS),
        "session_settings": {
            "ef_search": SET_EF_SEARCH_SQL,
            "iterative_scan_pgvector_0_8_plus": SET_ITERATIVE_SCAN_SQL,
            "note": (
                "transaction-local set_config(..., true) 等同於 "
                "SET LOCAL hnsw.iterative_scan = strict_order"
            ),
        },
        "queries": {
            "post_filter_global_topk": POST_FILTER_VECTOR_QUERY,
            "pre_filter_vector_hnsw": PRE_FILTER_VECTOR_QUERY,
            "pre_filter_hybrid_rrf": PRE_FILTER_HYBRID_RRF_QUERY,
        },
    }


def format_dry_run_markdown(
    *,
    top_k: int = DEFAULT_TOP_K,
    ef_search: int = DEFAULT_EF_SEARCH,
    noise_docs: int = DEFAULT_NOISE_DOCS,
    target_docs: int = DEFAULT_TARGET_DOCS,
) -> str:
    """輸出純離線 --dry-run-sql Markdown 檢核報告（誠實標註未執行資料庫量測）。"""
    payload = format_dry_run_payload(
        top_k=top_k,
        ef_search=ef_search,
        noise_docs=noise_docs,
        target_docs=target_docs,
    )
    corpus = payload["corpus"]
    ddl_block = "\n\n".join(payload["ddl"])
    return (
        "# pgvector + tsvector Patient Pre-Filter Benchmark (`--dry-run-sql`)\n\n"
        "> **誠實標註**：目前為純離線 SQL／語料檢核模式，**未連線 PostgreSQL**，"
        "不含任何 `Execution Time` 或 buffer 實測數值。\n\n"
        "## 合成語料與 Recall Starvation 幾何摘要\n\n"
        f"- 總文件數：`{corpus['total_docs']}`（高頻雜訊 `{corpus['noise_docs']}` 筆，"
        f"目標病人 `{corpus['target_patient_id']}` 僅 `{corpus['target_docs']}` 筆）\n"
        f"- 向量維度：`{corpus['vector_dims']}`，`top_k = {corpus['top_k']}`，"
        f"`hnsw.ef_search = {corpus['ef_search']}`\n"
        f"- 離線幾何模擬 `post_filter_global_topk` `recall@{corpus['top_k']}`："
        f"**`{corpus['offline_post_filter_recall_at_k']:.2%}`**"
        "（雜訊病人擠滿全域 Top-K 導致目標病人召回飢餓）\n"
        f"- 離線精確 `pre_filter`（`WHERE patient_id = %s`）`recall@{corpus['top_k']}`："
        f"**`{corpus['offline_pre_filter_exact_recall_at_k']:.2%}`**\n\n"
        "## Inline 參數化 DDL\n\n"
        f"```sql\n{ddl_block}\n```\n\n"
        "## Transaction-Local Session 設定（pgvector >= 0.8 偵測啟用）\n\n"
        "以 `set_config(..., true)` 取代不可綁定參數的 `SET LOCAL`（效果等同 "
        "`SET LOCAL hnsw.iterative_scan = strict_order`）：\n\n"
        f"```sql\n{SET_EF_SEARCH_SQL}\n{SET_ITERATIVE_SCAN_SQL}\n```\n\n"
        "## 對照組 1：Post-Filter Global Top-K（反模式）\n\n"
        f"```sql\n{POST_FILTER_VECTOR_QUERY}\n```\n\n"
        "## 對照組 2：Patient Pre-Filter Vector HNSW\n\n"
        f"```sql\n{PRE_FILTER_VECTOR_QUERY}\n```\n\n"
        "## 對照組 3：Patient Pre-Filter Hybrid RRF（HNSW + tsvector GIN）\n\n"
        f"```sql\n{PRE_FILTER_HYBRID_RRF_QUERY}\n```\n"
    )


def format_live_markdown(result: BenchmarkSuiteResult) -> str:
    """將真實 Docker PostgreSQL EXPLAIN ANALYZE 數據格式化為 Markdown 報告。"""
    lines = [
        "# pgvector + tsvector Patient Pre-Filter Benchmark（實機量測）",
        "",
        f"- PostgreSQL 版本：`{result.pg_version}`",
        f"- pgvector 版本：`{result.pgvector_version}`"
        f"（`hnsw.iterative_scan = strict_order` 支援：`{result.iterative_scan_supported}`）",
        f"- 合成語料：雜訊 `{result.noise_docs_count}` 筆 / "
        f"目標病人 `{result.target_docs_count}` 筆"
        f"（`top_k = {result.top_k}`，`ef_search = {result.ef_search}`）",
        "",
        "| 策略 | 回傳筆數 | Recall@k | 跨租戶洩漏 | Planning (ms) | Execution (ms) "
        "| Shared Hit / Read | 掃描節點 | 命中索引 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |",
    ]
    for item in result.results:
        plan_ms = (
            f"{item.explain.planning_time_ms:.3f}"
            if item.explain.planning_time_ms is not None
            else "N/A"
        )
        exec_ms = (
            f"{item.explain.execution_time_ms:.3f}"
            if item.explain.execution_time_ms is not None
            else "N/A"
        )
        scans = ", ".join(item.explain.node_types) or "N/A"
        indexes = ", ".join(item.explain.index_names) or "none"
        lines.append(
            f"| `{item.strategy}` | {item.row_count} | {item.recall_at_k:.2%} "
            f"| {item.cross_tenant_leaks} | {plan_ms} | {exec_ms} "
            f"| {item.explain.shared_hit_blocks} / {item.explain.shared_read_blocks} "
            f"| `{scans}` | `{indexes}` |"
        )
    lines.append("")
    return "\n".join(lines)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pgvector_benchmark",
        description=(
            "pgvector HNSW + tsvector GIN 與 patient_id pre-filter 基準腳本"
            "（所有 SQL 內嵌於 Python，不寫出 .sql 或 .csv 檔）"
        ),
    )
    parser.add_argument(
        "--dry-run-sql",
        action="store_true",
        help="純離線印出參數化 DDL、查詢與 Recall Starvation 幾何摘要（不需資料庫）",
    )
    parser.add_argument(
        "--dsn",
        default=None,
        help="PostgreSQL 連線 DSN（未提供時改讀環境變數 PGVECTOR_BENCH_DSN）",
    )
    parser.add_argument("--k", type=int, default=DEFAULT_TOP_K, help="Top-K 檢索筆數")
    parser.add_argument(
        "--ef-search",
        type=int,
        default=DEFAULT_EF_SEARCH,
        help="HNSW ef_search 參數",
    )
    parser.add_argument(
        "--noise-docs",
        type=int,
        default=DEFAULT_NOISE_DOCS,
        help="高頻雜訊病人合成文件數",
    )
    parser.add_argument(
        "--target-docs",
        type=int,
        default=DEFAULT_TARGET_DOCS,
        help="目標病人合成文件數",
    )
    parser.add_argument(
        "--format",
        choices=("markdown", "json"),
        default="markdown",
        help="標準輸出格式（預設 markdown）",
    )
    parser.add_argument(
        "--output-markdown",
        default=None,
        help="選填：將 Markdown 報告寫入指定路徑",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    if args.k <= 0 or args.ef_search <= 0 or args.noise_docs <= 0 or args.target_docs <= 0:
        parser.error("--k、--ef-search、--noise-docs 與 --target-docs 皆須為正整數")

    if args.dry_run_sql:
        markdown = format_dry_run_markdown(
            top_k=args.k,
            ef_search=args.ef_search,
            noise_docs=args.noise_docs,
            target_docs=args.target_docs,
        )
        if args.output_markdown:
            with open(args.output_markdown, "w", encoding="utf-8") as fh:
                fh.write(markdown)
        if args.format == "json":
            payload = format_dry_run_payload(
                top_k=args.k,
                ef_search=args.ef_search,
                noise_docs=args.noise_docs,
                target_docs=args.target_docs,
            )
            print(json.dumps(payload, ensure_ascii=False, indent=2))
        else:
            print(markdown)
        return 0

    dsn = (args.dsn or os.environ.get("PGVECTOR_BENCH_DSN") or "").strip()
    if not dsn:
        print(
            "錯誤：未提供 --dsn 或 PGVECTOR_BENCH_DSN；若要離線檢核請加上 --dry-run-sql。",
            file=sys.stderr,
        )
        return 2

    suite = run_live_benchmark(
        dsn,
        top_k=args.k,
        ef_search=args.ef_search,
        noise_docs=args.noise_docs,
        target_docs=args.target_docs,
    )
    markdown = format_live_markdown(suite)
    if args.output_markdown:
        with open(args.output_markdown, "w", encoding="utf-8") as fh:
            fh.write(markdown)
    if args.format == "json":
        print(suite.model_dump_json(indent=2))
    else:
        print(markdown)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
