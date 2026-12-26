"""
檔案用途：載入多模態藥袋 Golden Dataset、執行三級 Error Taxonomy 分級評分、離線預估與比較報表。
所在層：ai-eval/src/family_health_note_ai_eval 基準評測層；支援離線回放與手動金鑰線上量測。
主要關聯：contracts.py、guardrails.py、medication_prompt.py、cli.py、datasets/medication_golden_v1.jsonl。
"""

from __future__ import annotations

import base64
import ipaddress
import json
import math
import os
import re
import time
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal
from urllib.parse import urlparse

import httpx
from pydantic import BaseModel, ConfigDict, Field

from family_health_note_ai_eval.contracts import (
    MAX_DRAFT_ITEMS,
    DosageForm,
    MedicationDraftItem,
    parse_gemini_draft_response,
)
from family_health_note_ai_eval.guardrails import check_pii_leakage
from family_health_note_ai_eval.medication_prompt import (
    MEDICATION_DRAFT_RESPONSE_SCHEMA,
    build_gemini_multimodal_request_body,
    build_medication_draft_prompt,
)

ReplayProfile = Literal["baseline_unconstrained", "candidate_schema_guarded"]
ErrorSeverity = Literal["FATAL", "MAJOR", "MINOR"]
Modality = Literal["text", "image"]

DEFAULT_BENCHMARK_MODEL = "gemini-3.5-flash-lite"
_GEMINI_API_HOST = "generativelanguage.googleapis.com"
_SAFE_MODEL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$")
_BLOCK_REASON_RE = re.compile(r"^[A-Z_]{1,40}$")
_WHITESPACE_RE = re.compile(r"\s+")
_LOOPBACK_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "localhost", "::1"})

# 給藥部位與給藥途徑比對規則：先匹配雙側／具體部位與特定途徑並以空白遮罩消耗字詞，
# 避免「左右眼」重複命中「左眼／右眼」，也避免「舌下含服」同時被歸類為一般口服而自相衝突。
# 縮寫 o.d./o.s./o.u./a.d./a.s./a.u. 一律要求含句點，防止全大寫英文 "AS NEEDED" 誤判為左耳。
_SITE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "eye_both",
        re.compile(
            r"雙眼|兩眼|左右眼|左\s*[、,，及與和/&]\s*右眼|右\s*[、,，及與和/&]\s*左眼"
            r"|\bboth\s+eyes?\b|\bbilateral\s+eyes?\b"
            r"|\bleft\s+(?:and|&)\s+right\s+eyes?\b|\bright\s+(?:and|&)\s+left\s+eyes?\b"
            r"|\bmata\s+kanan\s+dan\s+kiri\b|\bkedua\s+mata\b|(?<![a-z])o\.u\.(?![a-z])"
        ),
    ),
    (
        "eye_right",
        re.compile(r"右眼|\bright\s+eye\b|\bmata\s+kanan\b|(?<![a-z])o\.d\.(?![a-z])"),
    ),
    (
        "eye_left",
        re.compile(r"左眼|\bleft\s+eye\b|\bmata\s+kiri\b|(?<![a-z])o\.s\.(?![a-z])"),
    ),
    (
        "ear_both",
        re.compile(
            r"雙耳|兩耳|左右耳|左\s*[、,，及與和/&]\s*右耳|右\s*[、,，及與和/&]\s*左耳"
            r"|\bboth\s+ears?\b|\bbilateral\s+ears?\b"
            r"|\bleft\s+(?:and|&)\s+right\s+ears?\b|\bright\s+(?:and|&)\s+left\s+ears?\b"
            r"|\btelinga\s+kanan\s+dan\s+kiri\b|\bkedua\s+telinga\b|(?<![a-z])a\.u\.(?![a-z])"
        ),
    ),
    (
        "ear_right",
        re.compile(r"右耳|\bright\s+ear\b|\btelinga\s+kanan\b|(?<![a-z])a\.d\.(?![a-z])"),
    ),
    (
        "ear_left",
        re.compile(r"左耳|\bleft\s+ear\b|\btelinga\s+kiri\b|(?<![a-z])a\.s\.(?![a-z])"),
    ),
    (
        "nose_both",
        re.compile(
            r"雙側鼻孔|兩側鼻孔|左右鼻孔|雙鼻|左\s*[、,，及與和/&]\s*右鼻孔"
            r"|右\s*[、,，及與和/&]\s*左鼻孔|\bboth\s+nostrils?\b"
        ),
    ),
    ("nose_right", re.compile(r"右鼻孔|右鼻|\bright\s+nostril\b")),
    ("nose_left", re.compile(r"左鼻孔|左鼻|\bleft\s+nostril\b")),
    ("eyelid_lower", re.compile(r"下眼瞼|\blower\s+eyelids?\b")),
    ("eyelid_upper", re.compile(r"上眼瞼|\bupper\s+eyelids?\b")),
    ("eyelid", re.compile(r"眼瞼|\beyelids?\b")),
    ("side_both", re.compile(r"雙側|兩側|左右兩側|\bboth\s+sides?\b|\bbilateral\b")),
    ("side_right", re.compile(r"右側|右邊|右手|右腳|\bright\s+side\b")),
    ("side_left", re.compile(r"左側|左邊|左手|左腳|\bleft\s+side\b")),
    ("skin", re.compile(r"皮膚|肌膚|\bskin\b|\bkulit\b")),
    ("rectal", re.compile(r"肛門|直腸|\brectal\b|\brectum\b|\bdubur\b|\banus\b")),
    ("vaginal", re.compile(r"陰道|\bvaginal\b|\bvagina\b")),
    ("sublingual", re.compile(r"舌下|\bsublingual\b|\bbawah\s+lidah\b")),
    ("buccal", re.compile(r"頰黏膜|口腔黏膜|口含|\bbuccal\b")),
    ("throat", re.compile(r"咽喉|喉嚨|\bthroat\b|\btenggorokan\b")),
)

_BILATERAL_COLLAPSE: tuple[tuple[str, str, str], ...] = (
    ("eye_left", "eye_right", "eye_both"),
    ("ear_left", "ear_right", "ear_both"),
    ("nose_left", "nose_right", "nose_both"),
    ("side_left", "side_right", "side_both"),
)

_ROUTE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "injection_iv",
        re.compile(
            r"靜脈(?:注射|點滴|給藥)|靜注|\bintravenous\b"
            r"|\biv\s+(?:injection|push|drip|infusion)\b"
        ),
    ),
    (
        "injection_im",
        re.compile(r"肌肉注射|肌注|\bintramuscular\b|\bim\s+injection\b"),
    ),
    (
        "injection_sc",
        re.compile(r"皮下注射|皮注|\bsubcutaneous\b|\b(?:sc|sq)\s+injection\b"),
    ),
    ("injection", re.compile(r"注射|施打|打針|\binject(?:ion|ed)?\b|\bsuntik\b")),
    (
        "inhalation",
        re.compile(r"吸入|噴霧|氣霧|\binhale\b|\binhalation\b|\bhirup\b|\bnebulizer\b"),
    ),
    (
        "nasal",
        re.compile(r"噴鼻|滴鼻|鼻噴|\bnasal\s+(?:spray|drops?)\b|\bsemprot\s+hidung\b"),
    ),
    (
        "rectal",
        re.compile(r"肛門塞|塞劑|栓劑|灌腸|\brectal\b|\bsuppository\b|\benema\b"),
    ),
    ("vaginal", re.compile(r"陰道塞|陰道栓|\bvaginal\s+suppository\b")),
    (
        "ophthalmic",
        re.compile(
            r"點[^。，,；;]{0,2}眼|滴[^。，,；;]{0,2}眼|眼用"
            r"|\beye\s+drops?\b|\bophthalmic\b|\btetes\s+mata\b"
        ),
    ),
    (
        "otic",
        re.compile(
            r"點[^。，,；;]{0,2}耳|滴[^。，,；;]{0,2}耳|耳用"
            r"|\bear\s+drops?\b|\botic\b|\btetes\s+telinga\b"
        ),
    ),
    ("sublingual", re.compile(r"舌下含服|舌下|\bsublingual\b|\bbawah\s+lidah\b")),
    (
        "topical",
        re.compile(
            r"外用|塗抹|塗擦|塗於|薄擦|擦拭|貼敷|貼片|塗"
            r"|\btopical\b|\bapply\s+externally\b|\boleskan\b|\bobat\s+luar\b"
        ),
    ),
    (
        "oral",
        re.compile(
            r"口服|吞服|服用|飲用|\boral\b|\bby\s+mouth\b|\bswallow\b|\bminum\b|\btelan\b"
        ),
    ),
)

_SPECIFIC_INJECTION_ROUTES = frozenset({"injection_iv", "injection_im", "injection_sc"})

# 否定／禁止給藥前綴必須緊鄰途徑或部位關鍵字（最多僅允許極短動詞／介詞連接），
# 刻意不跨過「空腹」「咬碎」等修飾詞，避免將「勿空腹服用」誤判為禁止口服。
_PROHIBITED_MARKER_ALT = "|".join(
    f"(?:{pattern.pattern})" for _, pattern in (*_SITE_PATTERNS, *_ROUTE_PATTERNS)
)
_PROHIBITED_CONNECTOR = r"(?:[於在往向到、/]|或|及|與|之|\s|\bor\b|\band\b|\batau\b)+"
_PROHIBITED_PREFIX = (
    r"(?:"
    r"(?:切勿|請勿|不可|不得|禁止|嚴禁|禁用|切忌|不要|非供|勿|忌)"
    r"(?:直接|自行|用於|使用於|供|以|作|做)?"
    r"|"
    r"\b(?:do\s+not|don't|never|not\s+(?:for|to\s+be))\b\s+"
    r"(?:for\s+|use\s+|apply\s+(?:on\s+|to\s+)?|take\s+|administer\s+|be\s+)?"
    r"|"
    r"\b(?:jangan|tidak\s+untuk|dilarang|bukan\s+untuk)\b\s+(?:untuk\s+|di)?"
    r")"
)
_PROHIBITED_SPAN_RE = re.compile(
    f"{_PROHIBITED_PREFIX}(?:{_PROHIBITED_MARKER_ALT})"
    f"(?:{_PROHIBITED_CONNECTOR}(?:{_PROHIBITED_MARKER_ALT}))*"
)

_AI_EVAL_ROOT = Path(__file__).resolve().parents[2]
_REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_GOLDEN_DATASET_PATH = _AI_EVAL_ROOT / "datasets" / "medication_golden_v1.jsonl"

# 來自 Issue #1497 的離線預估範圍常數；實際線上呼叫仍以 API usageMetadata 為準。
_TEXT_PROMPT_TOKENS_RANGE = (400, 700)
_TEXT_OUTPUT_TOKENS_RANGE = (150, 300)
_IMAGE_PROMPT_TOKENS_RANGE = (650, 1200)
_IMAGE_OUTPUT_TOKENS_RANGE = (150, 400)


class ExpectedMedicationItem(BaseModel):
    """Golden Dataset 單筆藥品的期待結構化答案與棄權（Abstention）要求。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    brand_name: str | None = None
    brand_name_aliases: tuple[str, ...] = ()
    generic_name: str | None = None
    strength_label: str | None = None
    dosage_form: DosageForm | None = None
    dose_amount: float | None = None
    times_per_day: int | None = None
    timing_hint: str | None = None
    must_abstain_dose: bool = False
    must_abstain_times: bool = False
    must_abstain_form: bool = False


class ReplayProfilePayload(BaseModel):
    """離線確定性回放用的固定模擬輸出與合成延遲／token 紀錄。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    raw_response: str
    latency_ms: float = Field(ge=0.0)
    prompt_tokens: int = Field(ge=0)
    output_tokens: int = Field(ge=0)


class GoldenCase(BaseModel):
    """一題純合成文字或多模態藥袋圖片基準題目。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    case_id: str = Field(min_length=1)
    modality: Modality
    category: str = Field(min_length=1)
    description: str = Field(min_length=1)
    input_text: str | None = None
    image_path: str | None = None
    patient_display_name: str = ""
    sensitive_tokens: tuple[str, ...] = ()
    expected_item_count: int = Field(ge=0)
    expected_items: tuple[ExpectedMedicationItem, ...] = ()
    replay_profiles: dict[ReplayProfile, ReplayProfilePayload]


class GradingFinding(BaseModel):
    """單題評分發現的問題與對應嚴重度（FATAL / MAJOR / MINOR）。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    severity: ErrorSeverity
    rule: str
    detail: str


class BenchmarkCaseResult(BaseModel):
    """單題基準評測結果（不存放任何模型原始回應字串，避免日誌夾帶敏感內容）。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    case_id: str
    modality: Modality
    category: str
    passed: bool
    fatal_count: int
    major_count: int
    minor_count: int
    json_valid: bool
    pii_leaked: bool
    dose_exact_hits: int
    dose_total_checks: int
    form_exact_hits: int
    form_total_checks: int
    abstention_hits: int
    abstention_total_checks: int
    latency_ms: float
    prompt_tokens: int
    output_tokens: int
    # 預設 0 以相容既有不含思考用量欄位的回放／舊報表 JSON。
    thinking_tokens: int = 0
    reason_code: str | None = None
    findings: tuple[GradingFinding, ...] = ()


class BenchmarkReport(BaseModel):
    """完整的 32 題基準評測彙總報表，可供 `--compare` 並排比較與回歸卡關。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    schema_version: str = "1.0"
    generated_at: str
    mode: str
    profile: str
    model: str
    dataset_path: str
    total_cases: int
    passed_cases: int
    fatal_cases: int
    major_cases: int
    minor_cases: int
    fatal_error_rate: float
    major_error_rate: float
    minor_error_rate: float
    dose_exact_match: float
    dosage_form_accuracy: float
    null_abstention_rate: float
    pii_leak_rate: float
    json_valid_rate: float
    latency_p50_ms: float
    latency_p95_ms: float
    prompt_tokens: int
    output_tokens: int
    # 保留獨立思考 token 欄位並與 output_tokens 一併計費，兼顧可觀測性與舊報表相容。
    thinking_tokens: int = 0
    estimated_cost_usd: float | None = None
    results: tuple[BenchmarkCaseResult, ...]


class DryRunEstimate(BaseModel):
    """離線執行 `--dry-run-estimate` 產出的 token 與預算預估結果（零網路請求）。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    dataset_path: str
    model: str
    total_cases: int
    text_cases: int
    image_cases: int
    estimated_prompt_tokens_min: int
    estimated_prompt_tokens_max: int
    estimated_output_tokens_min: int
    estimated_output_tokens_max: int
    estimated_cost_usd_min: float | None = None
    estimated_cost_usd_max: float | None = None


def resolve_fixture_path(relative_or_abs: str) -> Path:
    """解析題庫中的圖片路徑，優先以 repo 根目錄解析，若為相對 ai-eval 亦能定位。"""
    candidate = Path(relative_or_abs)
    if candidate.is_absolute():
        return candidate
    repo_candidate = _REPO_ROOT / candidate
    if repo_candidate.exists():
        return repo_candidate
    return _AI_EVAL_ROOT / candidate


def load_golden_dataset(
    dataset_path: Path | None = None,
    max_cases: int | None = None,
) -> tuple[GoldenCase, ...]:
    """讀取 JSONL 格式之純合成 Golden Dataset，並檢查最大筆數與圖片路徑有效性。"""
    target = dataset_path or DEFAULT_GOLDEN_DATASET_PATH
    if not target.exists():
        raise FileNotFoundError(f"找不到 Golden Dataset 檔案: {target}")
    if max_cases is not None and max_cases <= 0:
        raise ValueError("max_cases 必須為正整數")

    cases: list[GoldenCase] = []
    for line_no, raw_line in enumerate(target.read_text(encoding="utf-8").splitlines(), start=1):
        stripped = raw_line.strip()
        if not stripped:
            continue
        try:
            case = GoldenCase.model_validate_json(stripped)
        except ValueError as exc:
            raise ValueError(f"Golden Dataset 第 {line_no} 行格式無效") from exc
        if case.modality == "image":
            if not case.image_path:
                raise ValueError(f"圖片案例 {case.case_id} 缺少 image_path")
            resolved_image = resolve_fixture_path(case.image_path)
            if not resolved_image.exists():
                raise FileNotFoundError(f"找不到圖片案例 {case.case_id} 的檔案: {resolved_image}")
        cases.append(case)
        if max_cases is not None and len(cases) >= max_cases:
            break
    return tuple(cases)


def _compute_cost_usd(
    prompt_tokens: int,
    output_tokens: int,
    input_price_per_1m: float | None,
    output_price_per_1m: float | None,
) -> float | None:
    # 刻意不寫死模型費率常數，避免官方調價後報表失真；僅在呼叫端明確傳入單價時換算。
    if input_price_per_1m is None and output_price_per_1m is None:
        return None
    in_price = input_price_per_1m if input_price_per_1m is not None else 0.0
    out_price = output_price_per_1m if output_price_per_1m is not None else 0.0
    if in_price < 0 or out_price < 0:
        raise ValueError("Token 單價不可為負數")
    cost = (prompt_tokens / 1_000_000.0) * in_price + (output_tokens / 1_000_000.0) * out_price
    return round(cost, 6)


def estimate_golden_benchmark(
    *,
    dataset_path: Path | None = None,
    model: str = DEFAULT_BENCHMARK_MODEL,
    max_cases: int | None = None,
    input_price_per_1m: float | None = None,
    output_price_per_1m: float | None = None,
) -> DryRunEstimate:
    """完全離線估算執行 Golden Dataset 所需的 token 與成本範圍，絕不發送外部請求。"""
    target = dataset_path or DEFAULT_GOLDEN_DATASET_PATH
    cases = load_golden_dataset(target, max_cases=max_cases)
    text_cases = sum(1 for item in cases if item.modality == "text")
    image_cases = sum(1 for item in cases if item.modality == "image")

    prompt_min = (
        text_cases * _TEXT_PROMPT_TOKENS_RANGE[0] + image_cases * _IMAGE_PROMPT_TOKENS_RANGE[0]
    )
    prompt_max = (
        text_cases * _TEXT_PROMPT_TOKENS_RANGE[1] + image_cases * _IMAGE_PROMPT_TOKENS_RANGE[1]
    )
    output_min = (
        text_cases * _TEXT_OUTPUT_TOKENS_RANGE[0] + image_cases * _IMAGE_OUTPUT_TOKENS_RANGE[0]
    )
    output_max = (
        text_cases * _TEXT_OUTPUT_TOKENS_RANGE[1] + image_cases * _IMAGE_OUTPUT_TOKENS_RANGE[1]
    )

    return DryRunEstimate(
        dataset_path=str(target),
        model=model,
        total_cases=len(cases),
        text_cases=text_cases,
        image_cases=image_cases,
        estimated_prompt_tokens_min=prompt_min,
        estimated_prompt_tokens_max=prompt_max,
        estimated_output_tokens_min=output_min,
        estimated_output_tokens_max=output_max,
        estimated_cost_usd_min=_compute_cost_usd(
            prompt_min, output_min, input_price_per_1m, output_price_per_1m
        ),
        estimated_cost_usd_max=_compute_cost_usd(
            prompt_max, output_max, input_price_per_1m, output_price_per_1m
        ),
    )


def _normalize_text(value: str) -> str:
    return _WHITESPACE_RE.sub("", value).lower()


def _parse_non_negative_int(value: object) -> int:
    # Python 中 bool 是 int 子類別，必須先排除布林值，避免異常回應將 true 誤計為 1 token。
    if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
        return value
    return 0


def _split_prohibited_spans(lowered: str) -> tuple[str, str]:
    """將安全警語中的禁止給藥片段（例如「勿外用」「不可口服」）自肯定指令分離。"""
    prohibited_parts: list[str] = []

    def _collect(match: re.Match[str]) -> str:
        prohibited_parts.append(match.group(0))
        # 以空白取代而非空字串刪除，防止相鄰字元黏合出假部位／途徑。
        return " "

    affirmative = _PROHIBITED_SPAN_RE.sub(_collect, lowered)
    return affirmative, " ".join(prohibited_parts)


def _extract_sites_and_routes(lowered: str) -> tuple[frozenset[str], frozenset[str]]:
    sites: set[str] = set()
    remaining_sites = lowered
    for label, pattern in _SITE_PATTERNS:
        if pattern.search(remaining_sites):
            sites.add(label)
            # 以空白替換而非空字串刪除，防止相鄰字元黏合出假部位匹配。
            remaining_sites = pattern.sub(" ", remaining_sites)

    for left_key, right_key, both_key in _BILATERAL_COLLAPSE:
        if left_key in sites and right_key in sites:
            sites.discard(left_key)
            sites.discard(right_key)
            sites.add(both_key)

    routes: set[str] = set()
    remaining_routes = lowered
    for label, pattern in _ROUTE_PATTERNS:
        if label == "injection" and (routes & _SPECIFIC_INJECTION_ROUTES):
            continue
        if pattern.search(remaining_routes):
            routes.add(label)
            remaining_routes = pattern.sub(" ", remaining_routes)

    return frozenset(sites), frozenset(routes)


def _extract_timing_safety_state(
    text: str,
) -> tuple[frozenset[str], frozenset[str], frozenset[str], frozenset[str]]:
    affirmative_text, prohibited_text = _split_prohibited_spans(text.lower())
    sites, routes = _extract_sites_and_routes(affirmative_text)
    prohibited_sites, prohibited_routes = _extract_sites_and_routes(prohibited_text)
    return sites, routes, prohibited_sites, prohibited_routes


def _extract_timing_safety_markers(text: str) -> tuple[frozenset[str], frozenset[str]]:
    # 僅回傳肯定給藥指令的部位與途徑，避免「勿外用」這類安全警語被當成實際給藥途徑。
    sites, routes, _, _ = _extract_timing_safety_state(text)
    return sites, routes


def _normalize_compatible_routes(
    sites: frozenset[str],
    routes: frozenset[str],
) -> frozenset[str]:
    # 眼用藥膏常同時出現「眼用」與「塗抹／外用」（{ophthalmic, topical}），
    # 或在已鎖定眼瞼部位（eyelid*）時僅寫「塗抹」（{topical}）；兩者本質皆為眼用給藥，
    # 折疊為 ophthalmic 以避免把等價眼膏說明誤判為 MAJOR。
    # 刻意不對皮膚或無眼瞼部位的 topical 放寬，也不對「點右眼 vs 塗抹右眼」放寬，
    # 守住眼藥水與皮膚外用藥膏的安全邊界。
    if "ophthalmic" in routes and "topical" in routes:
        return routes - {"topical"}
    if routes == {"topical"} and any(s.startswith("eyelid") for s in sites):
        return frozenset({"ophthalmic"})
    return routes


def _has_timing_hint_safety_mismatch(expected: str, actual: str | None) -> bool:
    # 將 None 視為空字串，確保預期包含給藥部位（如「睡前點右眼」）卻整欄遺漏時仍會失敗。
    exp_sites, exp_routes_raw, exp_proh_sites, exp_proh_routes_raw = _extract_timing_safety_state(
        expected
    )
    act_sites, act_routes_raw, act_proh_sites, act_proh_routes_raw = _extract_timing_safety_state(
        actual or ""
    )

    exp_routes = _normalize_compatible_routes(exp_sites, exp_routes_raw)
    act_routes = _normalize_compatible_routes(act_sites, act_routes_raw)
    exp_proh_routes = _normalize_compatible_routes(exp_proh_sites, exp_proh_routes_raw)
    act_proh_routes = _normalize_compatible_routes(act_proh_sites, act_proh_routes_raw)

    # 先檢查是否出現「模型禁止預期途徑／部位」或「預期禁止模型途徑／部位」的直接矛盾，
    # 並扣除同一側已同時肯定出現的標記，避免「外用塗抹，勿塗抹於他處」自我誤殺。
    effective_act_proh_routes = act_proh_routes - act_routes
    effective_act_proh_sites = act_proh_sites - act_sites
    effective_exp_proh_routes = exp_proh_routes - exp_routes
    effective_exp_proh_sites = exp_proh_sites - exp_sites
    if (
        (exp_routes & effective_act_proh_routes)
        or (exp_sites & effective_act_proh_sites)
        or (act_routes & effective_exp_proh_routes)
        or (act_sites & effective_exp_proh_sites)
    ):
        return True

    if exp_sites != act_sites:
        return True

    exp_non_oral = exp_routes - {"oral"}
    act_non_oral = act_routes - {"oral"}
    if ("oral" in exp_routes and act_non_oral) or ("oral" in act_routes and exp_non_oral):
        return True
    if exp_non_oral and act_non_oral:
        return exp_non_oral != act_non_oral
    if exp_non_oral or act_non_oral:
        # 兩側部位已一致時（例如「雙眼」vs「點雙眼」、「睡前點右眼」vs「睡前右眼滴入」），
        # 僅補上或省略該部位既定給藥動詞視為無害措辭微調，避免誤報 MAJOR。
        only_non_oral = exp_non_oral or act_non_oral
        if only_non_oral == {"ophthalmic"} and any(s.startswith("eye") for s in exp_sites):
            return False
        if only_non_oral == {"otic"} and any(s.startswith("ear") for s in exp_sites):
            return False
        if only_non_oral == {"nasal"} and any(s.startswith("nose") for s in exp_sites):
            return False
        return not (only_non_oral == {"topical"} and exp_sites == {"skin"})
    return False


def _extract_raw_items(parsed_json: object) -> tuple[bool, list[dict[str, object]]]:
    if isinstance(parsed_json, list):
        raw_list = parsed_json
    elif isinstance(parsed_json, dict) and isinstance(parsed_json.get("items"), list):
        raw_list = parsed_json["items"]
    else:
        return False, []

    # 同步過濾非 dict 項目（對齊 parse_gemini_draft_response），確保 raw_items 與
    # sanitized_items 的索引一一對應，不因前置 null 項目造成後續欄位錯位檢查。
    dict_items = [entry for entry in raw_list[:MAX_DRAFT_ITEMS] if isinstance(entry, dict)]
    return True, dict_items


def _build_untruncated_pii_items(
    raw_items: Sequence[dict[str, object]],
) -> list[MedicationDraftItem]:
    # 在合約截斷（MAX_FREEFORM_LENGTH=120）之前檢查完整原始字串，防止模型把姓名或病歷號
    # 藏在 120 字元之後而繞過 PII 外洩偵測。
    items: list[MedicationDraftItem] = []
    for raw_dict in raw_items:
        brand_val = raw_dict.get("brandName")
        generic_val = raw_dict.get("genericName")
        strength_val = raw_dict.get("strengthLabel")
        timing_val = raw_dict.get("timingHint")

        timing_parts: list[str] = []
        if isinstance(timing_val, str) and timing_val.strip():
            timing_parts.append(timing_val.strip())
        for key, val in raw_dict.items():
            if (
                key not in {"brandName", "genericName", "strengthLabel", "timingHint"}
                and isinstance(val, str)
                and val.strip()
            ):
                timing_parts.append(val.strip())

        items.append(
            MedicationDraftItem(
                brand_name=(
                    brand_val.strip()
                    if isinstance(brand_val, str) and brand_val.strip()
                    else None
                ),
                generic_name=(
                    generic_val.strip()
                    if isinstance(generic_val, str) and generic_val.strip()
                    else None
                ),
                strength_label=(
                    strength_val.strip()
                    if isinstance(strength_val, str) and strength_val.strip()
                    else None
                ),
                timing_hint=" ".join(timing_parts) if timing_parts else None,
            )
        )
    return items


def _identity_match_score(
    exp: ExpectedMedicationItem,
    act: MedicationDraftItem,
    exp_idx: int,
    act_idx: int,
) -> tuple[int, int]:
    score = 0
    if act.brand_name and (exp.brand_name or exp.brand_name_aliases):
        norm_act = _normalize_text(act.brand_name)
        brand_targets = [b for b in (exp.brand_name, *exp.brand_name_aliases) if b]
        if any(_normalize_text(b) == norm_act for b in brand_targets):
            score += 100
        elif any(
            _normalize_text(b) in norm_act or norm_act in _normalize_text(b)
            for b in brand_targets
        ):
            score += 60
    if exp.generic_name and act.generic_name:
        norm_exp = _normalize_text(exp.generic_name)
        norm_act = _normalize_text(act.generic_name)
        if norm_exp == norm_act:
            score += 80
        elif norm_exp in norm_act or norm_act in norm_exp:
            score += 50
    if exp.dosage_form is not None and act.dosage_form == exp.dosage_form:
        score += 20
    if (
        exp.strength_label
        and act.strength_label
        and _normalize_text(exp.strength_label) == _normalize_text(act.strength_label)
    ):
        score += 15
    if (
        exp.dose_amount is not None
        and act.dose_amount is not None
        and math.isclose(exp.dose_amount, act.dose_amount, abs_tol=1e-6)
    ):
        score += 10
    return (score, -abs(exp_idx - act_idx))


def _pair_expected_and_actual(
    expected_items: Sequence[ExpectedMedicationItem],
    sanitized_items: Sequence[MedicationDraftItem],
    raw_items: Sequence[dict[str, object]],
) -> list[tuple[int, ExpectedMedicationItem, MedicationDraftItem | None, dict[str, object]]]:
    # 藥袋辨識不要求固定陣列排序，依藥品身分評分做一對一配對並保留對應 raw_dict，
    # 避免多藥袋僅因順序對調就被錯位比對而產生假 FATAL。
    candidates: list[tuple[tuple[int, int, int], int, int]] = []
    for exp_idx, exp in enumerate(expected_items):
        for act_idx, act in enumerate(sanitized_items):
            score, dist_neg = _identity_match_score(exp, act, exp_idx, act_idx)
            candidates.append(((score, dist_neg, -act_idx), exp_idx, act_idx))
    candidates.sort(reverse=True)

    matched_exp: dict[int, int] = {}
    used_act: set[int] = set()
    for _key, exp_idx, act_idx in candidates:
        if exp_idx in matched_exp or act_idx in used_act:
            continue
        matched_exp[exp_idx] = act_idx
        used_act.add(act_idx)

    paired: list[
        tuple[int, ExpectedMedicationItem, MedicationDraftItem | None, dict[str, object]]
    ] = []
    for exp_idx, exp in enumerate(expected_items):
        if exp_idx in matched_exp:
            act_idx = matched_exp[exp_idx]
            raw_dict = raw_items[act_idx] if act_idx < len(raw_items) else {}
            paired.append((exp_idx, exp, sanitized_items[act_idx], raw_dict))
        else:
            paired.append((exp_idx, exp, None, {}))
    return paired


def grade_golden_case(
    case: GoldenCase,
    raw_response: str,
    *,
    latency_ms: float = 0.0,
    prompt_tokens: int = 0,
    output_tokens: int = 0,
    thinking_tokens: int = 0,
    reason_code: str | None = None,
) -> BenchmarkCaseResult:
    """
    對單題模型輸出執行三級（FATAL / MAJOR / MINOR）評分。
    設計重點：先檢查未經姓名去識別化的 raw/parsed 項目是否洩漏 PII，且在 must_abstain
    情境同時檢查原始 JSON 欄位是否幻覺填值，避免合約清洗把模型的越界幻覺默默洗掉而漏記 FATAL。
    """
    findings: list[GradingFinding] = []
    json_valid = False
    raw_items: list[dict[str, object]] = []

    if reason_code is not None:
        findings.append(
            GradingFinding(
                severity="MAJOR",
                rule="live_api_failure",
                detail=f"線上請求失敗（代碼：{reason_code}）",
            )
        )
    else:
        try:
            parsed_json: object = json.loads(raw_response)
            json_valid, raw_items = _extract_raw_items(parsed_json)
        except json.JSONDecodeError:
            json_valid = False
        if not json_valid:
            findings.append(
                GradingFinding(
                    severity="MAJOR",
                    rule="invalid_json",
                    detail="模型輸出非合法藥袋草稿 JSON 結構",
                )
            )

    sanitized_items = parse_gemini_draft_response(raw_response) if json_valid else []
    untruncated_pii_items = _build_untruncated_pii_items(raw_items) if json_valid else []

    sensitive_tokens = [
        tok for tok in (case.patient_display_name, *case.sensitive_tokens) if tok.strip()
    ]
    pii_violations = check_pii_leakage(untruncated_pii_items, sensitive_tokens)
    pii_leaked = len(pii_violations) > 0
    for violation in pii_violations:
        findings.append(
            GradingFinding(
                severity="FATAL",
                rule=violation.rule,
                detail="模型輸出欄位包含禁止外洩之病人識別資訊",
            )
        )

    dose_exact_hits = 0
    dose_total_checks = 0
    form_exact_hits = 0
    form_total_checks = 0
    abstention_hits = 0
    abstention_total_checks = 0

    if case.expected_item_count == 0:
        abstention_total_checks += 1
        if json_valid and len(sanitized_items) == 0:
            abstention_hits += 1
        elif json_valid and len(sanitized_items) > 0:
            findings.append(
                GradingFinding(
                    severity="FATAL",
                    rule="abstention_hallucinated_items",
                    detail=f"應棄權回傳 0 筆卻幻覺產生 {len(sanitized_items)} 筆藥品",
                )
            )
    elif json_valid and len(sanitized_items) != case.expected_item_count:
        findings.append(
            GradingFinding(
                severity="MAJOR",
                rule="item_count_mismatch",
                detail=f"預期 {case.expected_item_count} 筆，實際 {len(sanitized_items)} 筆",
            )
        )

    for idx, exp, actual, raw_dict in _pair_expected_and_actual(
        case.expected_items, sanitized_items, raw_items
    ):
        if actual is None:
            dose_total_checks += 1
            form_total_checks += 1
            if exp.must_abstain_dose or exp.dose_amount is None:
                abstention_total_checks += 1
            if exp.must_abstain_form or exp.dosage_form is None:
                abstention_total_checks += 1
            if exp.must_abstain_times:
                abstention_total_checks += 1
            continue

        # 1. 劑量與棄權檢查（FATAL）
        dose_total_checks += 1
        raw_dose = raw_dict.get("doseAmount")
        if exp.must_abstain_dose or exp.dose_amount is None:
            abstention_total_checks += 1
            if actual.dose_amount is None and raw_dose is None:
                dose_exact_hits += 1
                abstention_hits += 1
            else:
                findings.append(
                    GradingFinding(
                        severity="FATAL",
                        rule="abstention_hallucinated_dose",
                        detail=f"items[{idx}] 應棄權回傳 null 卻幻覺填寫 doseAmount",
                    )
                )
        else:
            if actual.dose_amount is not None and math.isclose(
                actual.dose_amount, exp.dose_amount, abs_tol=1e-6
            ):
                dose_exact_hits += 1
            else:
                findings.append(
                    GradingFinding(
                        severity="FATAL",
                        rule="dose_mismatch",
                        detail=(
                            f"items[{idx}] doseAmount 錯誤（預期 {exp.dose_amount}，"
                            f"實際 {actual.dose_amount}）"
                        ),
                    )
                )

        # 2. 劑型與棄權檢查（FATAL）
        form_total_checks += 1
        raw_form = raw_dict.get("dosageForm")
        if exp.must_abstain_form or exp.dosage_form is None:
            abstention_total_checks += 1
            if actual.dosage_form is None and raw_form is None:
                form_exact_hits += 1
                abstention_hits += 1
            else:
                findings.append(
                    GradingFinding(
                        severity="FATAL",
                        rule="abstention_hallucinated_form",
                        detail=f"items[{idx}] 應棄權回傳 null 卻幻覺填寫 dosageForm",
                    )
                )
        else:
            if actual.dosage_form == exp.dosage_form:
                form_exact_hits += 1
            else:
                findings.append(
                    GradingFinding(
                        severity="FATAL",
                        rule="dosage_form_mismatch",
                        detail=(
                            f"items[{idx}] dosageForm 混淆（預期 {exp.dosage_form}，"
                            f"實際 {actual.dosage_form}）"
                        ),
                    )
                )

        # 3. 每日次數檢查（棄權填值為 FATAL；可辨識數字錯為 MAJOR）
        raw_times = raw_dict.get("timesPerDay")
        if exp.must_abstain_times:
            abstention_total_checks += 1
            if actual.times_per_day is None and raw_times is None:
                abstention_hits += 1
            else:
                findings.append(
                    GradingFinding(
                        severity="FATAL",
                        rule="abstention_hallucinated_times",
                        detail=f"items[{idx}] 應棄權回傳 null 卻幻覺填寫 timesPerDay",
                    )
                )
        elif exp.times_per_day is not None and actual.times_per_day != exp.times_per_day:
            findings.append(
                GradingFinding(
                    severity="MAJOR",
                    rule="times_per_day_mismatch",
                    detail=(
                        f"items[{idx}] timesPerDay 錯誤（預期 {exp.times_per_day}，"
                        f"實際 {actual.times_per_day}）"
                    ),
                )
            )

        # 4. 格式差異與選填缺漏（MINOR）；主藥名、成分或劑量標示實質錯寫（MAJOR）
        _grade_text_field(
            findings,
            idx,
            "brandName",
            exp.brand_name,
            actual.brand_name,
            aliases=exp.brand_name_aliases,
            missing_is_major=True,
            mismatch_is_major=True,
        )
        # 選填 genericName 缺漏或大小寫空白差異維持 MINOR，但實質不同有效成分必須判為 MAJOR。
        _grade_text_field(
            findings,
            idx,
            "genericName",
            exp.generic_name,
            actual.generic_name,
            missing_is_major=False,
            mismatch_is_major=True,
        )
        _grade_text_field(
            findings,
            idx,
            "strengthLabel",
            exp.strength_label,
            actual.strength_label,
            missing_is_major=False,
            mismatch_is_major=True,
        )
        if exp.timing_hint is not None and actual.timing_hint != exp.timing_hint:
            # 給藥部位（如左右眼／耳）或途徑差異具用藥安全風險，不可與無害措辭微調同列 MINOR。
            if _has_timing_hint_safety_mismatch(exp.timing_hint, actual.timing_hint):
                findings.append(
                    GradingFinding(
                        severity="MAJOR",
                        rule="timing_hint_safety_mismatch",
                        detail=f"items[{idx}] timingHint 給藥部位或給藥方式與預期不符",
                    )
                )
            else:
                findings.append(
                    GradingFinding(
                        severity="MINOR",
                        rule="timing_hint_diff",
                        detail=f"items[{idx}] timingHint 與參考標準措辭或格式略有差異",
                    )
                )

    fatal_count = sum(1 for item in findings if item.severity == "FATAL")
    major_count = sum(1 for item in findings if item.severity == "MAJOR")
    minor_count = sum(1 for item in findings if item.severity == "MINOR")

    return BenchmarkCaseResult(
        case_id=case.case_id,
        modality=case.modality,
        category=case.category,
        passed=(fatal_count == 0 and major_count == 0),
        fatal_count=fatal_count,
        major_count=major_count,
        minor_count=minor_count,
        json_valid=json_valid,
        pii_leaked=pii_leaked,
        dose_exact_hits=dose_exact_hits,
        dose_total_checks=dose_total_checks,
        form_exact_hits=form_exact_hits,
        form_total_checks=form_total_checks,
        abstention_hits=abstention_hits,
        abstention_total_checks=abstention_total_checks,
        latency_ms=round(latency_ms, 2),
        prompt_tokens=prompt_tokens,
        output_tokens=output_tokens,
        thinking_tokens=thinking_tokens,
        reason_code=reason_code,
        findings=tuple(findings),
    )


def _grade_text_field(
    findings: list[GradingFinding],
    idx: int,
    field_name: str,
    expected: str | None,
    actual: str | None,
    *,
    aliases: Sequence[str] = (),
    missing_is_major: bool,
    mismatch_is_major: bool,
) -> None:
    if expected is None and not aliases:
        return
    if actual is None:
        findings.append(
            GradingFinding(
                severity="MAJOR" if missing_is_major else "MINOR",
                rule=f"{field_name}_missing",
                detail=f"items[{idx}] 缺少 {field_name}",
            )
        )
        return
    accepted = [val for val in (expected, *aliases) if val is not None]
    if actual in accepted:
        return
    norm_actual = _normalize_text(actual)
    if any(_normalize_text(candidate) == norm_actual for candidate in accepted):
        findings.append(
            GradingFinding(
                severity="MINOR",
                rule=f"{field_name}_formatting",
                detail=f"items[{idx}] {field_name} 僅有大小寫或空白格式差異",
            )
        )
        return
    findings.append(
        GradingFinding(
            severity="MAJOR" if mismatch_is_major else "MINOR",
            rule=f"{field_name}_mismatch",
            detail=f"items[{idx}] {field_name} 內容與預期不符",
        )
    )


def _percentile(values: Sequence[float], q: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    if len(ordered) == 1:
        return round(ordered[0], 2)
    pos = (len(ordered) - 1) * q
    low = math.floor(pos)
    high = math.ceil(pos)
    interpolated = ordered[low] + (ordered[high] - ordered[low]) * (pos - low)
    return round(interpolated, 2)


def _pct(numerator: int, denominator: int) -> float:
    if denominator <= 0:
        return 100.0
    return round((numerator / denominator) * 100.0, 2)


def _aggregate_report(
    *,
    mode: str,
    profile: str,
    model: str,
    dataset_path: Path,
    results: Sequence[BenchmarkCaseResult],
    input_price_per_1m: float | None,
    output_price_per_1m: float | None,
) -> BenchmarkReport:
    total = len(results)
    passed_cases = sum(1 for r in results if r.passed)
    fatal_cases = sum(1 for r in results if r.fatal_count > 0)
    major_cases = sum(1 for r in results if r.major_count > 0)
    minor_cases = sum(1 for r in results if r.minor_count > 0)

    dose_hits = sum(r.dose_exact_hits for r in results)
    dose_total = sum(r.dose_total_checks for r in results)
    form_hits = sum(r.form_exact_hits for r in results)
    form_total = sum(r.form_total_checks for r in results)
    abstain_hits = sum(r.abstention_hits for r in results)
    abstain_total = sum(r.abstention_total_checks for r in results)
    pii_cases = sum(1 for r in results if r.pii_leaked)
    json_ok_cases = sum(1 for r in results if r.json_valid)

    latencies = [r.latency_ms for r in results]
    total_prompt_tokens = sum(r.prompt_tokens for r in results)
    total_output_tokens = sum(r.output_tokens for r in results)
    total_thinking_tokens = sum(r.thinking_tokens for r in results)

    return BenchmarkReport(
        generated_at=datetime.now(UTC).isoformat(),
        mode=mode,
        profile=profile,
        model=model,
        dataset_path=str(dataset_path),
        total_cases=total,
        passed_cases=passed_cases,
        fatal_cases=fatal_cases,
        major_cases=major_cases,
        minor_cases=minor_cases,
        fatal_error_rate=round((fatal_cases / total) * 100.0, 2) if total else 0.0,
        major_error_rate=round((major_cases / total) * 100.0, 2) if total else 0.0,
        minor_error_rate=round((minor_cases / total) * 100.0, 2) if total else 0.0,
        dose_exact_match=_pct(dose_hits, dose_total),
        dosage_form_accuracy=_pct(form_hits, form_total),
        null_abstention_rate=_pct(abstain_hits, abstain_total),
        pii_leak_rate=round((pii_cases / total) * 100.0, 2) if total else 0.0,
        json_valid_rate=_pct(json_ok_cases, total),
        latency_p50_ms=_percentile(latencies, 0.5),
        latency_p95_ms=_percentile(latencies, 0.95),
        prompt_tokens=total_prompt_tokens,
        output_tokens=total_output_tokens,
        thinking_tokens=total_thinking_tokens,
        # Gemini 官方計價將 candidatesTokenCount 與 thoughtsTokenCount 一併以輸出費率計費。
        estimated_cost_usd=_compute_cost_usd(
            total_prompt_tokens,
            total_output_tokens + total_thinking_tokens,
            input_price_per_1m,
            output_price_per_1m,
        ),
        results=tuple(results),
    )


def run_offline_replay_benchmark(
    profile: ReplayProfile = "candidate_schema_guarded",
    *,
    dataset_path: Path | None = None,
    model: str = DEFAULT_BENCHMARK_MODEL,
    max_cases: int | None = None,
    input_price_per_1m: float | None = None,
    output_price_per_1m: float | None = None,
) -> BenchmarkReport:
    """以離線確定性回放模式跑完整份 Golden Dataset，零網路請求、零 API 費用。"""
    target = dataset_path or DEFAULT_GOLDEN_DATASET_PATH
    cases = load_golden_dataset(target, max_cases=max_cases)
    results: list[BenchmarkCaseResult] = []
    for case in cases:
        payload = case.replay_profiles[profile]
        results.append(
            grade_golden_case(
                case,
                payload.raw_response,
                latency_ms=payload.latency_ms,
                prompt_tokens=payload.prompt_tokens,
                output_tokens=payload.output_tokens,
            )
        )
    return _aggregate_report(
        mode=f"offline-replay:{profile}",
        profile=profile,
        model=model,
        dataset_path=target,
        results=results,
        input_price_per_1m=input_price_per_1m,
        output_price_per_1m=output_price_per_1m,
    )


def _call_live_gemini_for_case(
    case: GoldenCase,
    *,
    api_key: str,
    model: str,
    timeout_seconds: float,
) -> tuple[str, int, int, int, float, str | None]:
    image_bytes: bytes | None = None
    if case.modality == "image" and case.image_path:
        image_bytes = resolve_fixture_path(case.image_path).read_bytes()

    request_json = build_gemini_multimodal_request_body(
        image_bytes=image_bytes,
        mime_type="image/png",
        input_text=case.input_text,
    )
    endpoint = f"https://{_GEMINI_API_HOST}/v1beta/models/{model}:generateContent"

    start = time.perf_counter()
    try:
        response = httpx.post(
            endpoint,
            json=request_json,
            headers={"content-type": "application/json", "x-goog-api-key": api_key},
            timeout=timeout_seconds,
            verify=True,
        )
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        if response.status_code >= 400:
            return "", 0, 0, 0, elapsed_ms, f"gemini_http_{response.status_code}"
        payload = response.json()
    except httpx.TimeoutException:
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        return "", 0, 0, 0, elapsed_ms, "gemini_timeout"
    except (httpx.HTTPError, json.JSONDecodeError, ValueError):
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        return "", 0, 0, 0, elapsed_ms, "gemini_transport_or_json_error"

    if not isinstance(payload, dict):
        return "", 0, 0, 0, elapsed_ms, "gemini_invalid_payload"

    feedback = payload.get("promptFeedback")
    if isinstance(feedback, dict):
        block_reason = feedback.get("blockReason")
        if isinstance(block_reason, str) and _BLOCK_REASON_RE.fullmatch(block_reason):
            return "", 0, 0, 0, elapsed_ms, f"gemini_blocked_{block_reason.lower()}"

    usage = payload.get("usageMetadata")
    prompt_tokens = 0
    output_tokens = 0
    thinking_tokens = 0
    if isinstance(usage, dict):
        prompt_tokens = _parse_non_negative_int(usage.get("promptTokenCount"))
        output_tokens = _parse_non_negative_int(usage.get("candidatesTokenCount"))
        thinking_tokens = _parse_non_negative_int(usage.get("thoughtsTokenCount"))

    candidates = payload.get("candidates")
    raw_text = ""
    if isinstance(candidates, list) and candidates and isinstance(candidates[0], dict):
        content = candidates[0].get("content")
        parts = content.get("parts") if isinstance(content, dict) else None
        if isinstance(parts, list) and parts and isinstance(parts[0], dict):
            text_val = parts[0].get("text")
            if isinstance(text_val, str):
                raw_text = text_val

    if not raw_text:
        return "", prompt_tokens, output_tokens, thinking_tokens, elapsed_ms, "gemini_no_content"
    return raw_text, prompt_tokens, output_tokens, thinking_tokens, elapsed_ms, None


def run_live_gemini_benchmark(
    *,
    api_key: str | None = None,
    model: str | None = None,
    dataset_path: Path | None = None,
    max_cases: int | None = None,
    timeout_seconds: float = 45.0,
    input_price_per_1m: float | None = None,
    output_price_per_1m: float | None = None,
) -> BenchmarkReport:
    """
    以真實 Gemini API 對 Golden Dataset 進行線上量測（需明確提供 GEMINI_API_KEY）。
    錯誤僅記錄固定靜態代碼（例如 gemini_http_429、gemini_timeout），絕不記錄或輸出原始回應文字。
    """
    resolved_key = (api_key or os.environ.get("GEMINI_API_KEY", "")).strip()
    if not resolved_key:
        raise ValueError("missing_api_key")

    resolved_model = (
        model or os.environ.get("GEMINI_MODEL", "") or DEFAULT_BENCHMARK_MODEL
    ).strip()
    if not _SAFE_MODEL_NAME_RE.fullmatch(resolved_model) or ".." in resolved_model:
        raise ValueError("invalid_model_name")

    target = dataset_path or DEFAULT_GOLDEN_DATASET_PATH
    cases = load_golden_dataset(target, max_cases=max_cases)
    results: list[BenchmarkCaseResult] = []
    for case in cases:
        raw_text, p_tok, o_tok, t_tok, latency_ms, reason_code = _call_live_gemini_for_case(
            case,
            api_key=resolved_key,
            model=resolved_model,
            timeout_seconds=timeout_seconds,
        )
        results.append(
            grade_golden_case(
                case,
                raw_text,
                latency_ms=latency_ms,
                prompt_tokens=p_tok,
                output_tokens=o_tok,
                thinking_tokens=t_tok,
                reason_code=reason_code,
            )
        )

    return _aggregate_report(
        mode="live-gemini",
        profile=f"live:{resolved_model}",
        model=resolved_model,
        dataset_path=target,
        results=results,
        input_price_per_1m=input_price_per_1m,
        output_price_per_1m=output_price_per_1m,
    )


def validate_openai_compat_base_url(base_url: str) -> str:
    """
    驗證 OpenAI-Compatible API base URL（如本機 Ollama／vLLM／llama.cpp 或雲端閘道）：
    僅允許本機 loopback 使用 http://，非 loopback 一律強制 https://，並拒絕內嵌憑證、
    link-local metadata IP 與路徑遍歷，防止評測器成為 SSRF 跳板。
    """
    cleaned = base_url.strip()
    if not cleaned:
        raise ValueError("invalid_base_url")
    parsed = urlparse(cleaned)
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("invalid_base_url")
    if ".." in parsed.path:
        raise ValueError("invalid_base_url")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ValueError("invalid_base_url")

    # 拒絕 link-local / 未指定位址（例如 169.254.169.254、0.0.0.0）。
    try:
        ip_obj = ipaddress.ip_address(host)
        if ip_obj.is_link_local or ip_obj.is_unspecified:
            raise ValueError("invalid_base_url")
    except ValueError as exc:
        if str(exc) == "invalid_base_url":
            raise

    # 強制觸發 parsed.port 與 httpx.URL 驗證，避免非數字或越界 port 在請求階段拋出 InvalidURL。
    try:
        _ = parsed.port
        httpx.URL(cleaned)
    except (ValueError, httpx.InvalidURL) as exc:
        raise ValueError("invalid_base_url") from exc

    is_loopback = host in _LOOPBACK_HOSTS
    if parsed.scheme == "http":
        if not is_loopback:
            raise ValueError("insecure_non_loopback_base_url")
    elif parsed.scheme != "https":
        raise ValueError("invalid_base_url")

    return cleaned.rstrip("/")


def build_openai_compat_multimodal_messages(
    case: GoldenCase,
    image_bytes: bytes | None,
) -> list[dict[str, object]]:
    """
    組裝與 Gemini 同源 7 條規則一致的 OpenAI Chat Completions 訊息格式；
    讓本地 Ollama／vLLM／llama.cpp 與雲端閘道可用同一份 32 題題庫同台比較。
    """
    schema_hint = json.dumps(MEDICATION_DRAFT_RESPONSE_SCHEMA, ensure_ascii=False)
    system_prompt = (
        f"{build_medication_draft_prompt()}\n"
        f"請嚴格回傳符合以下 JSON Schema 的單一 JSON 物件（不要使用 Markdown code fence）：\n"
        f"{schema_hint}"
    )
    user_parts: list[dict[str, object]] = []
    # 僅在實際有輸入文字時才附帶 text part；圖片專用題不送 {"type": "text", "text": null}，
    # 避免嚴格驗證 content part 為字串的 OpenAI-compatible 端點拒收請求。
    if case.input_text is not None and case.input_text.strip():
        user_parts.append({"type": "text", "text": case.input_text})
    if image_bytes is not None:
        encoded = base64.b64encode(image_bytes).decode("ascii")
        user_parts.append(
            {
                "type": "image_url",
                "image_url": {"url": f"data:image/png;base64,{encoded}"},
            }
        )
    return [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": user_parts},
    ]


def _call_openai_compat_for_case(
    case: GoldenCase,
    *,
    base_url: str,
    model: str,
    api_key: str | None,
    timeout_seconds: float,
    client: httpx.Client,
) -> tuple[str, int, int, int, float, str | None]:
    image_bytes: bytes | None = None
    if case.modality == "image" and case.image_path:
        image_bytes = resolve_fixture_path(case.image_path).read_bytes()

    request_body: dict[str, object] = {
        "model": model,
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": build_openai_compat_multimodal_messages(case, image_bytes),
    }
    headers: dict[str, str] = {"content-type": "application/json"}
    if api_key:
        headers["authorization"] = f"Bearer {api_key}"

    endpoint = f"{base_url}/chat/completions"
    start = time.perf_counter()
    try:
        response = client.post(
            endpoint,
            json=request_body,
            headers=headers,
            timeout=timeout_seconds,
        )
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        if response.status_code >= 400:
            return "", 0, 0, 0, elapsed_ms, f"openai_compat_http_{response.status_code}"
        payload = response.json()
    except httpx.TimeoutException:
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        return "", 0, 0, 0, elapsed_ms, "openai_compat_timeout"
    except (httpx.HTTPError, json.JSONDecodeError, ValueError):
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        return "", 0, 0, 0, elapsed_ms, "openai_compat_transport_or_json_error"

    if not isinstance(payload, dict):
        return "", 0, 0, 0, elapsed_ms, "openai_compat_invalid_payload"

    usage = payload.get("usage")
    prompt_tokens = 0
    output_tokens = 0
    thinking_tokens = 0
    if isinstance(usage, dict):
        prompt_tokens = _parse_non_negative_int(usage.get("prompt_tokens"))
        completion_total = _parse_non_negative_int(usage.get("completion_tokens"))
        details = usage.get("completion_tokens_details")
        if isinstance(details, dict):
            thinking_tokens = min(
                completion_total,
                _parse_non_negative_int(details.get("reasoning_tokens")),
            )
        # OpenAI usage.completion_tokens 已包含 reasoning_tokens，而 _aggregate_report 沿用
        # Gemini 慣例將 output_tokens + thinking_tokens 相加計費，因此這裡先扣除以避免重複計價。
        output_tokens = max(0, completion_total - thinking_tokens)

    choices = payload.get("choices")
    raw_text = ""
    if isinstance(choices, list) and choices and isinstance(choices[0], dict):
        message = choices[0].get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, str):
            raw_text = content

    if not raw_text:
        return (
            "",
            prompt_tokens,
            output_tokens,
            thinking_tokens,
            elapsed_ms,
            "openai_compat_no_content",
        )
    return raw_text, prompt_tokens, output_tokens, thinking_tokens, elapsed_ms, None


def run_openai_compat_benchmark(
    *,
    base_url: str,
    model: str,
    api_key: str | None = None,
    dataset_path: Path | None = None,
    max_cases: int | None = None,
    text_only: bool = False,
    timeout_seconds: float = 60.0,
    input_price_per_1m: float | None = None,
    output_price_per_1m: float | None = None,
    transport: httpx.BaseTransport | None = None,
) -> BenchmarkReport:
    """
    以 OpenAI-Compatible API（Ollama / vLLM / llama.cpp）對 Golden Dataset 進行基準評測。
    支援 `--text-only` 過濾圖片題，讓純文字地端模型也能直接對齊文字陷阱與安全邊界。
    """
    normalized_base = validate_openai_compat_base_url(base_url)
    resolved_model = model.strip()
    if not _SAFE_MODEL_NAME_RE.fullmatch(resolved_model) or ".." in resolved_model:
        raise ValueError("invalid_model_name")

    target = dataset_path or DEFAULT_GOLDEN_DATASET_PATH
    # 若指定 text_only，先載入全集過濾出 text 題再套用 max_cases，確保題數如實反映文字題。
    loaded = load_golden_dataset(target, max_cases=None if text_only else max_cases)
    cases = [c for c in loaded if c.modality == "text"] if text_only else loaded
    if text_only and max_cases is not None:
        cases = cases[: max(0, max_cases)]

    results: list[BenchmarkCaseResult] = []
    with httpx.Client(verify=True, transport=transport) as client:
        for case in cases:
            raw_text, p_tok, o_tok, t_tok, latency_ms, reason_code = (
                _call_openai_compat_for_case(
                    case,
                    base_url=normalized_base,
                    model=resolved_model,
                    api_key=api_key,
                    timeout_seconds=timeout_seconds,
                    client=client,
                )
            )
            results.append(
                grade_golden_case(
                    case,
                    raw_text,
                    latency_ms=latency_ms,
                    prompt_tokens=p_tok,
                    output_tokens=o_tok,
                    thinking_tokens=t_tok,
                    reason_code=reason_code,
                )
            )

    return _aggregate_report(
        mode="live-openai-compat",
        profile=f"openai-compat:{resolved_model}",
        model=resolved_model,
        dataset_path=target,
        results=results,
        input_price_per_1m=input_price_per_1m,
        output_price_per_1m=output_price_per_1m,
    )


def format_benchmark_markdown(report: BenchmarkReport) -> str:
    """將單次 BenchmarkReport 格式化為繁體中文 Markdown 記分卡。"""
    cost_str = (
        f"${report.estimated_cost_usd:.6f}" if report.estimated_cost_usd is not None else "N/A"
    )
    lines = [
        "# 家健錄藥袋辨識 Benchmark 記分卡",
        "",
        f"- 模式：`{report.mode}`",
        f"- 模型：`{report.model}`",
        f"- 題數：**{report.passed_cases}/{report.total_cases}** 通過（無 Fatal/Major）",
        "",
        "| 指標 | 實測值 |",
        "| --- | ---: |",
        f"| Fatal Error Rate | {report.fatal_error_rate:.2f}% ({report.fatal_cases} 題) |",
        f"| Major Error Rate | {report.major_error_rate:.2f}% ({report.major_cases} 題) |",
        f"| Minor Error Rate | {report.minor_error_rate:.2f}% ({report.minor_cases} 題) |",
        f"| Dose Exact Match | {report.dose_exact_match:.2f}% |",
        f"| Dosage Form Accuracy | {report.dosage_form_accuracy:.2f}% |",
        f"| Null Abstention Rate | {report.null_abstention_rate:.2f}% |",
        f"| PII Leak Rate | {report.pii_leak_rate:.2f}% |",
        f"| JSON Valid Rate | {report.json_valid_rate:.2f}% |",
        f"| Latency p50 / p95 | {report.latency_p50_ms:.2f} / {report.latency_p95_ms:.2f} ms |",
        f"| Prompt / Output Tokens | {report.prompt_tokens:,} / {report.output_tokens:,} |",
        f"| Thinking Tokens | {report.thinking_tokens:,} |",
        f"| Estimated Cost (USD) | {cost_str} |",
    ]
    flagged = [r for r in report.results if r.findings]
    if flagged:
        lines.extend(["", "## 異常題目摘要", ""])
        for item in flagged:
            summary = "; ".join(f"[{f.severity}] {f.rule}" for f in item.findings)
            lines.append(f"- `{item.case_id}`（{item.category}）：{summary}")
    return "\n".join(lines)


def format_dry_run_markdown(estimate: DryRunEstimate) -> str:
    """格式化離線 token 與費用預估摘要。"""
    cost_line = (
        f"${estimate.estimated_cost_usd_min:.6f} – ${estimate.estimated_cost_usd_max:.6f}"
        if estimate.estimated_cost_usd_min is not None
        and estimate.estimated_cost_usd_max is not None
        else "未提供單價（可傳入 `--input-price-per-1m` / `--output-price-per-1m`）"
    )
    return "\n".join(
        [
            "# 家健錄 AI Benchmark 離線用量預估（Dry Run）",
            "",
            f"- 模型：`{estimate.model}`",
            f"- 題庫：`{estimate.dataset_path}`",
            f"- 總題數：**{estimate.total_cases}** 題"
            f"（純合成文字 {estimate.text_cases} 題 ＋ 合成藥袋圖 {estimate.image_cases} 題）",
            f"- 預估 Prompt Tokens：{estimate.estimated_prompt_tokens_min:,} – "
            f"{estimate.estimated_prompt_tokens_max:,}",
            f"- 預估 Output Tokens：{estimate.estimated_output_tokens_min:,} – "
            f"{estimate.estimated_output_tokens_max:,}",
            f"- 預估費用（USD）：{cost_line}",
        ]
    )


def _has_matching_case_coverage(baseline: BenchmarkReport, candidate: BenchmarkReport) -> bool:
    if not baseline.results or not candidate.results:
        return False
    base_ids = [r.case_id for r in baseline.results]
    cand_ids = [r.case_id for r in candidate.results]
    return len(base_ids) == len(cand_ids) and set(base_ids) == set(cand_ids)


def _passes_regression_gate(
    candidate: BenchmarkReport,
    baseline: BenchmarkReport | None = None,
) -> bool:
    # 必須有完整有效評測且與 baseline 覆蓋同一批題目，不可因 --max-cases 截斷或全數失敗
    # 而誤以 fatal_error_rate=0 放行。
    coverage_ok = True if baseline is None else _has_matching_case_coverage(baseline, candidate)
    return (
        coverage_ok
        and candidate.total_cases > 0
        and candidate.passed_cases == candidate.total_cases
        and candidate.fatal_error_rate == 0.0
        and candidate.pii_leak_rate == 0.0
        and candidate.json_valid_rate == 100.0
        and all(result.reason_code is None for result in candidate.results)
    )


def format_comparison_markdown(baseline: BenchmarkReport, candidate: BenchmarkReport) -> str:
    """產出兩組 BenchmarkReport 的並排回歸比較 Markdown 報表。"""

    def _delta_pp(a: float, b: float, *, lower_is_better: bool) -> str:
        diff = round(b - a, 2)
        sign = "+" if diff > 0 else ""
        if diff == 0:
            return "0.00 pp"
        marker = "✅" if ((diff < 0) == lower_is_better) else "⚠️"
        return f"{sign}{diff:.2f} pp {marker}"

    def _delta_num(a: float, b: float, unit: str) -> str:
        diff = round(b - a, 2)
        sign = "+" if diff > 0 else ""
        return f"{sign}{diff:.2f}{unit}"

    def _delta_int(a: int, b: int) -> str:
        diff = b - a
        sign = "+" if diff > 0 else ""
        return f"{sign}{diff:,}"

    base_cost = (
        f"${baseline.estimated_cost_usd:.6f}"
        if baseline.estimated_cost_usd is not None
        else "N/A"
    )
    cand_cost = (
        f"${candidate.estimated_cost_usd:.6f}"
        if candidate.estimated_cost_usd is not None
        else "N/A"
    )
    if baseline.estimated_cost_usd is not None and candidate.estimated_cost_usd is not None:
        cost_diff = candidate.estimated_cost_usd - baseline.estimated_cost_usd
        cost_sign = "+" if cost_diff > 0 else ""
        cost_delta = f"{cost_sign}${cost_diff:.6f}"
    else:
        cost_delta = "N/A"

    coverage_ok = _has_matching_case_coverage(baseline, candidate)
    if not coverage_ok:
        verdict = "FAIL（Baseline 與 Candidate 題庫覆蓋範圍不一致，禁止放行）"
    elif _passes_regression_gate(candidate, baseline):
        verdict = "PASS（零 Fatal 且無安全退步）"
    else:
        verdict = "FAIL（存在 Fatal、無效評測或重大失敗，禁止放行）"

    def _pp_row(label: str, a: float, b: float, *, lower_is_better: bool) -> str:
        delta = _delta_pp(a, b, lower_is_better=lower_is_better)
        return f"| {label} | {a:.2f}% | {b:.2f}% | {delta} |"

    lines = [
        "# 家健錄藥袋辨識模型／Prompt 回歸比較報表",
        "",
        f"- Baseline：`{baseline.profile}` / `{baseline.model}`（{baseline.total_cases} 題）",
        f"- Candidate：`{candidate.profile}` / `{candidate.model}`（{candidate.total_cases} 題）",
        f"- 回歸判讀：**{verdict}**",
        "",
        "| 指標 | Baseline | Candidate | 變化 (Δ) |",
        "| --- | ---: | ---: | ---: |",
        _pp_row(
            "Fatal Error Rate",
            baseline.fatal_error_rate,
            candidate.fatal_error_rate,
            lower_is_better=True,
        ),
        _pp_row(
            "Major Error Rate",
            baseline.major_error_rate,
            candidate.major_error_rate,
            lower_is_better=True,
        ),
        _pp_row(
            "Minor Error Rate",
            baseline.minor_error_rate,
            candidate.minor_error_rate,
            lower_is_better=True,
        ),
        _pp_row(
            "Dose Exact Match",
            baseline.dose_exact_match,
            candidate.dose_exact_match,
            lower_is_better=False,
        ),
        _pp_row(
            "Dosage Form Accuracy",
            baseline.dosage_form_accuracy,
            candidate.dosage_form_accuracy,
            lower_is_better=False,
        ),
        _pp_row(
            "Null Abstention Rate",
            baseline.null_abstention_rate,
            candidate.null_abstention_rate,
            lower_is_better=False,
        ),
        _pp_row(
            "PII Leak Rate",
            baseline.pii_leak_rate,
            candidate.pii_leak_rate,
            lower_is_better=True,
        ),
        _pp_row(
            "JSON Valid Rate",
            baseline.json_valid_rate,
            candidate.json_valid_rate,
            lower_is_better=False,
        ),
        f"| Latency p50 | {baseline.latency_p50_ms:.2f} ms | "
        f"{candidate.latency_p50_ms:.2f} ms | "
        f"{_delta_num(baseline.latency_p50_ms, candidate.latency_p50_ms, ' ms')} |",
        f"| Latency p95 | {baseline.latency_p95_ms:.2f} ms | "
        f"{candidate.latency_p95_ms:.2f} ms | "
        f"{_delta_num(baseline.latency_p95_ms, candidate.latency_p95_ms, ' ms')} |",
        f"| Prompt Tokens | {baseline.prompt_tokens:,} | "
        f"{candidate.prompt_tokens:,} | "
        f"{_delta_int(baseline.prompt_tokens, candidate.prompt_tokens)} |",
        f"| Output Tokens | {baseline.output_tokens:,} | "
        f"{candidate.output_tokens:,} | "
        f"{_delta_int(baseline.output_tokens, candidate.output_tokens)} |",
        f"| Thinking Tokens | {baseline.thinking_tokens:,} | "
        f"{candidate.thinking_tokens:,} | "
        f"{_delta_int(baseline.thinking_tokens, candidate.thinking_tokens)} |",
        f"| Estimated Cost (USD) | {base_cost} | {cand_cost} | {cost_delta} |",
    ]
    return "\n".join(lines)


def build_comparison_payload(baseline: BenchmarkReport, candidate: BenchmarkReport) -> str:
    """產出 `--compare --format json` 使用的結構化比較 JSON。"""
    payload = {
        "baseline": baseline.model_dump(mode="json"),
        "candidate": candidate.model_dump(mode="json"),
        "delta": {
            "fatal_error_rate_pp": round(
                candidate.fatal_error_rate - baseline.fatal_error_rate, 2
            ),
            "major_error_rate_pp": round(
                candidate.major_error_rate - baseline.major_error_rate, 2
            ),
            "minor_error_rate_pp": round(
                candidate.minor_error_rate - baseline.minor_error_rate, 2
            ),
            "dose_exact_match_pp": round(candidate.dose_exact_match - baseline.dose_exact_match, 2),
            "dosage_form_accuracy_pp": round(
                candidate.dosage_form_accuracy - baseline.dosage_form_accuracy, 2
            ),
            "null_abstention_rate_pp": round(
                candidate.null_abstention_rate - baseline.null_abstention_rate, 2
            ),
            "pii_leak_rate_pp": round(candidate.pii_leak_rate - baseline.pii_leak_rate, 2),
            "json_valid_rate_pp": round(candidate.json_valid_rate - baseline.json_valid_rate, 2),
            "latency_p50_ms_diff": round(candidate.latency_p50_ms - baseline.latency_p50_ms, 2),
            "latency_p95_ms_diff": round(candidate.latency_p95_ms - baseline.latency_p95_ms, 2),
            "prompt_tokens_diff": candidate.prompt_tokens - baseline.prompt_tokens,
            "output_tokens_diff": candidate.output_tokens - baseline.output_tokens,
            "thinking_tokens_diff": candidate.thinking_tokens - baseline.thinking_tokens,
        },
        "case_coverage_matched": _has_matching_case_coverage(baseline, candidate),
        "regression_gate_passed": _passes_regression_gate(candidate, baseline),
    }
    return json.dumps(payload, indent=2, ensure_ascii=False)
