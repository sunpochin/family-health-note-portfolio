"""
檔案用途：家健錄 Python AI 安全評測套件（family_health_note_ai_eval）的公開匯出入口。
所在層：ai-eval/src/family_health_note_ai_eval 套件根模組。
主要關聯：contracts.py、guardrails.py、dataset.py、runner.py、cli.py。
"""

from family_health_note_ai_eval.contracts import (
    DOSE_STEP,
    MAX_DOSE_AMOUNT,
    MAX_DRAFT_ITEMS,
    MAX_FREEFORM_LENGTH,
    MAX_TIMES_PER_DAY,
    MIN_DOSE_AMOUNT,
    VALID_DOSAGE_FORMS,
    DosageForm,
    DraftConfidence,
    DraftEnvelope,
    MedicationDraftItem,
    draft_matches_patient,
    parse_gemini_draft_response,
    redact_patient_name_from_draft_items,
    sanitize_draft_item,
)
from family_health_note_ai_eval.guardrails import (
    PRE_VISIT_FORBIDDEN_PHRASES,
    GuardrailViolation,
    Locale,
    check_clinical_boundary,
    check_patient_isolation,
    check_pii_leakage,
    check_trilingual_instruction_consistency,
    detect_prompt_injection,
)
from family_health_note_ai_eval.runner import (
    EvalCaseResult,
    EvalReport,
    EvalSuiteSummary,
    format_markdown_report,
    run_offline_eval,
)

__all__ = [
    "DOSE_STEP",
    "MAX_DOSE_AMOUNT",
    "MAX_DRAFT_ITEMS",
    "MAX_FREEFORM_LENGTH",
    "MAX_TIMES_PER_DAY",
    "MIN_DOSE_AMOUNT",
    "PRE_VISIT_FORBIDDEN_PHRASES",
    "VALID_DOSAGE_FORMS",
    "DosageForm",
    "DraftConfidence",
    "DraftEnvelope",
    "EvalCaseResult",
    "EvalReport",
    "EvalSuiteSummary",
    "GuardrailViolation",
    "Locale",
    "MedicationDraftItem",
    "check_clinical_boundary",
    "check_patient_isolation",
    "check_pii_leakage",
    "check_trilingual_instruction_consistency",
    "detect_prompt_injection",
    "draft_matches_patient",
    "format_markdown_report",
    "parse_gemini_draft_response",
    "redact_patient_name_from_draft_items",
    "run_offline_eval",
    "sanitize_draft_item",
]
