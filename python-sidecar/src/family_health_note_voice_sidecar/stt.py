"""
檔案用途：定義可插拔語音轉文字介面（SpeechToTextProvider）與記憶體級音檔大小／MIME 邊界守門。
所在層：python-sidecar/src/family_health_note_voice_sidecar 音訊轉接層；零磁碟留存、零原文日誌。
主要關聯：app.py、docs/product/voice-care-python-sidecar.md。
"""

from __future__ import annotations

import os
from typing import Protocol

import httpx
from family_health_note_ai_eval.guardrails import Locale

# 僅接受常見行動端錄音 MIME 類型，並限制單次上傳上限為 10 MB（約數分鐘語音），
# 防止大檔撐爆記憶體或上傳非音訊檔案。
ALLOWED_AUDIO_CONTENT_TYPES: frozenset[str] = frozenset(
    {
        "audio/webm",
        "audio/wav",
        "audio/x-wav",
        "audio/mpeg",
        "audio/mp4",
        "audio/m4a",
        "audio/ogg",
    }
)
MAX_AUDIO_BYTES: int = 10 * 1024 * 1024


class SttUnavailableError(RuntimeError):
    """語音轉錄服務未設定或外部呼叫失敗時拋出固定錯誤碼，絕不夾帶原始音訊或回應片段。"""

    def __init__(self, reason_code: str) -> None:
        super().__init__(reason_code)
        self.reason_code = reason_code


class SpeechToTextProvider(Protocol):
    def transcribe(self, audio_bytes: bytes, content_type: str, locale: Locale) -> str:
        """將記憶體內音檔轉為文字，實作不得將音檔寫入磁碟或長期儲存。"""


class DisabledSttProvider:
    """預設 fail-closed 實作：未明確核准並設定外部 STT 供應商前拒絕音檔外送。"""

    def transcribe(self, audio_bytes: bytes, content_type: str, locale: Locale) -> str:
        del audio_bytes, content_type, locale
        raise SttUnavailableError("stt_provider_not_configured")


class WhisperHttpSttProvider:
    """可選的 Whisper 相容 REST 轉錄器；僅接受 HTTPS 端點且明確啟用 TLS 憑證驗證。"""

    def __init__(
        self,
        endpoint_url: str,
        api_key: str,
        model: str = "whisper-1",
        timeout_seconds: float = 30.0,
    ) -> None:
        if not endpoint_url.startswith("https://"):
            msg = "STT endpoint 必須為 https://"
            raise ValueError(msg)
        self._endpoint_url = endpoint_url
        self._api_key = api_key
        self._model = model
        self._timeout_seconds = timeout_seconds

    @classmethod
    def from_env(cls) -> SpeechToTextProvider:
        endpoint = os.environ.get("VOICE_STT_ENDPOINT_URL", "").strip()
        api_key = os.environ.get("VOICE_STT_API_KEY", "").strip()
        model = os.environ.get("VOICE_STT_MODEL", "whisper-1").strip() or "whisper-1"
        if not endpoint or not api_key or not endpoint.startswith("https://"):
            return DisabledSttProvider()
        return cls(endpoint_url=endpoint, api_key=api_key, model=model)

    def transcribe(self, audio_bytes: bytes, content_type: str, locale: Locale) -> str:
        lang_map: dict[Locale, str] = {"zh": "zh", "id": "id", "en": "en"}
        try:
            response = httpx.post(
                self._endpoint_url,
                headers={"authorization": f"Bearer {self._api_key}"},
                data={"model": self._model, "language": lang_map[locale]},
                files={"file": ("voice-note", audio_bytes, content_type)},
                timeout=self._timeout_seconds,
                verify=True,
            )
            if response.status_code >= 400:
                raise SttUnavailableError(f"stt_http_{response.status_code}")
            payload = response.json()
        except SttUnavailableError:
            raise
        except httpx.TimeoutException as exc:
            raise SttUnavailableError("stt_timeout") from exc
        except (httpx.HTTPError, ValueError) as exc:
            raise SttUnavailableError("stt_transport_error") from exc

        text = payload.get("text") if isinstance(payload, dict) else None
        if not isinstance(text, str) or not text.strip():
            raise SttUnavailableError("stt_empty_transcript")
        return text.strip()
