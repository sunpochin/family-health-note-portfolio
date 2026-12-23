"""
檔案用途：跨語言契約一致性測試，直接讀取 TypeScript 原始碼以防止 Python ai-eval 規則與正式程式漂移。
所在層：ai-eval/tests 跨語言防漂移守門層。
主要關聯：supabase/functions/medication-ai-draft/medicationAiDraft.ts、src/lib/preVisitBrief.ts、
family_health_note_ai_eval.contracts、family_health_note_ai_eval.guardrails、family_health_note_ai_eval.medication_prompt。
"""

from __future__ import annotations

import ast
import json
import re
from pathlib import Path

from family_health_note_ai_eval.benchmark import DEFAULT_BENCHMARK_MODEL
from family_health_note_ai_eval.contracts import (
    DOSE_STEP,
    MAX_DOSE_AMOUNT,
    MAX_DRAFT_ITEMS,
    MAX_FREEFORM_LENGTH,
    MAX_TIMES_PER_DAY,
    MIN_DOSE_AMOUNT,
    VALID_DOSAGE_FORMS,
)
from family_health_note_ai_eval.guardrails import PRE_VISIT_FORBIDDEN_PHRASES
from family_health_note_ai_eval.medication_prompt import (
    MEDICATION_DRAFT_PROMPT_LINES,
    MEDICATION_DRAFT_RESPONSE_SCHEMA,
    build_medication_draft_prompt,
)
from family_health_note_ai_eval.runner import DEFAULT_LIVE_GEMINI_MODEL

REPO_ROOT = Path(__file__).resolve().parents[2]
MEDICATION_AI_DRAFT_TS = REPO_ROOT / "supabase/functions/medication-ai-draft/medicationAiDraft.ts"
PRE_VISIT_BRIEF_TS = REPO_ROOT / "src/lib/preVisitBrief.ts"


def _extract_ts_number(source: str, const_name: str) -> float:
    match = re.search(rf"const\s+{re.escape(const_name)}\s*=\s*([0-9]+(?:\.[0-9]+)?)", source)
    assert match is not None, f"在 TypeScript 原始碼中找不到常數 {const_name}"
    return float(match.group(1))


def _extract_ts_string_array(source: str, anchor_pattern: str) -> tuple[str, ...]:
    match = re.search(anchor_pattern, source, re.DOTALL)
    assert match is not None, f"在 TypeScript 原始碼中找不到樣式: {anchor_pattern}"
    array_literal = match.group(1)
    # TypeScript 單引號字串陣列（允許尾端逗號）正好符合 Python list literal 語法，
    # 用 ast.literal_eval 安全解析，不執行任何程式碼。
    parsed = ast.literal_eval(array_literal)
    assert isinstance(parsed, list)
    return tuple(str(item) for item in parsed)


def _extract_ts_schema_object(source: str, ts_dosage_forms: tuple[str, ...]) -> dict[str, object]:
    match = re.search(
        r"export\s+const\s+GEMINI_DRAFT_RESPONSE_SCHEMA\s*=\s*(\{.*?\})\s+as\s+const",
        source,
        re.DOTALL,
    )
    assert match is not None, "在 TypeScript 原始碼中找不到 GEMINI_DRAFT_RESPONSE_SCHEMA"
    obj_literal = match.group(1)
    # 將受控子集的 TS 物件字面量轉成標準 JSON 解析，確保欄位名稱、enum 與 required 完全同步。
    obj_literal = obj_literal.replace("VALID_DOSAGE_FORMS", json.dumps(list(ts_dosage_forms)))
    obj_literal = re.sub(r"'([^']*)'", r'"\1"', obj_literal)
    obj_literal = re.sub(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*:", r'"\1":', obj_literal)
    obj_literal = re.sub(r",(\s*[}\]])", r"\1", obj_literal)
    parsed = json.loads(obj_literal)
    assert isinstance(parsed, dict)
    return parsed


def test_python_contracts_match_medication_ai_draft_ts() -> None:
    ts_source = MEDICATION_AI_DRAFT_TS.read_text(encoding="utf-8")

    ts_dosage_forms = _extract_ts_string_array(
        ts_source,
        r"const\s+VALID_DOSAGE_FORMS\s*:\s*DosageForm\[\]\s*=\s*(\[[^\]]+\])",
    )
    assert ts_dosage_forms == VALID_DOSAGE_FORMS
    assert _extract_ts_number(ts_source, "MIN_DOSE_AMOUNT") == MIN_DOSE_AMOUNT
    assert _extract_ts_number(ts_source, "MAX_DOSE_AMOUNT") == MAX_DOSE_AMOUNT
    assert _extract_ts_number(ts_source, "DOSE_STEP") == DOSE_STEP
    assert int(_extract_ts_number(ts_source, "MAX_TIMES_PER_DAY")) == MAX_TIMES_PER_DAY
    assert int(_extract_ts_number(ts_source, "MAX_FREEFORM_LENGTH")) == MAX_FREEFORM_LENGTH
    assert int(_extract_ts_number(ts_source, "MAX_DRAFT_ITEMS")) == MAX_DRAFT_ITEMS

    model_match = re.search(r"export\s+const\s+DEFAULT_GEMINI_MODEL\s*=\s*'([^']+)'", ts_source)
    assert model_match is not None, "在 TypeScript 原始碼中找不到 DEFAULT_GEMINI_MODEL"
    assert model_match.group(1) == DEFAULT_LIVE_GEMINI_MODEL
    assert model_match.group(1) == DEFAULT_BENCHMARK_MODEL


def test_python_prompt_and_schema_match_medication_ai_draft_ts() -> None:
    ts_source = MEDICATION_AI_DRAFT_TS.read_text(encoding="utf-8")

    ts_dosage_forms = _extract_ts_string_array(
        ts_source,
        r"const\s+VALID_DOSAGE_FORMS\s*:\s*DosageForm\[\]\s*=\s*(\[[^\]]+\])",
    )
    ts_prompt_lines = _extract_ts_string_array(
        ts_source,
        r"export\s+function\s+buildGeminiDraftPrompt\(\):\s*string\s*\{\s*return\s*(\[.*?\])\.join\('\\n'\)",
    )
    assert len(ts_prompt_lines) == 7
    assert ts_prompt_lines == MEDICATION_DRAFT_PROMPT_LINES
    assert "\n".join(ts_prompt_lines) == build_medication_draft_prompt()

    ts_schema = _extract_ts_schema_object(ts_source, ts_dosage_forms)
    assert ts_schema == MEDICATION_DRAFT_RESPONSE_SCHEMA


def test_python_forbidden_phrases_match_pre_visit_brief_ts() -> None:
    ts_source = PRE_VISIT_BRIEF_TS.read_text(encoding="utf-8")
    block_match = re.search(
        r"export\s+const\s+PRE_VISIT_FORBIDDEN_PHRASES\s*:\s*Record<Locale,\s*string\[\]>\s*=\s*\{(.*?)\}",
        ts_source,
        re.DOTALL,
    )
    assert block_match is not None, "找不到 PRE_VISIT_FORBIDDEN_PHRASES 定義"
    block = block_match.group(1)

    for locale in ("zh", "id", "en"):
        ts_phrases = _extract_ts_string_array(block, rf"\b{locale}\s*:\s*(\[[^\]]+\])")
        assert PRE_VISIT_FORBIDDEN_PHRASES[locale] == ts_phrases
