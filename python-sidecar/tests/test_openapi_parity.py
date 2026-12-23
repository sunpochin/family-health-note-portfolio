"""
檔案用途：驗證已提交的 openapi.json 與 src/lib/ai/voiceSidecarTypes.ts 與 FastAPI schema 同步。
所在層：python-sidecar/tests 跨語言契約防漂移測試層。
主要關聯：family_health_note_voice_sidecar.openapi_export、python-sidecar/openapi.json、
         src/lib/ai/voiceSidecarTypes.ts。
"""

from __future__ import annotations

import json

from fastapi.testclient import TestClient

from family_health_note_voice_sidecar.app import create_app
from family_health_note_voice_sidecar.openapi_export import (
    DEFAULT_OPENAPI_PATH,
    DEFAULT_TS_PATH,
    render_openapi_json,
    render_typescript_types,
)
from family_health_note_voice_sidecar.schemas import (
    SanitizedErrorDetailResponse,
    SanitizedValidationErrorResponse,
)


def test_committed_openapi_and_ts_types_match_live_fastapi_schema() -> None:
    expected_openapi = render_openapi_json()
    openapi_doc = json.loads(expected_openapi)
    expected_ts = render_typescript_types(openapi_doc)

    assert DEFAULT_OPENAPI_PATH.exists(), "缺少 python-sidecar/openapi.json"
    assert DEFAULT_TS_PATH.exists(), "缺少 src/lib/ai/voiceSidecarTypes.ts"
    assert DEFAULT_OPENAPI_PATH.read_text(encoding="utf-8") == expected_openapi
    assert DEFAULT_TS_PATH.read_text(encoding="utf-8") == expected_ts

    # 確保 human_review_required 在 OpenAPI 與 TypeScript 契約中都是強制且唯讀的 true。
    draft_schema = openapi_doc["components"]["schemas"]["VoiceCareDraftResponse"]
    assert "human_review_required" in draft_schema["required"]
    ts_text = DEFAULT_TS_PATH.read_text(encoding="utf-8")
    assert "readonly human_review_required: true" in ts_text
    assert "human_review_required?: true" not in ts_text
    assert "export interface SanitizedValidationErrorResponse" in ts_text
    assert "export interface SanitizedErrorDetailResponse" in ts_text

    # 驗證真實執行期 422 / 415 回應皆符合 OpenAPI 公告的清潔錯誤模型。
    client = TestClient(create_app())
    err_422 = client.post(
        "/v1/voice-care/parse-transcript",
        json={"patient_id": "   ", "transcript": "BP 120/80"},
    )
    assert err_422.status_code == 422
    SanitizedValidationErrorResponse.model_validate(err_422.json())

    err_415 = client.post(
        "/v1/voice-care/parse-audio",
        data={"patient_id": "00000000-0000-4000-8000-000000000001"},
        files={"audio": ("bad.txt", b"hello", "text/plain")},
    )
    assert err_415.status_code == 415
    SanitizedErrorDetailResponse.model_validate(err_415.json())
