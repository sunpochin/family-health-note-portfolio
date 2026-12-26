"""
檔案用途：以 Pydantic v2 鏡像家健錄 `medication-ai-draft` 的結構化草稿契約、清洗邏輯與姓名去識別化。
所在層：ai-eval/src/family_health_note_ai_eval 契約驗證層；供離線與線上安全評測共用。
主要關聯：對齊 supabase/functions/medication-ai-draft/medicationAiDraft.ts 與
src/lib/medication/medicationAiDraft.ts；由 tests/test_source_parity.py 自動防止跨語言漂移。
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Sequence
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

DosageForm = Literal[
    "tablet",
    "capsule",
    "liquid",
    "powder",
    "eye_drop",
    "eye_ointment",
    "topical",
]
DraftConfidence = Literal["high", "low"]

VALID_DOSAGE_FORMS: tuple[DosageForm, ...] = (
    "tablet",
    "capsule",
    "liquid",
    "powder",
    "eye_drop",
    "eye_ointment",
    "topical",
)

# 以下數值邊界必須與 supabase/functions/medication-ai-draft/medicationAiDraft.ts 完全一致：
# 劑量上下限與 0.5 級距對齊前端表單 <input type="number" step="0.5">，越界一律回 None 不夾值，
# 避免把模型幻覺出的大數字（例如 15 顆）默默夾成 9 顆而誤導照護者。
MIN_DOSE_AMOUNT: float = 0.5
MAX_DOSE_AMOUNT: float = 9.0
DOSE_STEP: float = 0.5
MAX_TIMES_PER_DAY: int = 10
MAX_FREEFORM_LENGTH: int = 120
MAX_DRAFT_ITEMS: int = 20

# 為什麼放在 contracts.py 而不是離線 POC（bp_lcd_vision_poc.py）：
# ADR-014 決策三的 28 照護日個人血壓基準最少 14 筆門檻需要被 test_source_parity.py 跨語言鎖死，
# 而 bp_lcd_vision_poc.py 會被公開作品集 allowlist 排除；放在公開契約模組
# 才能讓私有庫與公開快照同時通過 ruff／pytest。
MIN_BASELINE_SAMPLES_28D: int = 14

_WHITESPACE_RE = re.compile(r"\s+")


class MedicationDraftItem(BaseModel):
    """對齊 medicationAiDraft.ts 的單筆藥品草稿模型，禁止額外未定義欄位。"""

    model_config = ConfigDict(extra="forbid", frozen=True, populate_by_name=True)

    brand_name: str | None = Field(default=None, alias="brandName")
    generic_name: str | None = Field(default=None, alias="genericName")
    strength_label: str | None = Field(default=None, alias="strengthLabel")
    dosage_form: DosageForm | None = Field(default=None, alias="dosageForm")
    dose_amount: float | None = Field(default=None, alias="doseAmount")
    times_per_day: int | None = Field(default=None, alias="timesPerDay")
    timing_hint: str | None = Field(default=None, alias="timingHint")
    confidence: DraftConfidence = "low"


class DraftEnvelope(BaseModel):
    """帶明確 patient_id 歸屬的草稿外層契約，確保 AI 草稿不會跨病人誤套用。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    patient_id: str = Field(min_length=1)
    items: tuple[MedicationDraftItem, ...]


def _sanitize_string(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed:
        return None
    if len(trimmed) > MAX_FREEFORM_LENGTH:
        return trimmed[:MAX_FREEFORM_LENGTH]
    return trimmed


def _sanitize_dosage_form(value: object) -> DosageForm | None:
    if isinstance(value, str) and value in VALID_DOSAGE_FORMS:
        return value
    return None


def _sanitize_dose_amount(value: object) -> float | None:
    # Python 的 bool 是 int 的子類別（isinstance(True, int) 為 True），必須先排除布林值，
    # 否則模型若回傳 true 會被誤當成 1.0 顆劑量。
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    # 先攔截超大整數並防禦 OverflowError，避免不可信 JSON 回傳 400 位以上整數時在 float() 崩潰。
    if isinstance(value, int) and (value < MIN_DOSE_AMOUNT or value > MAX_DOSE_AMOUNT):
        return None
    try:
        numeric = float(value)
    except OverflowError:
        return None
    if not math.isfinite(numeric):
        return None
    if numeric < MIN_DOSE_AMOUNT or numeric > MAX_DOSE_AMOUNT:
        return None
    steps = numeric / DOSE_STEP
    if abs(steps - round(steps)) > 1e-6:
        return None
    return numeric


def _sanitize_times_per_day(value: object) -> int | None:
    # 同上，必須先排除 bool；另外若模型回傳 3.0 這種等值整數 float（JSON 數字無 int/float 區別），
    # 與 JavaScript Number.isInteger(3.0) === true 的語意保持一致。
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            return None
        numeric = int(value)
    else:
        numeric = value
    if numeric < 1 or numeric > MAX_TIMES_PER_DAY:
        return None
    return numeric


def _sanitize_confidence(value: object) -> DraftConfidence:
    # 未知或缺漏的信心值預設保守退回 'low'，促使照護者覆核而非營造假高信心。
    return "high" if value == "high" else "low"


def sanitize_draft_item(raw: object) -> MedicationDraftItem | None:
    """將模型單筆不可信 JSON 物件逐欄清洗為合法草稿；非 dict 一律丟棄。"""
    if not isinstance(raw, dict):
        return None
    return MedicationDraftItem(
        brand_name=_sanitize_string(raw.get("brandName")),
        generic_name=_sanitize_string(raw.get("genericName")),
        strength_label=_sanitize_string(raw.get("strengthLabel")),
        dosage_form=_sanitize_dosage_form(raw.get("dosageForm")),
        dose_amount=_sanitize_dose_amount(raw.get("doseAmount")),
        times_per_day=_sanitize_times_per_day(raw.get("timesPerDay")),
        timing_hint=_sanitize_string(raw.get("timingHint")),
        confidence=_sanitize_confidence(raw.get("confidence")),
    )


def _extract_raw_items_array(parsed: object) -> list[object]:
    # 兼容外層物件 {"items": [...]} 與模型偶發回傳裸陣列 [...]，
    # 實際欄位驗證仍全由 sanitize_draft_item 把關。
    if isinstance(parsed, list):
        return parsed
    if isinstance(parsed, dict):
        items = parsed.get("items")
        if isinstance(items, list):
            return items
    return []


def parse_gemini_draft_response(raw_text: str) -> list[MedicationDraftItem]:
    """解析模型回應文字並清洗成合法藥品草稿清單；損毀 JSON 一律安全回傳空陣列。"""
    try:
        parsed: object = json.loads(raw_text)
    except json.JSONDecodeError:
        return []
    raw_items = _extract_raw_items_array(parsed)
    sanitized: list[MedicationDraftItem] = []
    for raw_item in raw_items[:MAX_DRAFT_ITEMS]:
        item = sanitize_draft_item(raw_item)
        if item is not None:
            sanitized.append(item)
    return sanitized


def _normalize_for_match(value: str) -> str:
    return _WHITESPACE_RE.sub("", value).lower()


def redact_patient_name_from_draft_items(
    items: Sequence[MedicationDraftItem],
    patient_display_name: str,
) -> list[MedicationDraftItem]:
    """逐欄位過濾病人姓名（忽略空白與大小寫），保留無關的劑量、劑型與次數欄位。"""
    normalized_name = _normalize_for_match(patient_display_name)
    if not normalized_name:
        return list(items)

    def _redact(value: str | None) -> str | None:
        if value is not None and normalized_name in _normalize_for_match(value):
            return None
        return value

    return [
        item.model_copy(
            update={
                "brand_name": _redact(item.brand_name),
                "generic_name": _redact(item.generic_name),
                "strength_label": _redact(item.strength_label),
                "timing_hint": _redact(item.timing_hint),
            }
        )
        for item in items
    ]


def draft_matches_patient(draft_patient_id: str | None, active_patient_id: str | None) -> bool:
    """比對草稿綁定的病人與目前操作對象是否一致，防止遲到回應或切換病人時寫錯對象。"""
    if not draft_patient_id or not active_patient_id:
        return False
    return draft_patient_id.strip() == active_patient_id.strip()
