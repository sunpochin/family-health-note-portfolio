"""
檔案用途：驗證 Track 1 真實公開藥典檢索基準之六表零個資邊界、無 .sql/.csv 產物、
          PII 遮蔽 100% 攔截、健保藥碼 0% 誤殺與 Hybrid RRF 劑量消歧優於純稠密向量。
所在層：ai-eval/tests 單元測試層。
主要關聯：family_health_note_ai_eval.public_drug_catalog_benchmark、
          ai-eval/datasets/public_drug_catalog_real_v1.jsonl、
          ai-eval/datasets/drug_retrieval_queries_v1.jsonl。
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest
from pydantic import ValidationError

from family_health_note_ai_eval.public_drug_catalog_benchmark import (
    APPROVED_EMBEDDING_MODEL,
    DATASETS_DIR,
    EMBEDDING_DIM,
    TRACK1_ZERO_PII_TABLES,
    PublicDrugCatalogEntry,
    embed_text_offline_fp16_768,
    format_public_drug_benchmark_markdown,
    load_drug_retrieval_queries,
    load_public_drug_corpus,
    pg_trgm_word_similarity,
    rank_hybrid_trgm_pgvector_rrf,
    run_public_drug_catalog_benchmark,
)

BENCHMARK_MODULE_PATH = (
    Path(__file__).resolve().parents[1]
    / "src/family_health_note_ai_eval/public_drug_catalog_benchmark.py"
)

# 預設應用程式示範種子清單（保持基準抽樣獨立中立，不與預設清單重疊）。
SEED_EXCLUDED_LICENSES = frozenset(
    {
        "衛署藥製字第037344號",
        "衛署藥輸字第025072號",
        "衛署藥輸字第022889號",
        "衛部藥輸字第026700號",
        "衛署藥製字第031168號",
        "衛署藥輸字第017577號",
        "衛署藥製字第047568號",
        "衛署藥製字第045592號",
        "衛署藥製字第056776號",
        "衛署藥製字第022816號",
        "衛署藥輸字第021531號",
        "衛署藥輸字第025451號",
    }
)


def test_ai_eval_contains_zero_sql_or_csv_files_and_rejects_meal_food_catalog() -> None:
    ai_eval_root = DATASETS_DIR.parent
    forbidden_files = [
        p.relative_to(ai_eval_root).as_posix()
        for p in ai_eval_root.rglob("*")
        if p.is_file() and ".venv" not in p.parts and p.suffix.lower() in {".sql", ".csv"}
    ]
    assert forbidden_files == []

    corpus, _ = load_public_drug_corpus()
    assert len(corpus) == 200
    sources = {entry.catalog_source for entry in corpus}
    assert sources == {"tfda", "nhi_tcm", "moa_animal"}

    for entry in corpus:
        assert entry.source_id not in SEED_EXCLUDED_LICENSES
        assert set(entry.citation_tables).issubset(TRACK1_ZERO_PII_TABLES)
        assert "meal_food_catalog_items" not in entry.citation_tables
        if "注射" in entry.dosage_form or "輸注" in entry.dosage_form:
            assert entry.route_kind in {"injection", "injection_vet"}
            assert "口服錠劑" not in entry.enriched_search_text

    sample = corpus[0].model_dump()
    sample["citation_tables"] = ("drug_products", "meal_food_catalog_items")
    with pytest.raises(ValidationError):
        PublicDrugCatalogEntry.model_validate(sample)


def test_embedded_sql_constants_are_static_parameterized_strings() -> None:
    tree = ast.parse(BENCHMARK_MODULE_PATH.read_text(encoding="utf-8"))
    sql_constants: dict[str, str] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            target = node.targets[0]
            if isinstance(target, ast.Name) and target.id.endswith("_SQL"):
                val = node.value
                if isinstance(val, ast.Call) and isinstance(val.func, ast.Attribute):
                    assert val.func.attr == "strip"
                    val = val.func.value
                assert isinstance(val, ast.Constant) and isinstance(val.value, str), (
                    f"{target.id} 必須為靜態字串常數，禁止 f-string"
                )
                sql_constants[target.id] = val.value

    assert "LIVE_HYBRID_RRF_EXPLAIN_SQL" in sql_constants
    assert "halfvec(768)" in sql_constants["CREATE_TEMP_DRUG_EMBEDDINGS_SQL"]


def test_fp16_768_quantization_and_null_vector_seamless_fallback() -> None:
    corpus, _ = load_public_drug_corpus()
    vec = embed_text_offline_fp16_768("obat darah tinggi putih segi delapan 5mg")
    assert len(vec) == EMBEDDING_DIM
    norm = sum(x * x for x in vec) ** 0.5
    assert 0.999 <= norm <= 1.001

    corpus_vecs = tuple(embed_text_offline_fp16_768(entry.enriched_search_text) for entry in corpus)
    fallback_hits = rank_hybrid_trgm_pgvector_rrf(
        "amlodipine 5mg st", None, corpus, corpus_vecs, limit=5
    )
    assert len(fallback_hits) >= 1
    assert fallback_hits[0].source_id == "衛署藥製字第044371號"

    # 對齊 PostgreSQL pg_trgm 連續區間語意：完全連續命中為 1.0，中間穿插無關詞時必須低於 1.0
    assert pg_trgm_word_similarity("foo bar", "prefix foo bar suffix") == 1.0
    intervening = pg_trgm_word_similarity("foo bar", "foo unrelatedxyz bar")
    assert 0.4 < intervening < 1.0


def test_hybrid_rrf_outperforms_legacy_trgm_and_dense_only_on_dosage_and_pii_gates() -> None:
    cases, _ = load_drug_retrieval_queries()
    assert len(cases) == 72
    assert sum(1 for c in cases if c.locale == "id") >= 24
    assert sum(1 for c in cases if c.locale == "zh") >= 24
    assert sum(1 for c in cases if c.locale == "en") >= 18
    assert sum(1 for c in cases if c.category == "adversarial_pii") == 6

    report = run_public_drug_catalog_benchmark()
    assert report.embedding_model_spec == APPROVED_EMBEDDING_MODEL
    assert report.embedding_dim == 768
    assert report.pii_scrub_pass_rate == 1.0
    assert report.nhi_code_false_redaction_rate == 0.0
    assert report.live_db_executed is False

    by_name = {m.retriever: m for m in report.metrics}
    legacy = by_name["legacy_pg_trgm_065"]
    enriched = by_name["enriched_pg_trgm_fallback"]
    dense = by_name["dense_vector_only"]
    hybrid = by_name["hybrid_trgm_pgvector_rrf"]

    # 1. 無向量降級路徑（enriched_pg_trgm_fallback）即顯著優於現行 similarity >= 0.65 舊版查詢
    assert enriched.recall_at_5 > legacy.recall_at_5 + 0.35
    assert enriched.indonesian_recall_at_5 > legacy.indonesian_recall_at_5 + 0.40

    # 2. Hybrid RRF (k=60) 兼具最高整體 Recall@5 / MRR@10，且劑量消歧顯著優於純稠密向量
    assert hybrid.recall_at_5 >= 0.90
    assert hybrid.mrr_at_10 > legacy.mrr_at_10 + 0.45
    assert hybrid.mrr_at_10 >= enriched.mrr_at_10
    assert hybrid.dosage_disambiguation_accuracy_at_1 > dense.dosage_disambiguation_accuracy_at_1
    assert hybrid.citation_grounding_rate == 1.0

    md = format_public_drug_benchmark_markdown(report)
    assert "hybrid_trgm_pgvector_rrf" in md
    assert "extensions.halfvec(768)" in md
