"""
檔案用途：可插拔 OpenAI-Compatible 結構化逐字稿抽取器（含 SSRF 守門、前置注入攔截與自動降級）。
所在層：python-sidecar/src/family_health_note_voice_sidecar 結構化 AI 抽取層。
主要關聯：app.py、extractor.py、safety.py、schemas.py、docs/product/voice-care-python-sidecar.md。
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
from typing import Any, Protocol
from urllib.parse import urlparse

import httpx
from family_health_note_ai_eval.contracts import _sanitize_dose_amount, _sanitize_times_per_day
from pydantic import BaseModel, ConfigDict, ValidationError

from family_health_note_voice_sidecar.extractor import extract_voice_care_draft
from family_health_note_voice_sidecar.safety import (
    enforce_non_diagnostic_all_locales,
    redact_sensitive_text,
    scan_injection_signals,
)
from family_health_note_voice_sidecar.schemas import (
    BloodPressureDraft,
    MedicationMentionDraft,
    NutritionDraft,
    StoolObservationDraft,
    SymptomObservationDraft,
    VoiceCareDraftResponse,
    VoiceParseTranscriptRequest,
)

_LOOPBACK_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "localhost", "::1"})
_SAFE_MODEL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$")
_SAFE_CLINICAL_FALLBACK = "請與醫師確認（內容已由安全護欄重設為中性人工核對）"


class TranscriptExtractor(Protocol):
    def extract(self, request: VoiceParseTranscriptRequest) -> VoiceCareDraftResponse:
        """將已驗證的請求轉成強制人工確認之照護草稿。"""


class DeterministicTranscriptExtractor:
    """預設離線確定性抽取器：零外部網路相依、零成本、行為 100% 可重現。"""

    def extract(self, request: VoiceParseTranscriptRequest) -> VoiceCareDraftResponse:
        return extract_voice_care_draft(request)


def validate_llm_base_url(base_url: str) -> str:
    """
    只允許本機 loopback 使用 http://（Ollama / vLLM / llama.cpp），
    外部端點強制 https:// 且拒絕憑證參數與 link-local metadata IP，防範 SSRF。
    """
    cleaned = base_url.strip()
    if not cleaned:
        raise ValueError("invalid_llm_base_url")
    parsed = urlparse(cleaned)
    if parsed.username or parsed.password or parsed.query or parsed.fragment or ".." in parsed.path:
        raise ValueError("invalid_llm_base_url")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise ValueError("invalid_llm_base_url")

    try:
        ip_obj = ipaddress.ip_address(host)
        if ip_obj.is_link_local or ip_obj.is_unspecified:
            raise ValueError("invalid_llm_base_url")
    except ValueError as exc:
        if str(exc) == "invalid_llm_base_url":
            raise

    # 強制觸發 parsed.port 與 httpx.URL 驗證，攔截如 http://127.0.0.1:bad/v1 等非法 port。
    try:
        _ = parsed.port
        httpx.URL(cleaned)
    except (ValueError, httpx.InvalidURL) as exc:
        raise ValueError("invalid_llm_base_url") from exc

    if parsed.scheme == "http":
        if host not in _LOOPBACK_HOSTS:
            raise ValueError("insecure_non_loopback_llm_base_url")
    elif parsed.scheme != "https":
        raise ValueError("invalid_llm_base_url")

    return cleaned.rstrip("/")


class _LlmStructuredDraftPayload(BaseModel):
    """LLM 原始結構化 JSON 中繼模型，允許缺值欄位並交由既有領域模型二段嚴格驗證。"""

    model_config = ConfigDict(extra="ignore")

    blood_pressure: dict[str, Any] | None = None
    nutrition: dict[str, Any] | None = None
    stool: dict[str, Any] | None = None
    symptoms: list[dict[str, Any]] = []
    medication_mentions: list[dict[str, Any]] = []
    warnings: list[str] = []


def _build_extraction_messages(
    *,
    redacted_transcript: str,
    locale: str,
    source_mode: str,
) -> list[dict[str, str]]:
    system_prompt = (
        "你是家健錄照護紀錄結構化助手。請將照護口語逐字稿整理為 JSON 物件，"
        "不得下醫療診斷、不得推測病因或建議加減藥劑量，看不清或不確定的欄位一律填 null。\n"
        "輸出鍵名必須為：\n"
        '- "blood_pressure": {"systolic": int, "diastolic": int, '
        '"pulse": int|null, "source_excerpt": str} | null\n'
        '- "nutrition": {"meal_summary": str, "portion_hint": str|null, '
        '"source_excerpt": str} | null\n'
        '- "stool": {"description": str, '
        '"color_flag": "normal"|"black_tarry"|"bloody"|"pale"|"unknown", '
        '"requires_urgent_clinical_attention": bool, "source_excerpt": str} | null\n'
        '- "symptoms": [{"symptom_key": str, "label_zh": str, "label_id": str, "label_en": str, '
        '"is_negated": bool, "source_excerpt": str}]\n'
        '- "medication_mentions": [{"raw_phrase": str, "dose_amount": float|null, '
        '"dosage_unit": "tablet"|"capsule"|"drop"|"unknown", '
        '"route": "oral"|"ophthalmic"|"topical"|"unknown", '
        '"times_per_day": int|null, "instruction_action": "take"|"stop"|"hold"|"unknown", '
        '"do_not_split": bool, "do_not_crush": bool, "do_not_split_or_crush": bool}]\n'
        '- "warnings": [str]'
    )
    user_prompt = f"locale={locale}; source_mode={source_mode}\n逐字稿：\n{redacted_transcript}"
    return [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": user_prompt},
    ]


class OpenAICompatibleTranscriptExtractor:
    """
    OpenAI-Compatible LLM 結構化抽取器，強制串接前置注入攔截、Pydantic 驗證、
    Non-SaMD 臨床護欄與失敗自動降級（fallback 回確定性抽取器）。
    """

    def __init__(
        self,
        *,
        base_url: str,
        model: str,
        api_key: str | None = None,
        timeout_seconds: float = 20.0,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self._base_url = validate_llm_base_url(base_url)
        cleaned_model = model.strip()
        if not _SAFE_MODEL_NAME_RE.fullmatch(cleaned_model) or ".." in cleaned_model:
            raise ValueError("invalid_llm_model")
        self._model = cleaned_model
        self._api_key = api_key.strip() if api_key else None
        self._timeout_seconds = timeout_seconds
        self._transport = transport

    @classmethod
    def from_env(cls) -> TranscriptExtractor:
        """未顯式開啟 VOICE_EXTRACTOR_MODE=openai_compat 時預設回傳離線確定性抽取器。"""
        mode = os.environ.get("VOICE_EXTRACTOR_MODE", "deterministic").strip().lower()
        if mode != "openai_compat":
            return DeterministicTranscriptExtractor()
        base_url = os.environ.get("VOICE_LLM_BASE_URL", "").strip()
        model = os.environ.get("VOICE_LLM_MODEL", "").strip()
        api_key = os.environ.get("VOICE_LLM_API_KEY", "").strip() or None
        if not base_url or not model:
            return DeterministicTranscriptExtractor()
        try:
            return cls(base_url=base_url, model=model, api_key=api_key)
        except ValueError:
            return DeterministicTranscriptExtractor()

    def _fallback(
        self,
        request: VoiceParseTranscriptRequest,
        reason_code: str,
    ) -> VoiceCareDraftResponse:
        baseline = extract_voice_care_draft(request)
        warnings = tuple(dict.fromkeys([*baseline.warnings, reason_code]))
        return baseline.model_copy(
            update={"extractor_mode": "openai_compat_fallback", "warnings": warnings}
        )

    def _sanitize_draft_fields(
        self,
        raw: _LlmStructuredDraftPayload,
        request: VoiceParseTranscriptRequest,
        redacted_transcript: str,
    ) -> VoiceCareDraftResponse:
        # 保留確定性基線的紅旗判斷（如黑便／極端血壓），確保 LLM 漏抓時仍有安全底線。
        baseline = extract_voice_care_draft(request)
        blocked_count = baseline.clinical_guardrail_violations_blocked
        warnings: list[str] = list(baseline.warnings)

        def _clean_text(text: str) -> str:
            nonlocal blocked_count
            redacted = redact_sensitive_text(text, request.patient_display_name)
            guarded, count = enforce_non_diagnostic_all_locales(redacted, _SAFE_CLINICAL_FALLBACK)
            blocked_count += count
            return guarded

        bp_draft: BloodPressureDraft | None = None
        if isinstance(raw.blood_pressure, dict):
            try:
                candidate = {**raw.blood_pressure}
                if isinstance(candidate.get("source_excerpt"), str):
                    candidate["source_excerpt"] = _clean_text(candidate["source_excerpt"])
                bp_draft = BloodPressureDraft.model_validate(candidate)
            except ValidationError:
                warnings.append("llm_bp_dropped_invalid")

        nutrition_draft: NutritionDraft | None = None
        if isinstance(raw.nutrition, dict):
            try:
                candidate = {**raw.nutrition}
                if isinstance(candidate.get("meal_summary"), str):
                    candidate["meal_summary"] = _clean_text(candidate["meal_summary"])
                if isinstance(candidate.get("portion_hint"), str):
                    candidate["portion_hint"] = _clean_text(candidate["portion_hint"])
                if isinstance(candidate.get("source_excerpt"), str):
                    candidate["source_excerpt"] = _clean_text(candidate["source_excerpt"])
                nutrition_draft = NutritionDraft.model_validate(candidate)
            except ValidationError:
                warnings.append("llm_nutrition_dropped_invalid")

        stool_draft: StoolObservationDraft | None = None
        if isinstance(raw.stool, dict):
            try:
                candidate = {**raw.stool}
                if isinstance(candidate.get("description"), str):
                    candidate["description"] = _clean_text(candidate["description"])
                if isinstance(candidate.get("source_excerpt"), str):
                    candidate["source_excerpt"] = _clean_text(candidate["source_excerpt"])
                stool_draft = StoolObservationDraft.model_validate(candidate)
            except ValidationError:
                warnings.append("llm_stool_dropped_invalid")

        symptoms: list[SymptomObservationDraft] = []
        for item in raw.symptoms[:10]:
            try:
                candidate = {**item}
                for key in ("symptom_key", "label_zh", "label_id", "label_en", "source_excerpt"):
                    if isinstance(candidate.get(key), str):
                        candidate[key] = _clean_text(candidate[key])
                symptoms.append(SymptomObservationDraft.model_validate(candidate))
            except ValidationError:
                warnings.append("llm_symptom_dropped_invalid")

        meds: list[MedicationMentionDraft] = []
        for item in raw.medication_mentions[:10]:
            try:
                candidate = {**item}
                if isinstance(candidate.get("raw_phrase"), str):
                    candidate["raw_phrase"] = _clean_text(candidate["raw_phrase"])
                # 套用與確定性解析器／contracts 相同的數值守門：拒絕 bool 強轉與非 0.5 級距劑量。
                raw_dose = candidate.get("dose_amount")
                sanitized_dose = _sanitize_dose_amount(raw_dose) if raw_dose is not None else None
                if raw_dose is not None and sanitized_dose is None:
                    warnings.append("llm_medication_invalid_dose_cleared")
                candidate["dose_amount"] = sanitized_dose

                raw_times = candidate.get("times_per_day")
                sanitized_times = (
                    _sanitize_times_per_day(raw_times) if raw_times is not None else None
                )
                if raw_times is not None and sanitized_times is None:
                    warnings.append("llm_medication_invalid_times_cleared")
                candidate["times_per_day"] = sanitized_times

                validated_med = MedicationMentionDraft.model_validate(candidate)
                if (
                    validated_med.dose_amount is not None
                    and abs(validated_med.dose_amount - round(validated_med.dose_amount)) > 1e-6
                    and (validated_med.do_not_split or validated_med.do_not_split_or_crush)
                ):
                    warnings.append("medication_split_dose_conflict")
                meds.append(validated_med)
            except ValidationError:
                warnings.append("llm_medication_dropped_invalid")

        # 依 docs/architecture/ai-boundaries.md § 3.2，看診交接摘要一律採用可稽核的確定性規則，
        # 絕不由 LLM 產出覆寫（避免捏造不完整醫囑頻率、錯譯 stop/hold 或略過剝半/磨粉警示）。
        return VoiceCareDraftResponse(
            patient_id=request.patient_id,
            human_review_required=True,
            source_mode=request.source_mode,
            extractor_mode="openai_compat",
            locale=request.locale,
            redacted_transcript=redacted_transcript,
            blood_pressure=bp_draft,
            nutrition=nutrition_draft,
            stool=stool_draft,
            symptoms=tuple(symptoms),
            medication_mentions=tuple(meds),
            visit_handoff=baseline.visit_handoff,
            red_flag_observations=baseline.red_flag_observations,
            prompt_injection_signals=(),
            clinical_guardrail_violations_blocked=blocked_count,
            warnings=tuple(dict.fromkeys(warnings)),
        )

    def extract(self, request: VoiceParseTranscriptRequest) -> VoiceCareDraftResponse:
        redacted = redact_sensitive_text(request.transcript, request.patient_display_name)
        injection_signals = scan_injection_signals(redacted)
        # 偵測到 Prompt Injection 時在送出 LLM 前立即 fail-closed 攔截，絕不把惡意指令送給模型。
        if injection_signals:
            return self._fallback(request, "llm_skipped_prompt_injection")

        headers: dict[str, str] = {"content-type": "application/json"}
        if self._api_key:
            headers["authorization"] = f"Bearer {self._api_key}"

        body: dict[str, Any] = {
            "model": self._model,
            "temperature": 0,
            "response_format": {"type": "json_object"},
            "messages": _build_extraction_messages(
                redacted_transcript=redacted,
                locale=request.locale,
                source_mode=request.source_mode,
            ),
        }

        try:
            with httpx.Client(verify=True, transport=self._transport) as client:
                response = client.post(
                    f"{self._base_url}/chat/completions",
                    json=body,
                    headers=headers,
                    timeout=self._timeout_seconds,
                )
            if response.status_code >= 400:
                return self._fallback(
                    request,
                    f"llm_extractor_fallback_http_{response.status_code}",
                )
            payload = response.json()
        except httpx.TimeoutException:
            return self._fallback(request, "llm_extractor_fallback_timeout")
        except (httpx.HTTPError, httpx.InvalidURL, json.JSONDecodeError, ValueError):
            return self._fallback(request, "llm_extractor_fallback_transport_error")

        if not isinstance(payload, dict):
            return self._fallback(request, "llm_extractor_fallback_invalid_payload")
        choices = payload.get("choices")
        if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
            return self._fallback(request, "llm_extractor_fallback_invalid_payload")
        message = choices[0].get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if not isinstance(content, str) or not content.strip():
            return self._fallback(request, "llm_extractor_fallback_empty_content")

        try:
            raw_obj = json.loads(content)
            structured = _LlmStructuredDraftPayload.model_validate(raw_obj)
        except (json.JSONDecodeError, ValidationError):
            return self._fallback(request, "llm_extractor_fallback_invalid_schema")

        return self._sanitize_draft_fields(structured, request, redacted)
