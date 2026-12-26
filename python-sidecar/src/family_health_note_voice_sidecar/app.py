"""
檔案用途：家健錄跨語語音照護 FastAPI 應用程式入口（無狀態、零資料庫寫入權限、零音檔留存）。
所在層：python-sidecar/src/family_health_note_voice_sidecar HTTP API 層。
主要關聯：schemas.py、extractor.py、stt.py、openapi_export.py。
"""

from __future__ import annotations

from typing import Any

import anyio
from family_health_note_ai_eval.guardrails import Locale
from fastapi import FastAPI, HTTPException, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from python_multipart.exceptions import FormParserError, MultipartParseError
from python_multipart.multipart import (
    MultipartParser,
    parse_options_header,
)

from family_health_note_voice_sidecar.llm_extractor import (
    OpenAICompatibleTranscriptExtractor,
    TranscriptExtractor,
)
from family_health_note_voice_sidecar.schemas import (
    MAX_TRANSCRIPT_CHARS,
    HealthResponse,
    SanitizedErrorDetailResponse,
    SanitizedValidationErrorResponse,
    SourceMode,
    VoiceCareDraftResponse,
    VoiceParseTranscriptRequest,
    normalize_patient_id,
)
from family_health_note_voice_sidecar.stt import (
    ALLOWED_AUDIO_CONTENT_TYPES,
    MAX_AUDIO_BYTES,
    SpeechToTextProvider,
    SttUnavailableError,
    WhisperHttpSttProvider,
)

# 允許表單欄位與 multipart 標頭的額外預算（不含音檔本身上限 MAX_AUDIO_BYTES）。
_MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024
_MAX_MULTIPART_REQUEST_BYTES = MAX_AUDIO_BYTES + _MAX_MULTIPART_OVERHEAD_BYTES
_MAX_FORM_FIELDS_BYTES = 16 * 1024
_ALLOWED_FORM_FIELDS: frozenset[str] = frozenset(
    {"patient_id", "locale", "source_mode", "patient_display_name"}
)
_SAFE_VALIDATION_LOC_TOKENS: frozenset[str] = frozenset(
    {
        "body",
        "query",
        "path",
        "header",
        "patient_id",
        "locale",
        "source_mode",
        "transcript",
        "patient_display_name",
        "audio",
    }
)
_ALLOWED_VALIDATION_CODES: frozenset[str] = frozenset(
    {
        "missing",
        "extra_forbidden",
        "string_type",
        "string_too_short",
        "string_too_long",
        "literal_error",
        "value_error",
        "json_invalid",
        "invalid_multipart_request",
        "unexpected_file_part",
        "duplicate_audio_part",
        "unexpected_form_field",
        "duplicate_form_field",
        "form_fields_too_large",
        "invalid_form_encoding",
        "missing_audio_part",
    }
)


class _AudioFormFields(BaseModel):
    """嚴格驗證 /parse-audio 文字欄位，在呼叫外部 STT 前先確認有效 patient_id。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    patient_id: str = Field(min_length=1, max_length=128)
    locale: Locale = "zh"
    source_mode: SourceMode = "care_log"
    patient_display_name: str | None = Field(default=None, max_length=80)

    @field_validator("patient_id", mode="after")
    @classmethod
    def _validate_patient_id(cls, value: str) -> str:
        return normalize_patient_id(value)


def _sanitize_validation_errors(errors: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    移除 Pydantic 422 錯誤中的 input、ctx、msg 與未知額外欄位名，
    避免未去識別化的逐字稿或病人資訊經由預設 422 回應外洩。
    """
    sanitized: list[dict[str, Any]] = []
    for err in errors:
        raw_loc = err.get("loc", ())
        safe_loc: list[str] = []
        for segment in raw_loc:
            if isinstance(segment, int):
                safe_loc.append(str(segment))
            elif isinstance(segment, str) and segment in _SAFE_VALIDATION_LOC_TOKENS:
                safe_loc.append(segment)
            else:
                safe_loc.append("unknown_field")
        raw_code = str(err.get("type", "value_error"))
        safe_code = raw_code if raw_code in _ALLOWED_VALIDATION_CODES else "validation_error"
        sanitized.append({"loc": safe_loc, "code": safe_code})
    return sanitized


async def _parse_audio_multipart_in_memory(
    request: Request,
) -> tuple[_AudioFormFields, bytearray, str]:
    """
    以純記憶體串流方式解析 multipart/form-data，絕不呼叫 Starlette SpooledTemporaryFile，
    確保音檔超過 1 MiB 也不會落盤，且在截斷、超限、多餘檔案分片或不合法 MIME 時立即拒絕。
    """
    raw_content_type = request.headers.get("content-type", "")
    media_type, params = parse_options_header(raw_content_type)
    boundary = params.get(b"boundary")
    # 預先檢查 boundary 長度，避免 python-multipart 因過長 boundary 拋出 500。
    if media_type != b"multipart/form-data" or not boundary or len(boundary) > 256:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="invalid_multipart_request",
        )

    raw_content_length = request.headers.get("content-length")
    if raw_content_length is not None:
        try:
            content_length = int(raw_content_length)
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="invalid_content_length",
            ) from exc
        if content_length < 0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="invalid_content_length",
            )
        if content_length > _MAX_MULTIPART_REQUEST_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail="audio_payload_too_large",
            )

    audio_buf = bytearray()
    field_buf = bytearray()
    header_name_buf = bytearray()
    header_val_buf = bytearray()

    fields: dict[str, str] = {}
    part_headers: dict[str, bytes] = {}
    current_kind: str | None = None
    current_field_name: str | None = None
    seen_audio = False
    audio_part_closed = False
    parser_ended = False
    audio_content_type = ""
    total_field_bytes = 0
    total_stream_bytes = 0

    def _on_part_begin() -> None:
        nonlocal current_kind, current_field_name
        part_headers.clear()
        header_name_buf.clear()
        header_val_buf.clear()
        field_buf.clear()
        current_kind = None
        current_field_name = None

    def _on_header_field(data: bytes, start: int, end: int) -> None:
        chunk_view = memoryview(data)[start:end]
        if len(header_name_buf) + len(chunk_view) > _MAX_FORM_FIELDS_BYTES:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="invalid_multipart_request",
            )
        header_name_buf.extend(chunk_view)

    def _on_header_value(data: bytes, start: int, end: int) -> None:
        chunk_view = memoryview(data)[start:end]
        if len(header_val_buf) + len(chunk_view) > _MAX_FORM_FIELDS_BYTES:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="invalid_multipart_request",
            )
        header_val_buf.extend(chunk_view)

    def _on_header_end() -> None:
        name = bytes(header_name_buf).decode("latin-1").strip().lower()
        part_headers[name] = bytes(header_val_buf).strip()
        header_name_buf.clear()
        header_val_buf.clear()

    def _on_headers_finished() -> None:
        nonlocal current_kind, current_field_name, seen_audio, audio_content_type
        disp_raw = part_headers.get("content-disposition")
        if not disp_raw:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="invalid_multipart_request",
            )
        disp_type, disp_params = parse_options_header(disp_raw)
        if disp_type != b"form-data" or b"name" not in disp_params:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="invalid_multipart_request",
            )
        try:
            field_name = disp_params[b"name"].decode("utf-8")
        except UnicodeDecodeError as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="invalid_form_encoding",
            ) from exc

        has_filename = b"filename" in disp_params
        if has_filename or field_name == "audio":
            if field_name != "audio":
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="unexpected_file_part",
                )
            if seen_audio:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="duplicate_audio_part",
                )
            part_ct_raw = part_headers.get("content-type", b"").decode("latin-1")
            part_ct = part_ct_raw.split(";")[0].strip().lower()
            if part_ct not in ALLOWED_AUDIO_CONTENT_TYPES:
                raise HTTPException(
                    status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
                    detail="unsupported_audio_media_type",
                )
            seen_audio = True
            audio_content_type = part_ct
            current_kind = "audio"
            current_field_name = "audio"
            return

        if field_name not in _ALLOWED_FORM_FIELDS:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="unexpected_form_field",
            )
        if field_name in fields:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="duplicate_form_field",
            )
        current_kind = "field"
        current_field_name = field_name

    def _on_part_data(data: bytes, start: int, end: int) -> None:
        nonlocal total_field_bytes
        chunk_view = memoryview(data)[start:end]
        if current_kind == "audio":
            if len(audio_buf) + len(chunk_view) > MAX_AUDIO_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                    detail="audio_payload_too_large",
                )
            audio_buf.extend(chunk_view)
        elif current_kind == "field":
            total_field_bytes += len(chunk_view)
            if total_field_bytes > _MAX_FORM_FIELDS_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="form_fields_too_large",
                )
            field_buf.extend(chunk_view)

    def _on_part_end() -> None:
        nonlocal audio_part_closed
        if current_kind == "audio":
            audio_part_closed = True
        elif current_kind == "field" and current_field_name is not None:
            try:
                fields[current_field_name] = bytes(field_buf).decode("utf-8")
            except UnicodeDecodeError as exc:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="invalid_form_encoding",
                ) from exc
            field_buf.clear()

    def _on_end() -> None:
        nonlocal parser_ended
        parser_ended = True

    try:
        parser = MultipartParser(
            boundary=boundary,
            callbacks={
                "on_part_begin": _on_part_begin,
                "on_header_field": _on_header_field,
                "on_header_value": _on_header_value,
                "on_header_end": _on_header_end,
                "on_headers_finished": _on_headers_finished,
                "on_part_data": _on_part_data,
                "on_part_end": _on_part_end,
                "on_end": _on_end,
            },
            max_size=_MAX_MULTIPART_REQUEST_BYTES,
        )
    except (MultipartParseError, FormParserError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail="invalid_multipart_request",
        ) from exc

    try:
        async for chunk in request.stream():
            if not chunk:
                continue
            total_stream_bytes += len(chunk)
            if total_stream_bytes > _MAX_MULTIPART_REQUEST_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                    detail="audio_payload_too_large",
                )
            try:
                parser.write(chunk)
            except (MultipartParseError, FormParserError) as exc:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="invalid_multipart_request",
                ) from exc

        try:
            parser.finalize()
        except (MultipartParseError, FormParserError) as exc:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="invalid_multipart_request",
            ) from exc

        # 必須確認收到完整結尾邊界（on_end）且 audio part 已正常收尾，絕不送出截斷音檔。
        if not seen_audio:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="missing_audio_part",
            )
        if not parser_ended or not audio_part_closed:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                detail="invalid_multipart_request",
            )

        try:
            form_fields = _AudioFormFields.model_validate(fields)
        except ValidationError as exc:
            raise RequestValidationError(errors=exc.errors()) from exc

        return form_fields, audio_buf, audio_content_type
    except BaseException:
        # 任何錯誤或請求取消都要立即清空記憶體內的音檔與表單暫存。
        audio_buf.clear()
        field_buf.clear()
        raise


_PARSE_AUDIO_OPENAPI_EXTRA: dict[str, Any] = {
    "requestBody": {
        "required": True,
        "content": {
            "multipart/form-data": {
                "schema": {
                    "type": "object",
                    "required": ["patient_id", "audio"],
                    "properties": {
                        "patient_id": {"type": "string", "minLength": 1, "maxLength": 128},
                        "audio": {"type": "string", "format": "binary"},
                        "locale": {
                            "type": "string",
                            "enum": ["zh", "id", "en"],
                            "default": "zh",
                        },
                        "source_mode": {
                            "type": "string",
                            "enum": ["care_log", "clinical_visit"],
                            "default": "care_log",
                        },
                        "patient_display_name": {
                            "type": ["string", "null"],
                            "maxLength": 80,
                        },
                    },
                }
            }
        },
    }
}


def create_app(
    stt_provider: SpeechToTextProvider | None = None,
    extractor: TranscriptExtractor | None = None,
) -> FastAPI:
    """建立可注入 STT 與抽取器實作的 FastAPI 實例，方便單元測試隔離外部網路。"""
    resolved_stt = stt_provider if stt_provider is not None else WhisperHttpSttProvider.from_env()
    resolved_extractor = (
        extractor if extractor is not None else OpenAICompatibleTranscriptExtractor.from_env()
    )
    # 在進流解析前與 STT 執行緒池同時設 8 席上限，避免多餘音檔在排隊等待時吃光記憶體。
    stt_limiter = anyio.CapacityLimiter(8)
    audio_admission_limiter = anyio.CapacityLimiter(8)

    service = FastAPI(
        title="Family Health Note Voice Care Sidecar",
        version="0.1.0",
        description=(
            "Stateless Python AI sidecar for Family Health Note. "
            "Produces human-review-required care drafts only; holds no database write credentials."
        ),
    )

    @service.exception_handler(RequestValidationError)
    async def validation_exception_handler(
        request: Request,
        exc: RequestValidationError,
    ) -> JSONResponse:
        del request
        safe_errors = _sanitize_validation_errors(list(exc.errors()))
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            content={"detail": "validation_error", "errors": safe_errors},
        )

    @service.get("/health", response_model=HealthResponse, tags=["system"])
    def health() -> HealthResponse:
        return HealthResponse()

    @service.post(
        "/v1/voice-care/parse-transcript",
        response_model=VoiceCareDraftResponse,
        tags=["voice-care"],
        responses={
            422: {"model": SanitizedValidationErrorResponse},
        },
    )
    def parse_transcript(payload: VoiceParseTranscriptRequest) -> VoiceCareDraftResponse:
        return resolved_extractor.extract(payload)

    @service.post(
        "/v1/voice-care/parse-audio",
        response_model=VoiceCareDraftResponse,
        tags=["voice-care"],
        openapi_extra=_PARSE_AUDIO_OPENAPI_EXTRA,
        responses={
            400: {"model": SanitizedErrorDetailResponse},
            413: {"model": SanitizedErrorDetailResponse},
            415: {"model": SanitizedErrorDetailResponse},
            422: {"model": SanitizedValidationErrorResponse | SanitizedErrorDetailResponse},
            429: {"model": SanitizedErrorDetailResponse},
            503: {"model": SanitizedErrorDetailResponse},
        },
    )
    async def parse_audio(request: Request) -> VoiceCareDraftResponse:
        # 讀取串流前即檢查並行額度，超過 8 筆併發音檔立即拒收而不緩衝 body。
        try:
            audio_admission_limiter.acquire_nowait()
        except anyio.WouldBlock as exc:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="too_many_concurrent_audio_requests",
                headers={"Retry-After": "1"},
            ) from exc

        try:
            form_fields, audio_buf, content_type = await _parse_audio_multipart_in_memory(request)
            raw_bytes = b""
            try:
                if not audio_buf:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="empty_audio_payload",
                    )
                raw_bytes = bytes(audio_buf)
            finally:
                audio_buf.clear()

            try:
                transcript = await anyio.to_thread.run_sync(
                    resolved_stt.transcribe,
                    raw_bytes,
                    content_type,
                    form_fields.locale,
                    limiter=stt_limiter,
                )
            except SttUnavailableError as exc:
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail=exc.reason_code,
                ) from exc
            finally:
                raw_bytes = b""

            cleaned_transcript = transcript.strip()
            if not cleaned_transcript:
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail="stt_empty_transcript",
                )
            if len(cleaned_transcript) > MAX_TRANSCRIPT_CHARS:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="stt_transcript_too_long",
                )

            try:
                req = VoiceParseTranscriptRequest(
                    patient_id=form_fields.patient_id,
                    locale=form_fields.locale,
                    source_mode=form_fields.source_mode,
                    transcript=cleaned_transcript,
                    patient_display_name=form_fields.patient_display_name,
                )
            except ValidationError as exc:
                # 防呆兜底：絕不讓帶有逐字稿內容的 Pydantic ValidationError 拋出成 HTTP 500。
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                    detail="invalid_stt_transcript_contract",
                ) from exc

            # 避免 openai_compat 同步 HTTP 呼叫阻塞 FastAPI event loop；
            # 透過執行緒池與併發上限隔離執行。
            return await anyio.to_thread.run_sync(
                resolved_extractor.extract,
                req,
                limiter=stt_limiter,
            )
        finally:
            audio_admission_limiter.release()

    return service


app = create_app()
