"""
檔案用途：離線驗證 pgvector_benchmark.py 的參數化 SQL 安全性、EXPLAIN JSON 解析、
Recall Starvation 幾何與 CLI 輸出，並鎖住公開目錄零 .sql／.csv 紅線。
所在層：ai-eval/tests 離線單元測試（不連 PostgreSQL 或外部網路）。
主要關聯：ai-eval/src/family_health_note_ai_eval/pgvector_benchmark.py、
scripts/portfolio/checkLogic.ts、GitHub Issue #1540。
"""

from __future__ import annotations

import ast
import json
from pathlib import Path

import pytest

from family_health_note_ai_eval.pgvector_benchmark import (
    CREATE_GIN_INDEX_SQL,
    CREATE_HNSW_INDEX_SQL,
    CREATE_TABLE_SQL,
    DDL_STATEMENTS,
    EXPLAIN_POST_FILTER_VECTOR_QUERY,
    EXPLAIN_PRE_FILTER_HYBRID_RRF_QUERY,
    EXPLAIN_PRE_FILTER_VECTOR_QUERY,
    POST_FILTER_VECTOR_QUERY,
    PRE_FILTER_HYBRID_RRF_QUERY,
    PRE_FILTER_VECTOR_QUERY,
    SET_EF_SEARCH_SQL,
    SET_ITERATIVE_SCAN_SQL,
    TARGET_PATIENT_ID,
    build_synthetic_corpus,
    compute_cross_tenant_leaks,
    compute_exact_hybrid_rrf_ground_truth,
    compute_exact_vector_ground_truth,
    compute_recall_at_k,
    format_vector_literal,
    main,
    parse_explain_json,
    simulate_post_filter_recall_starvation,
    supports_iterative_scan,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
MODULE_PATH = REPO_ROOT / "ai-eval" / "src" / "family_health_note_ai_eval" / "pgvector_benchmark.py"


def test_sql_constants_are_parameterized_and_never_use_fstrings() -> None:
    """用 AST 鎖住所有 SQL 常數只使用靜態字串，杜絕 f-string 或格式化拼接注入。"""
    tree = ast.parse(MODULE_PATH.read_text(encoding="utf-8"))
    sql_constant_names: list[str] = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Assign):
            continue
        for target in node.targets:
            if isinstance(target, ast.Name) and (
                target.id.endswith("_SQL") or target.id.endswith("_QUERY")
            ):
                sql_constant_names.append(target.id)
                assert not isinstance(node.value, ast.JoinedStr), f"{target.id} 禁用 f-string"
                assert not isinstance(node.value, ast.BinOp), f"{target.id} 禁用 % 或 + 拼接"
                if isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Attribute):
                    assert node.value.func.attr != "format", f"{target.id} 禁用 .format()"

    assert len(sql_constant_names) >= 10
    assert "USING hnsw" in CREATE_HNSW_INDEX_SQL
    assert "USING gin" in CREATE_GIN_INDEX_SQL
    assert "to_tsvector('simple'" in CREATE_TABLE_SQL
    assert "set_config('hnsw.ef_search', %s, true)" in SET_EF_SEARCH_SQL
    assert "set_config('hnsw.iterative_scan', %s, true)" in SET_ITERATIVE_SCAN_SQL

    # 參數化佔位符數量必須與實機執行傳入的 tuple 長度完全一致，避免現場跑才噴 IndexError。
    assert POST_FILTER_VECTOR_QUERY.count("%s") == 4
    assert EXPLAIN_POST_FILTER_VECTOR_QUERY.count("%s") == 4
    assert PRE_FILTER_VECTOR_QUERY.count("%s") == 4
    assert EXPLAIN_PRE_FILTER_VECTOR_QUERY.count("%s") == 4
    assert PRE_FILTER_HYBRID_RRF_QUERY.count("%s") == 12
    assert EXPLAIN_PRE_FILTER_HYBRID_RRF_QUERY.count("%s") == 12
    assert all(stmt.strip().endswith(";") for stmt in DDL_STATEMENTS)


def test_supports_iterative_scan_version_parsing() -> None:
    assert supports_iterative_scan("0.8.0") is True
    assert supports_iterative_scan("0.8.1-rc1") is True
    assert supports_iterative_scan("1.0.0") is True
    assert supports_iterative_scan("0.7.4") is False
    assert supports_iterative_scan("0.6.2") is False
    assert supports_iterative_scan("unknown") is False


def test_parse_explain_json_reads_root_buffers_without_double_counting() -> None:
    """PostgreSQL 父節點 Shared Hit/Read Blocks 已含子節點，必須只取根節點避免灌水。"""
    explain_payload = json.dumps(
        [
            {
                "Plan": {
                    "Node Type": "Limit",
                    "Total Cost": 42.5,
                    "Actual Rows": 5,
                    "Shared Hit Blocks": 120,
                    "Shared Read Blocks": 4,
                    "Plans": [
                        {
                            "Node Type": "Index Scan",
                            "Index Name": "idx_pgvec_bench_docs_embedding_hnsw",
                            "Shared Hit Blocks": 110,
                            "Shared Read Blocks": 3,
                            "Plans": [
                                {
                                    "Node Type": "Bitmap Index Scan",
                                    "Index Name": "idx_pgvec_bench_docs_search_tsv_gin",
                                    "Shared Hit Blocks": 10,
                                    "Shared Read Blocks": 1,
                                }
                            ],
                        }
                    ],
                },
                "Planning Time": 0.45,
                "Execution Time": 1.82,
            }
        ]
    )
    metrics = parse_explain_json(explain_payload)
    assert metrics.planning_time_ms == pytest.approx(0.45)
    assert metrics.execution_time_ms == pytest.approx(1.82)
    assert metrics.has_index_scan is True
    assert metrics.has_seq_scan is False
    assert metrics.shared_hit_blocks == 120
    assert metrics.shared_read_blocks == 4
    assert metrics.actual_rows == 5
    assert "idx_pgvec_bench_docs_embedding_hnsw" in metrics.index_names
    assert "idx_pgvec_bench_docs_search_tsv_gin" in metrics.index_names


def test_parse_explain_json_detects_seq_scan_and_rejects_bad_payloads() -> None:
    metrics = parse_explain_json(
        {
            "Plan": {
                "Node Type": "Seq Scan",
                "Shared Hit Blocks": 50,
                "Shared Read Blocks": 0,
            },
            "Execution Time": 9.1,
        }
    )
    assert metrics.has_seq_scan is True
    assert metrics.has_index_scan is False

    with pytest.raises(ValueError, match="至少一個計畫物件"):
        parse_explain_json([])
    with pytest.raises(ValueError, match="缺少根節點 Plan"):
        parse_explain_json({"Execution Time": 1.0})


def test_synthetic_corpus_reproduces_recall_starvation_deterministically() -> None:
    corpus_a = build_synthetic_corpus(noise_docs=300, target_docs=10, seed=202612)
    corpus_b = build_synthetic_corpus(noise_docs=300, target_docs=10, seed=202612)
    assert corpus_a == corpus_b
    assert len(corpus_a.docs) == 310

    post_recall = simulate_post_filter_recall_starvation(corpus_a, top_k=5)
    assert post_recall == 0.0

    vec_truth = compute_exact_vector_ground_truth(corpus_a, top_k=5)
    hybrid_truth = compute_exact_hybrid_rrf_ground_truth(corpus_a, top_k=5)
    assert len(vec_truth) == 5
    assert len(hybrid_truth) == 5
    assert compute_recall_at_k(vec_truth, vec_truth, 5) == 1.0
    assert compute_recall_at_k([], vec_truth, 5) == 0.0


def test_cross_tenant_leak_and_vector_literal_guards() -> None:
    rows = [
        (1, TARGET_PATIENT_ID, "ok", 0.1),
        (2, "patient-noise-01", "leak", 0.2),
    ]
    assert compute_cross_tenant_leaks(rows, TARGET_PATIENT_ID) == 1
    assert compute_cross_tenant_leaks(rows[:1], TARGET_PATIENT_ID) == 0
    assert format_vector_literal([0.5, -0.5]) == "[0.500000,-0.500000]"

    with pytest.raises(ValueError, match="非有限數值"):
        format_vector_literal([0.1, float("nan")])
    with pytest.raises(ValueError, match="非有限數值"):
        format_vector_literal([float("inf")])


def test_cli_dry_run_sql_markdown_and_json(
    capsys: pytest.CaptureFixture[str],
) -> None:
    exit_code = main(["--dry-run-sql", "--noise-docs", "200", "--target-docs", "8", "--k", "5"])
    assert exit_code == 0
    out = capsys.readouterr().out
    assert "未連線 PostgreSQL" in out
    assert "SET LOCAL hnsw.iterative_scan = strict_order" in out
    assert "WHERE patient_id = %s" in out
    assert "0.00%" in out

    exit_json = main(
        [
            "--dry-run-sql",
            "--format",
            "json",
            "--noise-docs",
            "200",
            "--target-docs",
            "8",
            "--k",
            "5",
        ]
    )
    assert exit_json == 0
    parsed = json.loads(capsys.readouterr().out)
    assert parsed["live_db_executed"] is False
    assert parsed["corpus"]["offline_post_filter_recall_at_k"] == 0.0
    assert parsed["corpus"]["offline_pre_filter_exact_recall_at_k"] == 1.0


def test_cli_live_mode_fails_closed_without_dsn(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.delenv("PGVECTOR_BENCH_DSN", raising=False)
    exit_code = main([])
    assert exit_code == 2
    assert "PGVECTOR_BENCH_DSN" in capsys.readouterr().err


def test_allowlisted_directories_contain_no_sql_or_csv_files() -> None:
    """守住 scripts/portfolio/checkLogic.ts 的硬性紅線：公開目錄不可有任何 .sql 或 .csv 檔。"""
    # 只掃描公開作品集涵蓋目錄（supabase/migrations/*.sql 屬私有目錄、預設不匯出）。
    for rel_dir in ("ai-eval", "python-sidecar", "docs/architecture", "scripts/portfolio"):
        target_dir = REPO_ROOT / rel_dir
        if not target_dir.is_dir():
            continue
        for file_path in target_dir.rglob("*"):
            if not file_path.is_file():
                continue
            assert file_path.suffix.lower() not in {".sql", ".csv"}, (
                f"違反作品集紅線，偵測到禁止副檔名：{file_path}"
            )
