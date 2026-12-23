"""
檔案用途：以 FastAPI TestClient 驗證 /health、/parse-transcript、/parse-audio 端點與音檔邊界。
所在層：python-sidecar/tests API 整合測試層。
主要關聯：family_health_note_voice_sidecar.app、family_health_note_voice_sidecar.stt。
"""

from __future__ import annotations

import tempfile
import threading
import time
from typing import Any

import anyio
import httpx
from family_health_note_ai_eval.guardrails import Locale
from fastapi.testclient import TestClient

from family_health_note_voice_sidecar.app import create_app
from family_health_note_voice_sidecar.stt import MAX_AUDIO_BYTES, DisabledSttProvider

SYNTHETIC_PATIENT = "00000000-0000-4000-8000-000000000001"


class _StubSttProvider:
    def __init__(self, transcript: str, delay_sec: float = 0.0) -> None:
        self._transcript = transcript
        self._delay_sec = delay_sec
        self.seen_bytes_len = 0
        self.call_count = 0

    def transcribe(self, audio_bytes: bytes, content_type: str, locale: Locale) -> str:
        del content_type, locale
        self.call_count += 1
        if self._delay_sec > 0:
            time.sleep(self._delay_sec)
        self.seen_bytes_len = len(audio_bytes)
        return self._transcript


def test_health_explicitly_reports_db_write_disabled() -> None:
    client = TestClient(create_app(stt_provider=DisabledSttProvider()))
    resp = client.get("/health")
    assert resp.status_code == 200
    assert resp.json() == {
        "status": "ok",
        "service": "family-health-note-voice-sidecar",
        "db_write_enabled": False,
    }


def test_parse_transcript_endpoint_requires_patient_id_and_forbids_extra_fields() -> None:
    client = TestClient(create_app(stt_provider=DisabledSttProvider()))

    ok_resp = client.post(
        "/v1/voice-care/parse-transcript",
        json={
            "patient_id": SYNTHETIC_PATIENT,
            "locale": "en",
            "source_mode": "care_log",
            "transcript": "BP 132/84 pulse 68, ate half a bowl of porridge, no fever.",
        },
    )
    assert ok_resp.status_code == 200
    body = ok_resp.json()
    assert body["human_review_required"] is True
    assert body["patient_id"] == SYNTHETIC_PATIENT
    assert body["blood_pressure"]["systolic"] == 132
    assert body["blood_pressure"]["diastolic"] == 84

    bad_resp = client.post(
        "/v1/voice-care/parse-transcript",
        json={
            "patient_id": SYNTHETIC_PATIENT,
            "transcript": "BP 120/80",
            "unexpected_field": "should_fail",
        },
    )
    assert bad_resp.status_code == 422


def test_parse_audio_enforces_mime_size_and_disabled_stt_fail_closed() -> None:
    disabled_client = TestClient(create_app(stt_provider=DisabledSttProvider()))

    bad_mime = disabled_client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
        files={"audio": ("bad.txt", b"hello", "text/plain")},
    )
    assert bad_mime.status_code == 415

    empty_audio = disabled_client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
        files={"audio": ("empty.webm", b"", "audio/webm")},
    )
    assert empty_audio.status_code == 400

    oversized = disabled_client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
        files={"audio": ("huge.webm", b"0" * (MAX_AUDIO_BYTES + 1), "audio/webm")},
    )
    assert oversized.status_code == 413

    # 未配置 STT 供應商時預設 fail-closed 回 503，絕不外送音檔。
    no_stt = disabled_client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
        files={"audio": ("clip.webm", b"fake-audio-bytes", "audio/webm")},
    )
    assert no_stt.status_code == 503
    assert no_stt.json()["detail"] == "stt_provider_not_configured"


def test_parse_audio_with_stub_stt_extracts_draft() -> None:
    stub = _StubSttProvider("今早血壓 140/88，喝半碗粥，沒有頭暈。")
    client = TestClient(create_app(stt_provider=stub))

    resp = client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh", "source_mode": "care_log"},
        files={"audio": ("note.webm", b"synthetic-webm-bytes", "audio/webm")},
    )
    assert resp.status_code == 200
    assert stub.seen_bytes_len == len(b"synthetic-webm-bytes")
    body = resp.json()
    assert body["human_review_required"] is True
    assert body["blood_pressure"]["systolic"] == 140
    assert body["nutrition"]["portion_hint"] == "半碗"


def test_parse_audio_uses_pure_memory_stream_and_rejects_unexpected_parts(
    monkeypatch: Any,
) -> None:
    def _forbid_tempfile(*args: Any, **kwargs: Any) -> Any:
        del args, kwargs
        raise AssertionError("parse-audio 不得寫入磁碟暫存檔或 SpooledTemporaryFile")

    # 驗證 2 MiB 音檔上傳全程僅在記憶體串流解析，完全不碰 tempfile。
    monkeypatch.setattr(tempfile, "SpooledTemporaryFile", _forbid_tempfile)
    monkeypatch.setattr(tempfile, "TemporaryFile", _forbid_tempfile)

    stub = _StubSttProvider("今早血壓 128/82。")
    client = TestClient(create_app(stt_provider=stub))
    two_mib = b"\x11" * (2 * 1024 * 1024)
    ok_resp = client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
        files={"audio": ("clip.webm", two_mib, "audio/webm")},
    )
    assert ok_resp.status_code == 200
    assert stub.seen_bytes_len == len(two_mib)

    dup_files = client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
        files=[
            ("audio", ("one.webm", b"abc", "audio/webm")),
            ("audio", ("two.webm", b"def", "audio/webm")),
        ],
    )
    assert dup_files.status_code == 422

    extra_file = client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
        files=[
            ("audio", ("one.webm", b"abc", "audio/webm")),
            ("other", ("two.webm", b"def", "audio/webm")),
        ],
    )
    assert extra_file.status_code == 422

    extra_field = client.post(
        "/v1/voice-care/parse-audio",
        data={
            "patient_id": SYNTHETIC_PATIENT,
            "locale": "zh",
            "unexpected_test_field": "sentinel_val",
        },
        files={"audio": ("one.webm", b"abc", "audio/webm")},
    )
    assert extra_field.status_code == 422
    assert "unexpected_test_field" not in extra_field.text
    assert "sentinel_val" not in extra_field.text

    bad_large_mime = client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
        files={"audio": ("bad.txt", b"x" * (2 * 1024 * 1024), "text/plain")},
    )
    assert bad_large_mime.status_code == 415


def test_validation_errors_never_echo_transcript_secrets_or_unknown_keys() -> None:
    client = TestClient(create_app(stt_provider=DisabledSttProvider()))
    sentinel_marker = "SENTINEL_INPUT_MARKER_XYZ"

    overlong = client.post(
        "/v1/voice-care/parse-transcript",
        json={
            "patient_id": SYNTHETIC_PATIENT,
            "transcript": ("x" * 4005) + sentinel_marker,
        },
    )
    assert overlong.status_code == 422
    assert sentinel_marker not in overlong.text
    # 驗證 detail 字串與 errors 物件白名單鍵（loc、code），並用含標記未知欄位確認不外洩。
    overlong_json = overlong.json()
    assert overlong_json["detail"] == "validation_error"
    assert isinstance(overlong_json["errors"], list) and len(overlong_json["errors"]) >= 1
    for item in overlong_json["errors"]:
        assert set(item.keys()) == {"loc", "code"}

    unknown_field_marker = "SENTINEL_EXTRA_KEY_ABC"
    extra_resp = client.post(
        "/v1/voice-care/parse-transcript",
        json={
            "patient_id": SYNTHETIC_PATIENT,
            "transcript": "BP 120/80",
            unknown_field_marker: "value_should_not_leak",
        },
    )
    assert extra_resp.status_code == 422
    assert unknown_field_marker not in extra_resp.text
    extra_json = extra_resp.json()
    assert extra_json["detail"] == "validation_error"
    for item in extra_json["errors"]:
        assert set(item.keys()) == {"loc", "code"}
        assert "unknown_field" in item["loc"]

    malformed = client.post(
        "/v1/voice-care/parse-transcript",
        content=f'{{"transcript": "{sentinel_marker}", ',
        headers={"content-type": "application/json"},
    )
    assert malformed.status_code == 422
    assert sentinel_marker not in malformed.text


def test_stt_overlength_or_blank_transcript_returns_sanitized_422() -> None:
    sentinel_marker = "SENTINEL_STT_OUTPUT_MARKER"
    overlong_stub = _StubSttProvider(("a" * 4005) + sentinel_marker)
    client = TestClient(create_app(stt_provider=overlong_stub))

    resp = client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
        files={"audio": ("note.webm", b"fake-audio", "audio/webm")},
    )
    assert resp.status_code == 422
    assert resp.json()["detail"] == "stt_transcript_too_long"
    assert sentinel_marker not in resp.text

    blank_stub = _StubSttProvider("   \n\t  ")
    blank_client = TestClient(create_app(stt_provider=blank_stub))
    blank_resp = blank_client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
        files={"audio": ("note.webm", b"fake-audio", "audio/webm")},
    )
    assert blank_resp.status_code == 503
    assert blank_resp.json()["detail"] == "stt_empty_transcript"


def test_whitespace_patient_id_rejected_before_calling_stt() -> None:
    stub = _StubSttProvider("血壓 120/80")
    client = TestClient(create_app(stt_provider=stub))

    json_resp = client.post(
        "/v1/voice-care/parse-transcript",
        json={"patient_id": "   \t ", "transcript": "血壓 120/80"},
    )
    assert json_resp.status_code == 422

    audio_resp = client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": "   \t ", "locale": "zh"},
        files={"audio": ("note.webm", b"fake-audio", "audio/webm")},
    )
    assert audio_resp.status_code == 422
    # 必須在轉錄前擋下空白 patient_id，絕不可白送音檔給 STT。
    assert stub.call_count == 0


def test_slow_sync_stt_runs_off_event_loop_without_blocking_health() -> None:
    stt_started = threading.Event()
    release_stt = threading.Event()

    class _BlockingEventSttProvider:
        def transcribe(self, audio_bytes: bytes, content_type: str, locale: Locale) -> str:
            del audio_bytes, content_type, locale
            stt_started.set()
            # 阻塞於 worker 執行緒等待放行，若誤跑在事件迴圈上，/health 將無法在放行前完成。
            assert release_stt.wait(timeout=2.0)
            return "血壓 126/80"

    app = create_app(stt_provider=_BlockingEventSttProvider())

    async def _exercise() -> tuple[int, int]:
        audio_status = 0
        health_status_while_stt_blocked = 0
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as async_client:

            async def _call_audio() -> None:
                nonlocal audio_status
                resp = await async_client.post(
                    "/v1/voice-care/parse-audio",
                    data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
                    files={"audio": ("slow.webm", b"fake-audio", "audio/webm")},
                )
                audio_status = resp.status_code

            async def _call_health_before_release() -> None:
                nonlocal health_status_while_stt_blocked
                while not stt_started.is_set():
                    await anyio.sleep(0.005)
                h_resp = await async_client.get("/health")
                health_status_while_stt_blocked = h_resp.status_code
                release_stt.set()

            async with anyio.create_task_group() as tg:
                tg.start_soon(_call_audio)
                tg.start_soon(_call_health_before_release)
        return audio_status, health_status_while_stt_blocked

    audio_code, health_code = anyio.run(_exercise)
    assert health_code == 200
    assert audio_code == 200


def test_truncated_multipart_and_oversized_boundary_rejected_without_calling_stt() -> None:
    stub = _StubSttProvider("血壓 120/80")
    app = create_app(stt_provider=stub)

    async def _run_cases() -> tuple[int, int]:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
            boundary = "btest123"
            truncated_body = (
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="patient_id"\r\n\r\n'
                f"{SYNTHETIC_PATIENT}\r\n"
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="audio"; filename="cut.webm"\r\n'
                "Content-Type: audio/webm\r\n\r\n"
                "partial-audio-without-closing-boundary"
            ).encode()
            trunc_resp = await ac.post(
                "/v1/voice-care/parse-audio",
                content=truncated_body,
                headers={"content-type": f"multipart/form-data; boundary={boundary}"},
            )

            long_boundary = "x" * 257
            long_resp = await ac.post(
                "/v1/voice-care/parse-audio",
                content=b"irrelevant",
                headers={"content-type": f"multipart/form-data; boundary={long_boundary}"},
            )
            return trunc_resp.status_code, long_resp.status_code

    trunc_code, long_code = anyio.run(_run_cases)
    assert trunc_code == 422
    assert long_code == 422
    assert stub.call_count == 0


def test_parse_audio_rejects_excess_concurrent_uploads_without_buffering() -> None:
    in_stt_count = 0
    all_eight_entered = threading.Event()
    release_all = threading.Event()
    lock = threading.Lock()

    class _GateSttProvider:
        def transcribe(self, audio_bytes: bytes, content_type: str, locale: Locale) -> str:
            del audio_bytes, content_type, locale
            nonlocal in_stt_count
            with lock:
                in_stt_count += 1
                if in_stt_count == 8:
                    all_eight_entered.set()
            assert release_all.wait(timeout=3.0)
            return "血壓 120/80"

    app = create_app(stt_provider=_GateSttProvider())

    async def _run_flood() -> tuple[list[int], int]:
        statuses: list[int] = []
        overflow_code = 0
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:

            async def _worker() -> None:
                resp = await ac.post(
                    "/v1/voice-care/parse-audio",
                    data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
                    files={"audio": ("clip.webm", b"abc", "audio/webm")},
                )
                statuses.append(resp.status_code)

            async def _overflow_probe() -> None:
                nonlocal overflow_code
                while not all_eight_entered.is_set():
                    await anyio.sleep(0.005)
                extra = await ac.post(
                    "/v1/voice-care/parse-audio",
                    data={"patient_id": SYNTHETIC_PATIENT, "locale": "zh"},
                    files={"audio": ("overflow.webm", b"abc", "audio/webm")},
                )
                overflow_code = extra.status_code
                release_all.set()

            async with anyio.create_task_group() as tg:
                for _ in range(8):
                    tg.start_soon(_worker)
                tg.start_soon(_overflow_probe)
        return statuses, overflow_code

    worker_codes, ninth_code = anyio.run(_run_flood)
    assert ninth_code == 429
    assert worker_codes == [200] * 8
