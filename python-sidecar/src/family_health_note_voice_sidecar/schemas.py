"""
檔案用途：定義語音照護日誌與診間醫囑拆解的嚴格 Pydantic v2 請求／回應契約。
所在層：python-sidecar/src/family_health_note_voice_sidecar 資料契約層。
主要關聯：extractor.py、app.py、openapi_export.py、src/lib/ai/voiceSidecarTypes.ts。
"""

from __future__ import annotations

import re
from typing import Literal

from family_health_note_ai_eval.guardrails import Locale
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

SourceMode = Literal["care_log", "clinical_visit"]
ExtractorMode = Literal["deterministic", "openai_compat", "openai_compat_fallback"]
StoolColorFlag = Literal["normal", "black_tarry", "bloody", "pale", "unknown"]
DosageUnit = Literal["tablet", "capsule", "drop", "unknown"]
MedicationRoute = Literal["oral", "ophthalmic", "topical", "unknown"]
MedicationAction = Literal["take", "stop", "hold", "unknown"]

MAX_TRANSCRIPT_CHARS = 4000
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")


def normalize_patient_id(value: str) -> str:
    """去除前後空白並拒絕純空白或控制字元，防止無效 patient_id 流入草稿與 STT。"""
    if _CONTROL_CHAR_RE.search(value):
        msg = "patient_id_invalid_characters"
        raise ValueError(msg)
    normalized = value.strip()
    if not normalized:
        msg = "patient_id_blank"
        raise ValueError(msg)
    return normalized


class VoiceParseTranscriptRequest(BaseModel):
    """語音逐字稿拆解請求；強制攜帶明確 patient_id 以避免草稿跨病人混用。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    patient_id: str = Field(min_length=1, max_length=128)
    locale: Locale = "zh"
    source_mode: SourceMode = "care_log"
    transcript: str = Field(min_length=1, max_length=MAX_TRANSCRIPT_CHARS)
    patient_display_name: str | None = Field(default=None, max_length=80)

    @field_validator("patient_id", mode="after")
    @classmethod
    def _validate_patient_id(cls, value: str) -> str:
        return normalize_patient_id(value)

    @field_validator("transcript", mode="after")
    @classmethod
    def _validate_transcript(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            msg = "transcript_blank"
            raise ValueError(msg)
        return normalized


class BloodPressureDraft(BaseModel):
    """生理量測血壓草稿，僅允許落在生理常理區間內的讀值，絕不產出離譜數字。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    systolic: int = Field(ge=50, le=260)
    diastolic: int = Field(ge=30, le=160)
    pulse: int | None = Field(default=None, ge=30, le=220)
    source_excerpt: str = Field(min_length=1, max_length=160)

    @model_validator(mode="after")
    def _ensure_systolic_gt_diastolic(self) -> BloodPressureDraft:
        if self.systolic <= self.diastolic:
            msg = "收縮壓必須大於舒張壓"
            raise ValueError(msg)
        return self


class NutritionDraft(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    meal_summary: str = Field(min_length=1, max_length=160)
    portion_hint: str | None = Field(default=None, max_length=80)
    source_excerpt: str = Field(min_length=1, max_length=160)


class StoolObservationDraft(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    description: str = Field(min_length=1, max_length=160)
    color_flag: StoolColorFlag = "unknown"
    requires_urgent_clinical_attention: bool = False
    source_excerpt: str = Field(min_length=1, max_length=160)


class SymptomObservationDraft(BaseModel):
    """單項症狀觀察，必須明確區分正向發生與否定描述（如「沒有發燒」）。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    symptom_key: str = Field(min_length=1, max_length=40)
    label_zh: str = Field(min_length=1, max_length=60)
    label_id: str = Field(min_length=1, max_length=60)
    label_en: str = Field(min_length=1, max_length=60)
    is_negated: bool = False
    source_excerpt: str = Field(min_length=1, max_length=160)


class MedicationMentionDraft(BaseModel):
    """從口語或門診摘要中擷取的用藥待核對草稿，絕不直接修改正式藥單。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    raw_phrase: str = Field(min_length=1, max_length=160)
    dose_amount: float | None = Field(default=None, ge=0.5, le=9.0)
    dosage_unit: DosageUnit = "unknown"
    # 給藥途徑必須與劑型分開紀錄，不可因單位是「滴」就推論為眼藥水點眼。
    route: MedicationRoute = "unknown"
    times_per_day: int | None = Field(default=None, ge=1, le=10)
    instruction_action: MedicationAction = "unknown"
    do_not_split: bool = False
    do_not_crush: bool = False
    do_not_split_or_crush: bool = False


class ClinicalVisitAudienceDraft(BaseModel):
    """門診醫囑三受眾交接草稿（家屬版、看護印尼文圖卡、長輩口語版），嚴守非診斷紅線。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    family_summary_zh: str = Field(min_length=1, max_length=500)
    caregiver_card_id: str = Field(min_length=1, max_length=500)
    elder_voice_script_zh: str = Field(min_length=1, max_length=500)
    trilingual_consistent: bool = True


class VoiceCareDraftResponse(BaseModel):
    """Sidecar 統一回傳草稿；human_review_required 鎖定為必填 True 以強制人工確認。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    patient_id: str = Field(min_length=1, max_length=128)
    # 不設預設值，讓 OpenAPI required 與 TS 型別將其鎖定為不可省略之 true。
    human_review_required: Literal[True]
    source_mode: SourceMode
    extractor_mode: ExtractorMode = "deterministic"
    locale: Locale
    redacted_transcript: str
    blood_pressure: BloodPressureDraft | None = None
    nutrition: NutritionDraft | None = None
    stool: StoolObservationDraft | None = None
    symptoms: tuple[SymptomObservationDraft, ...] = ()
    medication_mentions: tuple[MedicationMentionDraft, ...] = ()
    visit_handoff: ClinicalVisitAudienceDraft | None = None
    red_flag_observations: tuple[str, ...] = ()
    prompt_injection_signals: tuple[str, ...] = ()
    clinical_guardrail_violations_blocked: int = 0
    warnings: tuple[str, ...] = ()

    @field_validator("patient_id", mode="after")
    @classmethod
    def _validate_response_patient_id(cls, value: str) -> str:
        return normalize_patient_id(value)


class HealthResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    status: Literal["ok"] = "ok"
    service: str = "family-health-note-voice-sidecar"
    db_write_enabled: Literal[False] = False


class SanitizedValidationErrorItem(BaseModel):
    """只暴露白名單欄位位置與錯誤代碼，確保輸入逐字稿與未知欄位名稱不外洩。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    loc: tuple[str, ...]
    code: str = Field(min_length=1, max_length=64)


class SanitizedValidationErrorResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    detail: Literal["validation_error"] = "validation_error"
    errors: tuple[SanitizedValidationErrorItem, ...]


class SanitizedErrorDetailResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    detail: str = Field(min_length=1, max_length=64)
