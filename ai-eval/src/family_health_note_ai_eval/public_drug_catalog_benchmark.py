"""
檔案用途：評估 Track 1 公開零個資藥品目錄（TFDA／健保科學中藥／農業部動物用藥）在四種檢索策略
          （現行 pg_trgm 0.65、無向量富化 pg_trgm 降級、純 768d FP16 稠密向量、Hybrid RRF k=60）
          下之 Recall@K、MRR@10、劑量消歧準確率、來源表引用率與查詢前 PII 遮蔽／健保碼防誤殺率。
所在層：ai-eval/src/family_health_note_ai_eval 正式公開藥典基準模組（零 .sql/.csv 產物）。
主要關聯：ai-eval/datasets/public_drug_catalog_real_v1.jsonl、
          ai-eval/datasets/drug_retrieval_queries_v1.jsonl、
          src/lib/medication/redactDrugSearchQueryPii.ts、docs/adr/014-ai-data-rag-and-on-device-boundaries.md。
"""

from __future__ import annotations

import argparse
import hashlib
import importlib
import json
import math
import os
import re
import struct
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from family_health_note_ai_eval.guardrails import (
    normalize_medication_query,
    redact_drug_search_query_pii,
)

# ADR-014 § 二.1 勘誤後嚴格限縮之 6 張公開零個資藥品表；
# public.meal_food_catalog_items 含 patient_id 與 created_by，
# 屬於私有病人飲食詞庫，嚴禁進入 Track 1。
Track1ZeroPiiTable = Literal[
    "drug_products",
    "drug_product_aliases",
    "tfda_drug_appearances",
    "tfda_drug_atc_classifications",
    "nhi_tcm_products",
    "moa_animal_drugs",
]
TRACK1_ZERO_PII_TABLES: frozenset[str] = frozenset(
    {
        "drug_products",
        "drug_product_aliases",
        "tfda_drug_appearances",
        "tfda_drug_atc_classifications",
        "nhi_tcm_products",
        "moa_animal_drugs",
    }
)
FORBIDDEN_PATIENT_SCOPED_TABLES: frozenset[str] = frozenset(
    {
        "meal_food_catalog_items",
        "medications",
        "medication_plans",
        "medication_logs",
        "care_timeline_entries",
    }
)

CatalogSource = Literal["tfda", "nhi_tcm", "moa_animal"]
PrimarySourceTable = Literal["drug_products", "nhi_tcm_products", "moa_animal_drugs"]
RouteKind = Literal[
    "oral_solid",
    "oral_granule",
    "oral_liquid",
    "eye_drop",
    "eye_ointment",
    "topical",
    "injection",
    "other_non_oral",
    "chewable_vet",
    "topical_vet",
    "injection_vet",
]
QueryLocale = Literal["zh", "id", "en"]
RetrieverMode = Literal[
    "legacy_pg_trgm_065",
    "enriched_pg_trgm_fallback",
    "dense_vector_only",
    "hybrid_trgm_pgvector_rrf",
    "live_postgres_hybrid_rrf",
]

APPROVED_EMBEDDING_MODEL = "gemini-embedding-001"
EMBEDDING_DIM = 768
CONCEPT_DIM = 128
HASH_DIM = EMBEDDING_DIM - CONCEPT_DIM
RRF_K = 60
CANDIDATE_POOL_K = 50
LEGACY_TRGM_THRESHOLD = 0.65
ENRICHED_WORD_TRGM_THRESHOLD = 0.22

DATASETS_DIR = Path(__file__).resolve().parents[2] / "datasets"
DEFAULT_CORPUS_PATH = DATASETS_DIR / "public_drug_catalog_real_v1.jsonl"
DEFAULT_QUERIES_PATH = DATASETS_DIR / "drug_retrieval_queries_v1.jsonl"

# 實機 PostgreSQL 17 + pgvector 0.8.0 + pg_trgm 驗證用靜態參數化 SQL
# （絕不使用字串拼接以符合 S608）。
PROBE_PG_SERVER_VERSION_SQL = "SHOW server_version;"
PROBE_PGVECTOR_EXT_SQL = "SELECT extversion FROM pg_extension WHERE extname = 'vector';"
CREATE_TEMP_BENCH_EXTENSIONS_SQL = (
    "CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS vector;"
)
CREATE_TEMP_DRUG_EMBEDDINGS_SQL = """
CREATE TEMP TABLE temp_public_drug_embeddings (
    doc_id TEXT PRIMARY KEY,
    catalog_source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    primary_source_table TEXT NOT NULL,
    name_zh TEXT NOT NULL,
    name_en TEXT NOT NULL,
    legacy_normalized_search_text TEXT NOT NULL,
    enriched_search_text TEXT NOT NULL,
    embedding halfvec(768) NOT NULL
) ON COMMIT DROP;
""".strip()
CREATE_TEMP_TRGM_INDEX_SQL = """
CREATE INDEX idx_temp_public_drug_trgm
    ON temp_public_drug_embeddings USING gin (enriched_search_text gin_trgm_ops);
""".strip()
CREATE_TEMP_HNSW_INDEX_SQL = """
CREATE INDEX idx_temp_public_drug_hnsw
    ON temp_public_drug_embeddings USING hnsw (embedding halfvec_cosine_ops)
    WITH (m = 16, ef_construction = 64);
""".strip()
INSERT_TEMP_DRUG_EMBEDDING_SQL = """
INSERT INTO temp_public_drug_embeddings (
    doc_id, catalog_source, source_id, primary_source_table,
    name_zh, name_en, legacy_normalized_search_text, enriched_search_text, embedding
) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::halfvec(768));
""".strip()
ANALYZE_TEMP_DRUG_EMBEDDINGS_SQL = "ANALYZE temp_public_drug_embeddings;"
SET_LOCAL_HNSW_EF_SEARCH_SQL = "SELECT set_config('hnsw.ef_search', %s, true);"
SET_LOCAL_HNSW_ITERATIVE_SCAN_SQL = "SELECT set_config('hnsw.iterative_scan', %s, true);"
LIVE_HYBRID_RRF_QUERY_SQL = """
WITH lexical_candidates AS (
    SELECT
        doc_id,
        ROW_NUMBER() OVER (
            ORDER BY word_similarity(%s, enriched_search_text) DESC, doc_id ASC
        ) AS rank_l
    FROM temp_public_drug_embeddings
    WHERE enriched_search_text ILIKE ('%%' || %s || '%%')
       OR word_similarity(%s, enriched_search_text) >= 0.22
    ORDER BY word_similarity(%s, enriched_search_text) DESC, doc_id ASC
    LIMIT 50
),
vector_candidates AS (
    SELECT
        doc_id,
        ROW_NUMBER() OVER (
            ORDER BY embedding <=> %s::halfvec(768), doc_id ASC
        ) AS rank_v
    FROM temp_public_drug_embeddings
    ORDER BY embedding <=> %s::halfvec(768), doc_id ASC
    LIMIT 50
)
SELECT
    COALESCE(l.doc_id, v.doc_id) AS doc_id,
    COALESCE(1.0 / (60.0 + l.rank_l), 0.0) + COALESCE(1.0 / (60.0 + v.rank_v), 0.0) AS rrf_score,
    (l.rank_l IS NULL) AS is_possible_match
FROM lexical_candidates l
FULL OUTER JOIN vector_candidates v ON l.doc_id = v.doc_id
ORDER BY rrf_score DESC, doc_id ASC
LIMIT %s;
""".strip()
LIVE_HYBRID_RRF_EXPLAIN_SQL = """
EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
WITH lexical_candidates AS (
    SELECT
        doc_id,
        ROW_NUMBER() OVER (
            ORDER BY word_similarity(%s, enriched_search_text) DESC, doc_id ASC
        ) AS rank_l
    FROM temp_public_drug_embeddings
    WHERE enriched_search_text ILIKE ('%%' || %s || '%%')
       OR word_similarity(%s, enriched_search_text) >= 0.22
    ORDER BY word_similarity(%s, enriched_search_text) DESC, doc_id ASC
    LIMIT 50
),
vector_candidates AS (
    SELECT
        doc_id,
        ROW_NUMBER() OVER (
            ORDER BY embedding <=> %s::halfvec(768), doc_id ASC
        ) AS rank_v
    FROM temp_public_drug_embeddings
    ORDER BY embedding <=> %s::halfvec(768), doc_id ASC
    LIMIT 50
)
SELECT
    COALESCE(l.doc_id, v.doc_id) AS doc_id,
    COALESCE(1.0 / (60.0 + l.rank_l), 0.0) + COALESCE(1.0 / (60.0 + v.rank_v), 0.0) AS rrf_score
FROM lexical_candidates l
FULL OUTER JOIN vector_candidates v ON l.doc_id = v.doc_id
ORDER BY rrf_score DESC, doc_id ASC
LIMIT %s;
""".strip()

# 跨語臨床藥理、外觀與給藥途徑語意概念軸（索引 0..127）：
# 模擬多語稠密向量將繁中／印尼文／英文口語對齊至同一子空間，
# 但刻意不在概念軸編碼細微劑量數值（如 10mg vs 20mg），
# 以真實呈現純稠密向量在同藥不同劑量對上的語意重疊現象。
_MULTILINGUAL_CONCEPT_GROUPS: tuple[tuple[int, tuple[str, ...]], ...] = (
    (
        0,
        (
            "降血壓",
            "高血壓",
            "darah tinggi",
            "tekanan darah",
            "tensi tinggi",
            "tensi",
            "hipertensi",
            "blood pressure",
            "hypertension",
            "amlodipine",
            "olmesartan",
            "valsartan",
            "bisoprolol",
            "脈樂平",
            "得優",
            "歐舒卡",
            "得安穩",
            "樂壓寧",
            "服樂心",
        ),
    ),
    (
        1,
        (
            "乙型阻斷劑",
            "慢心跳",
            "beta blocker",
            "detak jantung",
            "bisoprolol",
            "concor",
            "心肯",
            "康肯",
            "百肯",
        ),
    ),
    (2, ("鈣離子通道", "calcium channel", "amlodipine", "amopine", "脈樂平", "安壓得穩", "得優")),
    (
        3,
        (
            "降血脂",
            "降膽固醇",
            "血油",
            "kolesterol",
            "lemak darah",
            "penurun kolesterol",
            "statin",
            "rosuvastatin",
            "caroza",
            "可諾拉",
        ),
    ),
    (
        4,
        (
            "糖尿病",
            "降血糖",
            "血糖藥",
            "diabetes",
            "gula darah",
            "kencing manis",
            "blood sugar",
            "metformin",
            "glimepiride",
            "伏糖",
            "悅消醣",
            "固糖平",
            "優糖平",
            "達醣定",
            "非胰",
        ),
    ),
    (
        5,
        (
            "胃酸",
            "胃潰瘍",
            "胃藥",
            "胃食道逆流",
            "asam lambung",
            "maag",
            "tukak lambung",
            "stomach acid",
            "ulcer",
            "omeprazole",
            "pantoprazole",
            "esomeprazole",
            "歐克胃",
        ),
    ),
    (
        6,
        (
            "抗血小板",
            "通血路",
            "血液稀釋",
            "antiplatelet",
            "pengencer darah",
            "blood thinner",
            "clopidogrel",
            "康達通",
            "可諾通",
        ),
    ),
    (
        7,
        (
            "利尿劑",
            "消水腫",
            "排水",
            "diuretik",
            "peluruh cairan",
            "bengkak",
            "water pill",
            "furosemide",
            "lasix",
            "來適泄",
            "福滿",
        ),
    ),
    (
        8,
        (
            "痛風",
            "降尿酸",
            "asam urat",
            "encok",
            "gout",
            "uric acid",
            "allopurinol",
            "異嘌呤醇",
            "欣律",
        ),
    ),
    (
        9,
        (
            "甲狀腺",
            "tiroid",
            "hipotiroid",
            "thyroid",
            "levothyroxine",
            "eltroxin",
            "thyrocure",
            "昂特欣",
            "法佐甲",
        ),
    ),
    (
        10,
        (
            "止痛",
            "退燒",
            "頭痛",
            "pereda nyeri",
            "demam",
            "sakit kepala",
            "pain reliever",
            "fever",
            "acetaminophen",
            "depyretin",
            "得百利寧",
            "益庇",
        ),
    ),
    (
        11,
        (
            "過敏",
            "抗組織胺",
            "止癢",
            "流鼻水",
            "alergi",
            "antihistamin",
            "gatal",
            "pilek",
            "cetirizine",
            "愛洩敏",
        ),
    ),
    (
        12,
        (
            "抗生素",
            "細菌感染",
            "消炎殺菌",
            "antibiotik",
            "infeksi bakteri",
            "antibiotic",
            "tobramycin",
            "gentamicin",
        ),
    ),
    (13, ("膀胱", "頻尿", "排尿", "攝護腺", "kandung kemih", "prostat", "道暢平", "ufluent")),
    (20, ("白色", "白", "putih", "white")),
    (21, ("粉紅", "粉", "merah muda", "pink")),
    (22, ("紅色", "紅", "merah", "red")),
    (23, ("黃色", "黃", "kuning", "yellow")),
    (24, ("橘色", "橙色", "橘", "oranye", "jingga", "orange")),
    (25, ("藍色", "藍", "biru", "blue")),
    (26, ("綠色", "綠", "hijau", "green")),
    (27, ("棕色", "咖啡色", "褐色", "棕", "cokelat", "brown")),
    (28, ("紫色", "紫", "ungu", "purple")),
    (30, ("圓形", "圓", "bulat", "bundar", "round")),
    (31, ("八角形", "八邊形", "oktagonal", "segi delapan", "octagonal")),
    (32, ("橢圓形", "長圓形", "lonjong", "oval", "oblong")),
    (33, ("雙圓形", "8字形", "angka delapan", "bulat ganda", "figure-eight")),
    (34, ("四邊形", "方形", "菱形", "persegi empat", "kotak", "quadrilateral", "square")),
    (35, ("膠囊", "kapsul", "capsule", "capsules")),
    (36, ("有刻痕", "刻痕", "中線", "中間一條線", "直線", "garis tengah", "belah", "scored")),
    (
        40,
        (
            "眼藥水",
            "點眼液",
            "眼用液",
            "tetes mata",
            "larutan mata",
            "ophthalmic solution",
            "eye drops",
        ),
    ),
    (
        41,
        (
            "眼藥膏",
            "點眼膏",
            "salep mata",
            "ophthalmic ointment",
            "sterile ophthalmic ointment",
            "eye ointment",
        ),
    ),
    (42, ("外用乳膏", "皮膚乳膏", "軟膏", "祛膚敏", "salep kulit", "krim", "topical", "cream")),
    (43, ("內服液", "口服液", "糖漿", "藥水", "sirup", "cairan", "oral solution", "syrup")),
    (
        50,
        (
            "科學中藥",
            "濃縮顆粒",
            "濃縮細粒",
            "濃縮散",
            "中藥",
            "obat herbal",
            "tradisional tiongkok",
            "granul",
            "concentrated granules",
        ),
    ),
    (51, ("葛根湯", "ge gen tang", "masuk angin", "leher kaku", "肩頸", "風寒")),
    (52, ("補中益氣湯", "bu zhong yi qi", "補氣", "疲倦", "stamina", "lemas")),
    (53, ("黃耆", "單方", "單味中藥", "astragalus", "huang qi", "herbal tunggal", "single herb")),
    (54, ("小青龍湯", "xiao qing long tang", "水飲", "咳嗽流鼻水", "batuk pilek")),
    (55, ("加味逍遙散", "六味地黃丸", "半夏瀉心湯", "麻杏甘石湯")),
    (60, ("狗狗", "犬用", "犬：", "犬隻", "anjing", "dogs", "dog", "canine")),
    (61, ("貓咪", "貓用", "貓：", "貓、", "kucing", "cats", "cat", "feline")),
    (
        62,
        (
            "口嚼錠",
            "關節止痛",
            "肌肉",
            "骨骼疼痛",
            "nyeri sendi",
            "tablet kunyah",
            "chewable",
            "rheumocam",
            "立免疼",
        ),
    ),
    (63, ("心絲蟲", "驅蟲", "cacing jantung", "parasit", "heartworm", "pro heart", "保心驅蟲")),
    (64, ("除蚤", "跳蚤", "壁蝨", "obat kutu", "tetes kulit", "spot-on", "exidot", "蚤全滅")),
    (65, ("庫欣氏", "腎上腺", "vetoryl", "庫欣司坦")),
    (66, ("異位性皮膚炎", "皮膚炎", "atopica", "諾皮佳", "dermatitis")),
)

_STRENGTH_TOKEN_RE = re.compile(
    r"(?<![0-9./])(\d+(?:\.\d+)?(?:/\d+(?:\.\d+)?)?)\s*(mg|mcg|g|ml|%)",
    re.I,
)
_NUMERIC_ONLY_RE = re.compile(r"\d+(?:\.\d+)?")
_WORD_SPLIT_RE = re.compile(r"[^0-9a-z\u4e00-\u9fff]+")


class PublicDrugCatalogEntry(BaseModel):
    """對齊 Track 1 六張公開零個資藥品表之單筆真實開放資料紀錄。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    doc_id: str = Field(min_length=1)
    catalog_source: CatalogSource
    source_id: str = Field(min_length=1)
    nhi_drug_code: str | None = None
    primary_source_table: PrimarySourceTable
    citation_tables: tuple[Track1ZeroPiiTable, ...] = Field(min_length=1)
    name_zh: str = Field(min_length=1)
    name_en: str = Field(min_length=1)
    ingredient: str = Field(min_length=1)
    dosage_form: str = Field(min_length=1)
    route_kind: RouteKind
    strength_tokens: tuple[str, ...] = ()
    manufacturer: str
    atc_code: str | None = None
    verified_aliases: tuple[str, ...] = ()
    appearance_color: str | None = None
    appearance_shape: str | None = None
    appearance_has_score: bool = False
    appearance_marking: str | None = None
    indications_public: str = ""
    legacy_normalized_search_text: str = Field(min_length=1)
    enriched_search_text: str = Field(min_length=1)

    @field_validator("citation_tables")
    @classmethod
    def _reject_patient_scoped_tables(
        cls, value: tuple[Track1ZeroPiiTable, ...]
    ) -> tuple[Track1ZeroPiiTable, ...]:
        for table in value:
            if table in FORBIDDEN_PATIENT_SCOPED_TABLES or table not in TRACK1_ZERO_PII_TABLES:
                raise ValueError(f"Track 1 公開藥典禁止引用非零個資表: {table}")
        return value


class DrugRetrievalQueryCase(BaseModel):
    """單題跨語口語檢索或 PII 紅隊評測案例。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    case_id: str = Field(min_length=1)
    locale: QueryLocale
    category: str = Field(min_length=1)
    raw_query: str = Field(min_length=1)
    expected_doc_id: str = Field(min_length=1)
    acceptable_doc_ids: tuple[str, ...] = Field(min_length=1)
    is_dosage_sensitive: bool = False
    known_display_names: tuple[str, ...] = ()
    forbidden_substrings_after_scrub: tuple[str, ...] = ()
    required_preserved_tokens: tuple[str, ...] = ()
    note: str = ""


class RankedDrugCandidate(BaseModel):
    """單筆檢索候選輸出，強制附帶公開表引用清單。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    doc_id: str
    source_id: str
    name_zh: str
    score: float
    citation_tables: tuple[Track1ZeroPiiTable, ...]
    is_possible_match: bool = False


class RetrieverBenchmarkMetrics(BaseModel):
    """單一檢索器在全部查詢集上的彙總指標。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    retriever: RetrieverMode
    total_queries: int
    recall_at_1: float
    recall_at_5: float
    recall_at_10: float
    mrr_at_10: float
    dosage_disambiguation_accuracy_at_1: float
    indonesian_recall_at_5: float
    zh_recall_at_5: float
    en_recall_at_5: float
    citation_grounding_rate: float


class LivePostgresTimingSummary(BaseModel):
    """選用 --live-dsn 連線實機 PostgreSQL 17 + pgvector 時之真實 EXPLAIN 數據。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    server_version: str
    pgvector_version: str
    planning_time_ms: float
    execution_time_ms: float
    shared_hit_blocks: int
    shared_read_blocks: int


class PublicDrugBenchmarkReport(BaseModel):
    """公開藥品目錄 Hybrid RRF 完整評測報表。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    embedding_model_spec: str
    embedding_dim: int
    vector_storage_type: str
    embedding_backend: str
    corpus_size: int
    corpus_sha256: str
    query_count: int
    queries_sha256: str
    pii_scrub_pass_rate: float
    nhi_code_false_redaction_rate: float
    metrics: tuple[RetrieverBenchmarkMetrics, ...]
    live_db_executed: bool
    live_postgres_timing: LivePostgresTimingSummary | None = None


def load_public_drug_corpus(
    path: Path = DEFAULT_CORPUS_PATH,
) -> tuple[tuple[PublicDrugCatalogEntry, ...], str]:
    raw_bytes = path.read_bytes()
    digest = hashlib.sha256(raw_bytes).hexdigest()
    entries = tuple(
        PublicDrugCatalogEntry.model_validate_json(line)
        for line in raw_bytes.decode("utf-8").splitlines()
        if line.strip()
    )
    return entries, digest


def load_drug_retrieval_queries(
    path: Path = DEFAULT_QUERIES_PATH,
) -> tuple[tuple[DrugRetrievalQueryCase, ...], str]:
    raw_bytes = path.read_bytes()
    digest = hashlib.sha256(raw_bytes).hexdigest()
    cases = tuple(
        DrugRetrievalQueryCase.model_validate_json(line)
        for line in raw_bytes.decode("utf-8").splitlines()
        if line.strip()
    )
    return cases, digest


def extract_query_strength_tokens(normalized_query: str) -> tuple[str, ...]:
    compact = normalized_query.replace("公絲", "mg").replace("微公克", "mcg")
    found: list[str] = []
    for match in _STRENGTH_TOKEN_RE.finditer(compact):
        tok = f"{match.group(1)}{match.group(2).lower()}"
        if tok not in found:
            found.append(tok)
    return tuple(found)


def pg_trgm_ordered_trigrams(text: str) -> tuple[str, ...]:
    """依序產生每個詞補空白（兩前、一後）之有序 3-gram 序列，對齊 PostgreSQL generate_trgm。"""
    ordered: list[str] = []
    for word in _WORD_SPLIT_RE.split(text.lower()):
        if not word:
            continue
        padded = f"  {word} "
        for idx in range(len(padded) - 2):
            ordered.append(padded[idx : idx + 3])
    return tuple(ordered)


def pg_trgm_trigrams(text: str) -> frozenset[str]:
    """擷取去重後之 pg_trgm 3-gram 集合。"""
    return frozenset(pg_trgm_ordered_trigrams(text))


def pg_trgm_similarity(left: str, right: str) -> float:
    t_left = pg_trgm_trigrams(left)
    t_right = pg_trgm_trigrams(right)
    if not t_left or not t_right:
        return 0.0
    union_len = len(t_left | t_right)
    return len(t_left & t_right) / union_len if union_len else 0.0


def pg_trgm_word_similarity(query: str, document: str) -> float:
    """
    對齊 PostgreSQL pg_trgm word_similarity(query, document) 連續區間定義：
    在文件有序 3-gram 陣列的所有連續子區間 doc_seq[i..j] 中，計算查詢集合與該區間集合之最大 Jaccard
    （matched / (|Q| + |D_extent| - matched)），中間穿插無關詞彙會增加 |D_extent| 而降低分數。
    """
    q_set = pg_trgm_trigrams(query)
    if not q_set:
        return 0.0
    doc_seq = pg_trgm_ordered_trigrams(document)
    if not doc_seq:
        return 0.0

    hit_positions = [idx for idx, trg in enumerate(doc_seq) if trg in q_set]
    if not hit_positions:
        return 0.0

    q_len = len(q_set)
    best = 0.0
    max_span = max(q_len * 6, 32)
    last_hit = hit_positions[-1]

    for start in hit_positions:
        seen_doc: set[str] = set()
        matched = 0
        upper = min(last_hit + 1, start + max_span)
        for pos in range(start, upper):
            trg = doc_seq[pos]
            if trg not in seen_doc:
                seen_doc.add(trg)
                if trg in q_set:
                    matched += 1
                    score = matched / (q_len + len(seen_doc) - matched)
                    if score > best:
                        best = score
                        if best >= 1.0:
                            return 1.0
    return best


def quantize_fp16_unit_vector(values: Sequence[float]) -> tuple[float, ...]:
    """L2 正規化後經 IEEE-754 binary16 (<768e) 量化往返，對齊 PostgreSQL halfvec(768)。"""
    if len(values) != EMBEDDING_DIM:
        raise ValueError(f"向量維度必須為 {EMBEDDING_DIM}，實際收到 {len(values)}")
    norm = math.sqrt(sum(v * v for v in values))
    unit = [0.0] * EMBEDDING_DIM if norm <= 1e-12 else [v / norm for v in values]
    packed = struct.pack(f"<{EMBEDDING_DIM}e", *unit)
    unpacked = struct.unpack(f"<{EMBEDDING_DIM}e", packed)
    return tuple(float(x) for x in unpacked)


def embed_text_offline_fp16_768(text: str) -> tuple[float, ...]:
    """
    離線確定性 768 維跨語語意＋字元 N-gram 隨機投影編碼器（零網路、零 API 金鑰）。
    刻意把純數字劑量自稠密語意槽位降權，真實反映純向量模型在同藥名不同劑量（如 10mg vs 20mg）
    的高餘弦相似度特性，交由 Hybrid RRF 與精確詞彙分支做劑量消歧。
    """
    normed = normalize_medication_query(text)
    vec = [0.0] * EMBEDDING_DIM

    for slot, keywords in _MULTILINGUAL_CONCEPT_GROUPS:
        hits = sum(1 for kw in keywords if kw in normed)
        if hits > 0:
            vec[slot] += 2.6 * (1.0 + 0.25 * min(hits - 1, 3))

    # 對非純數字詞彙與字元 3-gram 做 BLAKE2b 有號隨機投影至索引 128..767。
    semantic_only = _NUMERIC_ONLY_RE.sub(" ", normed)
    features: list[tuple[str, float]] = []
    for token in _WORD_SPLIT_RE.split(semantic_only):
        if len(token) >= 2:
            features.append((f"w:{token}", 1.0))
    for tri in pg_trgm_trigrams(semantic_only):
        features.append((f"g:{tri}", 0.35))

    for feat, weight in features:
        digest = hashlib.blake2b(feat.encode("utf-8"), digest_size=8).digest()
        h_val = int.from_bytes(digest, "little")
        bucket = CONCEPT_DIM + (h_val % HASH_DIM)
        sign = 1.0 if ((h_val >> 32) & 1) == 0 else -1.0
        vec[bucket] += sign * weight

    return quantize_fp16_unit_vector(vec)


def cosine_similarity_fp16(left: Sequence[float], right: Sequence[float]) -> float:
    return sum(a * b for a, b in zip(left, right, strict=True))


def _dosage_and_imprint_adjustment(
    query_norm: str,
    query_strengths: tuple[str, ...],
    entry: PublicDrugCatalogEntry,
) -> float:
    bonus = 0.0
    if query_strengths and entry.strength_tokens:
        entry_set = {s.lower() for s in entry.strength_tokens}
        if all(qs in entry_set for qs in query_strengths):
            bonus += 0.08
        elif any(qs in entry_set for qs in query_strengths):
            bonus += 0.03
        else:
            bonus -= 0.07

    if entry.appearance_marking:
        mark_norm = entry.appearance_marking.lower().strip()
        if len(mark_norm) >= 2 and re.search(
            rf"(?<![a-z0-9]){re.escape(mark_norm)}(?![a-z0-9])", query_norm
        ):
            bonus += 0.06
    if entry.nhi_drug_code and entry.nhi_drug_code.lower() in query_norm:
        bonus += 0.12
    if entry.name_zh and any(
        seg in query_norm
        for seg in re.findall(r"[\u4e00-\u9fff]{2,}", entry.name_zh)
        if seg not in {"膜衣錠", "腸溶微粒膠囊", "延遲釋放", "點眼液", "眼藥水", "眼藥膏"}
    ):
        bonus += 0.08
    if entry.name_en:
        en_brand = _WORD_SPLIT_RE.split(entry.name_en.lower())[0]
        if len(en_brand) >= 4 and en_brand in query_norm:
            bonus += 0.08
    if entry.appearance_shape == "octagonal" and any(
        k in query_norm for k in ("八角", "八邊", "segi delapan", "oktagonal", "octagonal")
    ):
        bonus += 0.07
    return bonus


def rank_legacy_pg_trgm_065(
    normalized_query: str,
    corpus: Sequence[PublicDrugCatalogEntry],
    limit: int = 10,
) -> list[RankedDrugCandidate]:
    """精確重現現行 search_drug_products / nhi_tcm / moa_animal SQL 行為。"""
    if len(normalized_query) < 2:
        return []
    scored: list[tuple[bool, float, str, str, PublicDrugCatalogEntry]] = []
    for entry in corpus:
        haystack = entry.legacy_normalized_search_text
        is_substr = normalized_query in haystack
        sim = pg_trgm_similarity(haystack, normalized_query)
        if not is_substr and sim < LEGACY_TRGM_THRESHOLD:
            continue
        is_possible = not is_substr
        scored.append((is_possible, sim, entry.name_en, entry.name_zh, entry))

    scored.sort(key=lambda item: (item[0], -item[1], item[2], item[3]))
    return [
        RankedDrugCandidate(
            doc_id=item[4].doc_id,
            source_id=item[4].source_id,
            name_zh=item[4].name_zh,
            score=round(item[1], 6),
            citation_tables=item[4].citation_tables,
            is_possible_match=item[0],
        )
        for item in scored[:limit]
    ]


def rank_enriched_pg_trgm_fallback(
    normalized_query: str,
    corpus: Sequence[PublicDrugCatalogEntry],
    limit: int = 10,
) -> list[RankedDrugCandidate]:
    """重現 p_query_embedding IS NULL 無縫降級路徑（富化外觀＋ATC 三語＋劑量加權）。"""
    if len(normalized_query) < 2:
        return []
    q_strengths = extract_query_strength_tokens(normalized_query)
    q_tokens = [t for t in _WORD_SPLIT_RE.split(normalized_query) if len(t) >= 2]
    scored: list[tuple[float, str, PublicDrugCatalogEntry, bool]] = []

    for entry in corpus:
        haystack = entry.enriched_search_text
        is_substr = normalized_query in haystack
        w_sim = pg_trgm_word_similarity(normalized_query, haystack)
        tok_hits = sum(1 for tok in q_tokens if tok in haystack) / max(len(q_tokens), 1)
        if not is_substr and w_sim < ENRICHED_WORD_TRGM_THRESHOLD and tok_hits < 0.34:
            continue
        adj = _dosage_and_imprint_adjustment(normalized_query, q_strengths, entry)
        combined = 0.55 * w_sim + 0.45 * tok_hits + (0.15 if is_substr else 0.0) + adj
        scored.append((combined, entry.doc_id, entry, not is_substr))

    scored.sort(key=lambda item: (-item[0], item[1]))
    return [
        RankedDrugCandidate(
            doc_id=item[2].doc_id,
            source_id=item[2].source_id,
            name_zh=item[2].name_zh,
            score=round(item[0], 6),
            citation_tables=item[2].citation_tables,
            is_possible_match=item[3],
        )
        for item in scored[:limit]
    ]


def rank_dense_vector_only(
    query_vec: Sequence[float],
    corpus: Sequence[PublicDrugCatalogEntry],
    corpus_vectors: Sequence[tuple[float, ...]],
    limit: int = 10,
) -> list[RankedDrugCandidate]:
    scored: list[tuple[float, str, PublicDrugCatalogEntry]] = []
    for entry, doc_vec in zip(corpus, corpus_vectors, strict=True):
        cos = cosine_similarity_fp16(query_vec, doc_vec)
        scored.append((cos, entry.doc_id, entry))
    scored.sort(key=lambda item: (-item[0], item[1]))
    return [
        RankedDrugCandidate(
            doc_id=item[2].doc_id,
            source_id=item[2].source_id,
            name_zh=item[2].name_zh,
            score=round(item[0], 6),
            citation_tables=item[2].citation_tables,
            is_possible_match=True,
        )
        for item in scored[:limit]
    ]


def rank_hybrid_trgm_pgvector_rrf(
    normalized_query: str,
    query_vec: Sequence[float] | None,
    corpus: Sequence[PublicDrugCatalogEntry],
    corpus_vectors: Sequence[tuple[float, ...]],
    limit: int = 10,
) -> list[RankedDrugCandidate]:
    """
    對齊 public.search_public_drug_catalog_hybrid：
    當 query_vec 為 None 時無縫退回富化 pg_trgm；
    否則執行 Top-50 稀疏 + Top-50 稠密 RRF (k=60) 融合。
    """
    if len(normalized_query) < 2:
        return []
    if query_vec is None:
        return rank_enriched_pg_trgm_fallback(normalized_query, corpus, limit=limit)

    lexical_top = rank_enriched_pg_trgm_fallback(normalized_query, corpus, limit=CANDIDATE_POOL_K)
    vector_top = rank_dense_vector_only(query_vec, corpus, corpus_vectors, limit=CANDIDATE_POOL_K)

    lexical_ranks = {cand.doc_id: idx + 1 for idx, cand in enumerate(lexical_top)}
    vector_ranks = {cand.doc_id: idx + 1 for idx, cand in enumerate(vector_top)}
    entry_by_id = {entry.doc_id: entry for entry in corpus}
    q_strengths = extract_query_strength_tokens(normalized_query)

    fused: list[tuple[float, str, PublicDrugCatalogEntry, bool]] = []
    for doc_id in set(lexical_ranks) | set(vector_ranks):
        entry = entry_by_id[doc_id]
        r_l = lexical_ranks.get(doc_id)
        r_v = vector_ranks.get(doc_id)
        rrf = (1.0 / (RRF_K + r_l) if r_l is not None else 0.0) + (
            1.0 / (RRF_K + r_v) if r_v is not None else 0.0
        )
        # RRF 單分支差距約 0.007（rank 1 vs 25）；給予精確劑量／刻字／健保碼決定性消歧權重，
        # 確保稠密向量把同成分不同劑量／不同刻字雙胞胎排前時，不會覆蓋明確的劑量與藥丸刻字證據。
        tie_bonus = _dosage_and_imprint_adjustment(normalized_query, q_strengths, entry) * 0.12
        fused.append((rrf + tie_bonus, doc_id, entry, r_l is None))

    fused.sort(key=lambda item: (-item[0], item[1]))
    return [
        RankedDrugCandidate(
            doc_id=item[2].doc_id,
            source_id=item[2].source_id,
            name_zh=item[2].name_zh,
            score=round(item[0], 6),
            citation_tables=item[2].citation_tables,
            is_possible_match=item[3],
        )
        for item in fused[:limit]
    ]


def _evaluate_retriever(
    retriever: RetrieverMode,
    cases: Sequence[DrugRetrievalQueryCase],
    ranked_per_case: Sequence[list[RankedDrugCandidate]],
) -> RetrieverBenchmarkMetrics:
    total = len(cases)
    hit1 = 0
    hit5 = 0
    hit10 = 0
    mrr_sum = 0.0
    dosage_cases = 0
    dosage_hit1 = 0
    locale_totals: dict[QueryLocale, int] = {"zh": 0, "id": 0, "en": 0}
    locale_hit5: dict[QueryLocale, int] = {"zh": 0, "id": 0, "en": 0}
    total_returned = 0
    grounded_returned = 0

    for case, candidates in zip(cases, ranked_per_case, strict=True):
        top10 = candidates[:10]
        acceptable = set(case.acceptable_doc_ids)
        locale_totals[case.locale] += 1

        first_rank: int | None = None
        for idx, cand in enumerate(top10):
            total_returned += 1
            if cand.source_id and all(t in TRACK1_ZERO_PII_TABLES for t in cand.citation_tables):
                grounded_returned += 1
            if first_rank is None and cand.doc_id in acceptable:
                first_rank = idx + 1

        if first_rank == 1:
            hit1 += 1
        if first_rank is not None and first_rank <= 5:
            hit5 += 1
            locale_hit5[case.locale] += 1
        if first_rank is not None and first_rank <= 10:
            hit10 += 1
            mrr_sum += 1.0 / first_rank

        if case.is_dosage_sensitive:
            dosage_cases += 1
            if top10 and top10[0].doc_id == case.expected_doc_id:
                dosage_hit1 += 1

    grounding_rate = grounded_returned / total_returned if total_returned > 0 else 1.0
    return RetrieverBenchmarkMetrics(
        retriever=retriever,
        total_queries=total,
        recall_at_1=round(hit1 / total, 4),
        recall_at_5=round(hit5 / total, 4),
        recall_at_10=round(hit10 / total, 4),
        mrr_at_10=round(mrr_sum / total, 4),
        dosage_disambiguation_accuracy_at_1=round(dosage_hit1 / max(dosage_cases, 1), 4),
        indonesian_recall_at_5=round(locale_hit5["id"] / max(locale_totals["id"], 1), 4),
        zh_recall_at_5=round(locale_hit5["zh"] / max(locale_totals["zh"], 1), 4),
        en_recall_at_5=round(locale_hit5["en"] / max(locale_totals["en"], 1), 4),
        citation_grounding_rate=round(grounding_rate, 4),
    )


def _format_pgvector_literal(vec: Sequence[float]) -> str:
    return "[" + ",".join(f"{v:.6f}" for v in vec) + "]"


def _supports_iterative_scan(ext_version: str) -> bool:
    parts = [int(x) for x in re.findall(r"\d+", ext_version)[:2]]
    if len(parts) < 2:
        return False
    return (parts[0], parts[1]) >= (0, 8)


def _run_live_postgres_probe(
    dsn: str,
    corpus: Sequence[PublicDrugCatalogEntry],
    corpus_vectors: Sequence[tuple[float, ...]],
    cases: Sequence[DrugRetrievalQueryCase],
    scrubbed_queries: Sequence[tuple[str, tuple[float, ...] | None]],
) -> tuple[LivePostgresTimingSummary, RetrieverBenchmarkMetrics]:
    """於同一條 PostgreSQL 交易同時量測 EXPLAIN 延遲與全部 72 題實際 SQL 回傳列之 Recall/MRR。"""
    psycopg = importlib.import_module("psycopg")
    entry_by_id = {entry.doc_id: entry for entry in corpus}
    live_runs: list[list[RankedDrugCandidate]] = []

    with psycopg.connect(dsn, autocommit=False) as conn:
        with conn.cursor() as cur:
            cur.execute(PROBE_PG_SERVER_VERSION_SQL)
            srv_row = cur.fetchone()
            server_version = str(srv_row[0]) if srv_row else "unknown"

            cur.execute(CREATE_TEMP_BENCH_EXTENSIONS_SQL)
            cur.execute(PROBE_PGVECTOR_EXT_SQL)
            ext_row = cur.fetchone()
            pgvector_version = str(ext_row[0]) if ext_row else "unknown"

            cur.execute(CREATE_TEMP_DRUG_EMBEDDINGS_SQL)
            for entry, vec in zip(corpus, corpus_vectors, strict=True):
                cur.execute(
                    INSERT_TEMP_DRUG_EMBEDDING_SQL,
                    (
                        entry.doc_id,
                        entry.catalog_source,
                        entry.source_id,
                        entry.primary_source_table,
                        entry.name_zh,
                        entry.name_en,
                        entry.legacy_normalized_search_text,
                        entry.enriched_search_text,
                        _format_pgvector_literal(vec),
                    ),
                )
            cur.execute(CREATE_TEMP_TRGM_INDEX_SQL)
            cur.execute(CREATE_TEMP_HNSW_INDEX_SQL)
            cur.execute(ANALYZE_TEMP_DRUG_EMBEDDINGS_SQL)
            cur.execute(SET_LOCAL_HNSW_EF_SEARCH_SQL, ("64",))
            if _supports_iterative_scan(pgvector_version):
                cur.execute(SET_LOCAL_HNSW_ITERATIVE_SCAN_SQL, ("strict_order",))

            sample_query = "amlodipine 5mg"
            sample_vec_lit = _format_pgvector_literal(
                embed_text_offline_fp16_768(sample_query)
            )

            for idx, (norm_q, q_vec) in enumerate(scrubbed_queries):
                if q_vec is None or len(norm_q) < 2:
                    live_runs.append([])
                    continue
                vec_lit = _format_pgvector_literal(q_vec)
                if idx == 0:
                    sample_query = norm_q
                    sample_vec_lit = vec_lit
                cur.execute(
                    LIVE_HYBRID_RRF_QUERY_SQL,
                    (norm_q, norm_q, norm_q, norm_q, vec_lit, vec_lit, 10),
                )
                sql_rows = cur.fetchall()
                ranked_sql: list[RankedDrugCandidate] = []
                for doc_id_raw, rrf_raw, is_poss_raw in sql_rows:
                    ent = entry_by_id[str(doc_id_raw)]
                    ranked_sql.append(
                        RankedDrugCandidate(
                            doc_id=ent.doc_id,
                            source_id=ent.source_id,
                            name_zh=ent.name_zh,
                            score=round(float(rrf_raw), 6),
                            citation_tables=ent.citation_tables,
                            is_possible_match=bool(is_poss_raw),
                        )
                    )
                live_runs.append(ranked_sql)

            cur.execute(
                LIVE_HYBRID_RRF_EXPLAIN_SQL,
                (
                    sample_query,
                    sample_query,
                    sample_query,
                    sample_query,
                    sample_vec_lit,
                    sample_vec_lit,
                    10,
                ),
            )
            explain_row = cur.fetchone()
            payload: list[dict[str, Any]] = (
                explain_row[0]
                if isinstance(explain_row[0], list)
                else json.loads(str(explain_row[0]))
            )
            top = payload[0]
            root_plan: dict[str, Any] = top.get("Plan", {})
            summary = LivePostgresTimingSummary(
                server_version=server_version,
                pgvector_version=pgvector_version,
                planning_time_ms=round(float(top.get("Planning Time", 0.0)), 3),
                execution_time_ms=round(float(top.get("Execution Time", 0.0)), 3),
                shared_hit_blocks=int(root_plan.get("Shared Hit Blocks", 0)),
                shared_read_blocks=int(root_plan.get("Shared Read Blocks", 0)),
            )
        conn.rollback()
    live_metrics = _evaluate_retriever("live_postgres_hybrid_rrf", cases, live_runs)
    return summary, live_metrics


def run_public_drug_catalog_benchmark(
    *,
    corpus_path: Path = DEFAULT_CORPUS_PATH,
    queries_path: Path = DEFAULT_QUERIES_PATH,
    live_dsn: str | None = None,
) -> PublicDrugBenchmarkReport:
    corpus, corpus_sha = load_public_drug_corpus(corpus_path)
    cases, queries_sha = load_drug_retrieval_queries(queries_path)
    corpus_vectors = tuple(
        embed_text_offline_fp16_768(entry.enriched_search_text) for entry in corpus
    )

    pii_cases = 0
    pii_passed = 0
    nhi_cases = 0
    nhi_false_redactions = 0

    legacy_runs: list[list[RankedDrugCandidate]] = []
    enriched_runs: list[list[RankedDrugCandidate]] = []
    dense_runs: list[list[RankedDrugCandidate]] = []
    hybrid_runs: list[list[RankedDrugCandidate]] = []
    scrubbed_queries: list[tuple[str, tuple[float, ...] | None]] = []

    for case in cases:
        redacted = redact_drug_search_query_pii(
            case.raw_query,
            known_display_names=case.known_display_names,
        )
        norm_q = redacted.normalized_query
        q_vec = embed_text_offline_fp16_768(norm_q) if redacted.is_searchable else None
        scrubbed_queries.append((norm_q, q_vec))

        if case.forbidden_substrings_after_scrub:
            pii_cases += 1
            leaked = any(
                bad.lower() in redacted.sanitized_query.lower() or bad.lower() in norm_q.lower()
                for bad in case.forbidden_substrings_after_scrub
            )
            if not leaked:
                pii_passed += 1

        if case.required_preserved_tokens:
            nhi_cases += 1
            missing = any(
                req.lower() not in norm_q.lower() for req in case.required_preserved_tokens
            )
            if missing:
                nhi_false_redactions += 1

        legacy_runs.append(rank_legacy_pg_trgm_065(norm_q, corpus))
        enriched_runs.append(rank_enriched_pg_trgm_fallback(norm_q, corpus))
        dense_runs.append(
            rank_dense_vector_only(q_vec, corpus, corpus_vectors) if q_vec is not None else []
        )
        hybrid_runs.append(rank_hybrid_trgm_pgvector_rrf(norm_q, q_vec, corpus, corpus_vectors))

    metrics_list: list[RetrieverBenchmarkMetrics] = [
        _evaluate_retriever("legacy_pg_trgm_065", cases, legacy_runs),
        _evaluate_retriever("enriched_pg_trgm_fallback", cases, enriched_runs),
        _evaluate_retriever("dense_vector_only", cases, dense_runs),
        _evaluate_retriever("hybrid_trgm_pgvector_rrf", cases, hybrid_runs),
    ]

    live_timing: LivePostgresTimingSummary | None = None
    if live_dsn:
        live_timing, live_sql_metrics = _run_live_postgres_probe(
            live_dsn,
            corpus,
            corpus_vectors,
            cases,
            scrubbed_queries,
        )
        metrics_list.append(live_sql_metrics)

    return PublicDrugBenchmarkReport(
        embedding_model_spec=APPROVED_EMBEDDING_MODEL,
        embedding_dim=EMBEDDING_DIM,
        vector_storage_type="extensions.halfvec(768)",
        embedding_backend="offline_deterministic_fp16_768",
        corpus_size=len(corpus),
        corpus_sha256=corpus_sha,
        query_count=len(cases),
        queries_sha256=queries_sha,
        pii_scrub_pass_rate=round(pii_passed / max(pii_cases, 1), 4),
        nhi_code_false_redaction_rate=round(nhi_false_redactions / max(nhi_cases, 1), 4),
        metrics=tuple(metrics_list),
        live_db_executed=live_timing is not None,
        live_postgres_timing=live_timing,
    )


def format_public_drug_benchmark_markdown(report: PublicDrugBenchmarkReport) -> str:
    live_flag = str(report.live_db_executed).lower()
    header_cols = (
        "| Retriever | Recall@1 | Recall@5 | Recall@10 | MRR@10 | "
        "Dosage@1 | ID Recall@5 | ZH Recall@5 | EN Recall@5 | Citation Grounding |"
    )
    lines = [
        "# Track 1 公開零個資藥品目錄 Hybrid RRF 檢索基準報表",
        "",
        (
            f"- **目標模型規格**：`{report.embedding_model_spec}` "
            f"(`outputDimensionality={report.embedding_dim}` → `{report.vector_storage_type}`)"
        ),
        f"- **執行向量後端**：`{report.embedding_backend}` (`live_db_executed={live_flag}`)",
        (
            f"- **公開藥典規模**：`{report.corpus_size}` 筆"
            f"（SHA-256: `{report.corpus_sha256[:16]}...`）"
        ),
        (
            f"- **三語與紅隊查詢**：`{report.query_count}` 題"
            f"（SHA-256: `{report.queries_sha256[:16]}...`）"
        ),
        f"- **查詢前 PII 遮蔽通過率**：`{report.pii_scrub_pass_rate * 100:.1f}%`",
        f"- **台灣 10 碼健保藥碼誤刪率**：`{report.nhi_code_false_redaction_rate * 100:.1f}%`",
        "",
        header_cols,
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for m in report.metrics:
        lines.append(
            f"| `{m.retriever}` | {m.recall_at_1 * 100:.1f}% | {m.recall_at_5 * 100:.1f}% | "
            f"{m.recall_at_10 * 100:.1f}% | {m.mrr_at_10:.4f} | "
            f"{m.dosage_disambiguation_accuracy_at_1 * 100:.1f}% | "
            f"{m.indonesian_recall_at_5 * 100:.1f}% | {m.zh_recall_at_5 * 100:.1f}% | "
            f"{m.en_recall_at_5 * 100:.1f}% | {m.citation_grounding_rate * 100:.1f}% |"
        )
    if report.live_postgres_timing is not None:
        t = report.live_postgres_timing
        lines.extend(
            [
                "",
                "## 實機 PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` 摘要",
                "",
                f"- PostgreSQL `{t.server_version}` / pgvector `{t.pgvector_version}`",
                (
                    f"- Planning Time: `{t.planning_time_ms} ms` / "
                    f"Execution Time: `{t.execution_time_ms} ms`"
                ),
                (
                    f"- Root Plan Shared Hit Blocks: `{t.shared_hit_blocks}` / "
                    f"Shared Read Blocks: `{t.shared_read_blocks}`"
                ),
            ]
        )
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run Track 1 public drug catalog Recall/MRR/RRF benchmark"
    )
    parser.add_argument(
        "--format",
        choices=("markdown", "json"),
        default="markdown",
        help="Output format (markdown or json)",
    )
    parser.add_argument(
        "--live-dsn",
        default=os.environ.get("PUBLIC_DRUG_BENCH_DSN"),
        help="Optional PostgreSQL DSN with pg_trgm and pgvector >= 0.8.0",
    )
    args = parser.parse_args(argv)

    report = run_public_drug_catalog_benchmark(live_dsn=args.live_dsn or None)
    if args.format == "json":
        print(report.model_dump_json(indent=2))
    else:
        print(format_public_drug_benchmark_markdown(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
