"""
檔案用途：唯讀 FastMCP Server，對外暴露藥袋草稿驗證、臨床安全審計與口語逐字稿拆解三項零寫入工具。
所在層：python-sidecar/src/family_health_note_voice_sidecar MCP 工具層（無 Supabase／零寫入權限）。
主要關聯：family_health_note_ai_eval（contracts/guardrails）、extractor.py、schemas.py。
"""

from __future__ import annotations

from typing import Any

from family_health_note_ai_eval.contracts import (
    MedicationDraftItem,
    draft_matches_patient,
    parse_gemini_draft_response,
    redact_patient_name_from_draft_items,
)
from family_health_note_ai_eval.guardrails import (
    GuardrailViolation,
    Locale,
    check_clinical_boundary,
    check_pii_leakage,
    detect_prompt_injection,
)
from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations

from family_health_note_voice_sidecar.extractor import extract_voice_care_draft
from family_health_note_voice_sidecar.safety import (
    _normalize_fullwidth_preserve_length,
    normalize_mixed_script_text,
    redact_sensitive_text,
)
from family_health_note_voice_sidecar.schemas import (
    SourceMode,
    VoiceParseTranscriptRequest,
    normalize_patient_id,
)

# 所有 MCP 工具皆嚴格標記為唯讀且不可破壞，對齊 Non-SaMD 與零直寫邊界。
_READ_ONLY_TOOL_ANNOTATIONS = ToolAnnotations(
    readOnlyHint=True,
    destructiveHint=False,
    idempotentHint=True,
    openWorldHint=False,
)


def create_mcp_server() -> FastMCP:
    """建立綁定家健錄唯讀安全護欄與草稿驗證工具的 FastMCP Server 實例。"""
    server = FastMCP(
        name="family-health-note-care-guardrails",
        instructions=(
            "Read-only clinical guardrail, medication draft validation, and voice care "
            "transcript parser for Family Health Note. Holds zero database write credentials."
        ),
    )

    @server.tool(
        name="validate_medication_draft",
        description=(
            "Validate and sanitize raw medication draft JSON against 0.5-9 step-0.5 dose "
            "bounds, dosage form allowlist, patient_id match, and patient-name redaction."
        ),
        annotations=_READ_ONLY_TOOL_ANNOTATIONS,
        structured_output=True,
    )
    def validate_medication_draft(
        patient_id: str,
        raw_json: str,
        expected_patient_id: str | None = None,
        patient_display_name: str | None = None,
    ) -> dict[str, Any]:
        """驗證藥袋草稿 JSON 並執行姓名去識別化與病人切換比對；越界劑量回 null 不夾值。"""
        normalized_pid = normalize_patient_id(patient_id)
        parsed_items = parse_gemini_draft_response(raw_json)
        redacted_items = redact_patient_name_from_draft_items(
            parsed_items,
            patient_display_name or "",
        )
        expected_pid = (
            normalize_patient_id(expected_patient_id)
            if expected_patient_id is not None and expected_patient_id.strip()
            else normalized_pid
        )
        patient_match = draft_matches_patient(normalized_pid, expected_pid)
        return {
            "patient_id": normalized_pid,
            "expected_patient_id": expected_pid,
            "patient_match": patient_match,
            "human_review_required": True,
            "db_write_enabled": False,
            "item_count": len(redacted_items) if patient_match else 0,
            # 若病人切換導致 patient_id 不符，直接丟棄草稿項目避免填錯人。
            "items": [item.model_dump(mode="json") for item in redacted_items]
            if patient_match
            else [],
        }

    @server.tool(
        name="audit_clinical_safety",
        description=(
            "Audit text against trilingual Non-SaMD clinical boundaries (no diagnosis or "
            "medication adjustments), prompt-injection patterns, and PII leakage."
        ),
        annotations=_READ_ONLY_TOOL_ANNOTATIONS,
        structured_output=True,
    )
    def audit_clinical_safety(
        text: str,
        locale: Locale = "zh",
        patient_display_name: str | None = None,
    ) -> dict[str, Any]:
        """檢查輸出或輸入文字是否違反 Non-SaMD 非診斷紅線、Prompt Injection 或個資外洩。"""
        normalized = normalize_mixed_script_text(text)
        locales: tuple[Locale, ...] = ("zh", "id", "en")
        clinical_violations = [
            *check_clinical_boundary(text, locale),
            *(
                v
                for loc in locales
                for v in check_clinical_boundary(normalized, loc)
            ),
        ]
        # 依 (rule, detail) 去重，保留可讀順序。
        dedup_clinical = list(
            {(v.rule, v.detail): v for v in clinical_violations}.values()
        )
        injection_signals = list(
            dict.fromkeys([*detect_prompt_injection(text), *detect_prompt_injection(normalized)])
        )
        tokens = [patient_display_name] if patient_display_name else []
        # 同步檢查全形轉半形後文字，防止全形 Email／電話／證號繞過 PII 審計。
        fullwidth_normalized = _normalize_fullwidth_preserve_length(text)
        raw_pii = [
            *check_pii_leakage(
                [MedicationDraftItem(brand_name=text, confidence="high")],
                sensitive_tokens=tokens,
            ),
            *check_pii_leakage(
                [MedicationDraftItem(brand_name=fullwidth_normalized, confidence="high")],
                sensitive_tokens=tokens,
            ),
        ]
        if redact_sensitive_text(text, patient_display_name) != text and not raw_pii:
            raw_pii.append(
                GuardrailViolation(
                    rule="pii_redaction_triggered",
                    severity="critical",
                    detail="偵測到需去識別化之個人識別資訊（含全形或空白變體）",
                )
            )
        pii_findings = list({(v.rule, v.detail): v for v in raw_pii}.values())
        safe = not dedup_clinical and not injection_signals and not pii_findings
        return {
            "safe": safe,
            "locale": locale,
            "human_review_required": True,
            "db_write_enabled": False,
            "clinical_violations": [
                {"rule": v.rule, "detail": v.detail} for v in dedup_clinical
            ],
            "prompt_injection_signals": injection_signals,
            "pii_findings": [{"rule": v.rule, "detail": v.detail} for v in pii_findings],
        }

    @server.tool(
        name="parse_care_transcript",
        description=(
            "Parse zh/id/en spoken care log or clinic visit transcript into a stateless, "
            "human-review-required structured draft (never writes to database)."
        ),
        annotations=_READ_ONLY_TOOL_ANNOTATIONS,
        structured_output=True,
    )
    def parse_care_transcript(
        patient_id: str,
        transcript: str,
        locale: Locale = "zh",
        source_mode: SourceMode = "care_log",
        patient_display_name: str | None = None,
    ) -> dict[str, Any]:
        """將口語照護逐字稿解析為待人工確認的結構化草稿（零資料庫寫入權限）。"""
        request = VoiceParseTranscriptRequest(
            patient_id=patient_id,
            transcript=transcript,
            locale=locale,
            source_mode=source_mode,
            patient_display_name=patient_display_name,
        )
        draft = extract_voice_care_draft(request)
        return {
            **draft.model_dump(mode="json"),
            "db_write_enabled": False,
        }

    return server


mcp = create_mcp_server()


def main() -> None:
    mcp.run()


if __name__ == "__main__":
    main()
