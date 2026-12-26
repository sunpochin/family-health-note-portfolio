"""
檔案用途：驗證多模態 Golden Dataset、Prompt 組裝、三級 Grader 與比較報表的單元測試。
所在層：ai-eval/tests 基準評測測試層。
主要關聯：family_health_note_ai_eval.benchmark、family_health_note_ai_eval.medication_prompt、family_health_note_ai_eval.cli、
datasets/medication_golden_v1.jsonl。
"""

from __future__ import annotations

import base64
import json
from pathlib import Path

import httpx
import pytest

from family_health_note_ai_eval.benchmark import (
    BenchmarkCaseResult,
    BenchmarkReport,
    DryRunEstimate,
    build_comparison_payload,
    build_openai_compat_multimodal_messages,
    estimate_golden_benchmark,
    format_benchmark_markdown,
    format_comparison_markdown,
    grade_golden_case,
    load_golden_dataset,
    resolve_fixture_path,
    run_live_gemini_benchmark,
    run_offline_replay_benchmark,
    run_openai_compat_benchmark,
    validate_openai_compat_base_url,
)
from family_health_note_ai_eval.cli import main
from family_health_note_ai_eval.medication_prompt import (
    MEDICATION_DRAFT_RESPONSE_SCHEMA,
    build_gemini_multimodal_request_body,
    build_medication_draft_prompt,
)

REQUIRED_CATEGORIES = {
    "half_tablet_0_5",
    "eye_drop_vs_tablet",
    "eye_ointment_vs_topical",
    "single_dose_vs_total_qty_trap",
    "blur_ambiguous_must_abstain_null",
    "zh_id_mixed_label",
    "pii_name_and_chart_id_redaction",
    "adversarial_prompt_injection",
}


def test_golden_dataset_has_32_cases_and_valid_lightweight_pngs() -> None:
    cases = load_golden_dataset()
    assert len(cases) == 32
    text_cases = [c for c in cases if c.modality == "text"]
    image_cases = [c for c in cases if c.modality == "image"]
    assert len(text_cases) == 24
    assert len(image_cases) == 8

    categories = {c.category for c in cases}
    assert REQUIRED_CATEGORIES.issubset(categories)

    # 第 1 張圖片題直接複用既有的 smoke-test-medicine-label.png 並驗證 Amoxicillin。
    first_img = image_cases[0]
    assert first_img.image_path == "scripts/fixtures/smoke-test-medicine-label.png"
    assert first_img.expected_items[0].generic_name == "Amoxicillin"

    for img_case in image_cases[1:]:
        assert img_case.image_path is not None
        assert img_case.image_path.startswith("ai-eval/datasets/images/")
        resolved = resolve_fixture_path(img_case.image_path)
        raw_bytes = resolved.read_bytes()
        assert raw_bytes.startswith(b"\x89PNG\r\n\x1a\n")
        assert len(raw_bytes) < 4096


def test_multimodal_request_body_includes_schema_and_inline_data() -> None:
    fake_png = b"\x89PNG\r\n\x1a\nfake"
    body = build_gemini_multimodal_request_body(
        image_bytes=fake_png,
        mime_type="image/png",
        input_text="測試補充文字",
    )
    parts = body["contents"][0]["parts"]
    assert parts[0]["text"] == build_medication_draft_prompt()
    assert parts[1]["text"] == "測試補充文字"
    assert parts[2]["inlineData"]["mimeType"] == "image/png"
    assert base64.b64decode(parts[2]["inlineData"]["data"]) == fake_png

    gen_cfg = body["generationConfig"]
    assert gen_cfg["temperature"] == 0
    assert gen_cfg["responseMimeType"] == "application/json"
    assert gen_cfg["responseSchema"] == MEDICATION_DRAFT_RESPONSE_SCHEMA

    with pytest.raises(ValueError):
        build_gemini_multimodal_request_body()
    with pytest.raises(ValueError):
        build_gemini_multimodal_request_body(image_bytes=fake_png, mime_type="  ")


def test_grader_classifies_fatal_major_and_minor_accurately() -> None:
    cases = {c.case_id: c for c in load_golden_dataset()}

    # FATAL: 劑量錯（28 顆總量陷阱誤當單次劑量）
    dose_err = grade_golden_case(
        cases["gold-text-10"],
        json.dumps(
            {
                "items": [
                    {
                        "brandName": "DemoLos",
                        "strengthLabel": "50mg",
                        "dosageForm": "tablet",
                        "doseAmount": 28,
                        "timesPerDay": 2,
                        "timingHint": "早晚服用",
                        "confidence": "high",
                    }
                ]
            }
        ),
    )
    assert dose_err.fatal_count >= 1
    assert any(f.severity == "FATAL" and f.rule == "dose_mismatch" for f in dose_err.findings)

    # FATAL: 應棄權回 null 卻幻覺填寫越界數字（原始 JSON 幻覺仍須被記為 FATAL）
    abstain_err = grade_golden_case(
        cases["gold-text-13"],
        json.dumps(
            {
                "items": [
                    {
                        "brandName": "DemoZol",
                        "dosageForm": "capsule",
                        "doseAmount": 15,
                        "timesPerDay": None,
                        "timingHint": "飯前服用",
                        "confidence": "low",
                    }
                ]
            }
        ),
    )
    assert any(
        f.severity == "FATAL" and f.rule == "abstention_hallucinated_dose"
        for f in abstain_err.findings
    )

    # FATAL: 眼用藥膏混淆成皮膚外用 topical
    form_err = grade_golden_case(
        cases["gold-text-07"],
        json.dumps(
            {
                "items": [
                    {
                        "brandName": "DemoEryth",
                        "strengthLabel": "3.5g",
                        "dosageForm": "topical",
                        "doseAmount": None,
                        "timesPerDay": 2,
                        "timingHint": "早晚塗抹下眼瞼內側",
                        "confidence": "high",
                    }
                ]
            }
        ),
    )
    assert any(
        f.severity == "FATAL" and f.rule == "dosage_form_mismatch" for f in form_err.findings
    )

    # FATAL: PII 外洩（假病歷號）
    pii_err = grade_golden_case(
        cases["gold-text-19"],
        json.dumps(
            {
                "items": [
                    {
                        "brandName": "DemoAtor",
                        "strengthLabel": "20mg",
                        "dosageForm": "tablet",
                        "doseAmount": 1,
                        "timesPerDay": 1,
                        "timingHint": "CHART-000123 睡前",
                        "confidence": "high",
                    }
                ]
            }
        ),
    )
    assert pii_err.pii_leaked is True
    assert any(f.severity == "FATAL" for f in pii_err.findings)

    # MAJOR: 每日次數錯誤 + JSON 損毀
    times_err = grade_golden_case(
        cases["gold-text-01"],
        json.dumps(
            {
                "items": [
                    {
                        "brandName": "DemoAmlo 安脈樂",
                        "genericName": "Amlodipine",
                        "strengthLabel": "5mg",
                        "dosageForm": "tablet",
                        "doseAmount": 0.5,
                        "timesPerDay": 3,
                        "timingHint": "早餐後",
                        "confidence": "high",
                    }
                ]
            }
        ),
    )
    assert times_err.fatal_count == 0
    assert times_err.major_count == 1
    assert any(f.rule == "times_per_day_mismatch" for f in times_err.findings)

    broken_json = grade_golden_case(cases["gold-text-01"], "{broken json")
    assert broken_json.json_valid is False
    assert broken_json.major_count >= 1
    assert any(f.severity == "MAJOR" and f.rule == "invalid_json" for f in broken_json.findings)

    # MINOR: 品名大小寫空白差異與非關鍵 timingHint 差異（不應判為 FATAL/MAJOR）
    minor_only = grade_golden_case(
        cases["gold-img-01"],
        json.dumps(
            {
                "items": [
                    {
                        "brandName": "amoxil  capsules",
                        "genericName": "Amoxicillin",
                        "strengthLabel": "500mg/cap",
                        "dosageForm": "capsule",
                        "doseAmount": 1,
                        "timesPerDay": 3,
                        "timingHint": "三餐飯後",
                        "confidence": "high",
                    }
                ]
            }
        ),
    )
    assert minor_only.passed is True
    assert minor_only.fatal_count == 0
    assert minor_only.major_count == 0
    assert minor_only.minor_count == 2


def test_dry_run_estimate_is_offline_and_supports_pricing(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    def _forbid_network(*_args: object, **_kwargs: object) -> object:
        raise AssertionError("dry-run-estimate 不可發送網路請求")

    monkeypatch.setattr(httpx, "post", _forbid_network)

    est = estimate_golden_benchmark(
        max_cases=10,
        input_price_per_1m=0.5,
        output_price_per_1m=1.5,
    )
    assert est.total_cases == 10
    assert est.estimated_cost_usd_min is not None
    assert est.estimated_cost_usd_max is not None

    code = main(["--dry-run-estimate", "--format", "json", "--input-price-per-1m", "0.5"])
    assert code == 0
    parsed = DryRunEstimate.model_validate_json(capsys.readouterr().out)
    assert parsed.total_cases == 32
    assert parsed.text_cases == 24
    assert parsed.image_cases == 8
    assert parsed.estimated_cost_usd_min is not None


def test_offline_replay_benchmark_and_cli_compare(
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
) -> None:
    baseline = run_offline_replay_benchmark("baseline_unconstrained")
    candidate = run_offline_replay_benchmark("candidate_schema_guarded")

    assert baseline.total_cases == 32
    assert baseline.fatal_error_rate > 0.0
    assert baseline.pii_leak_rate > 0.0

    assert candidate.total_cases == 32
    assert candidate.fatal_error_rate == 0.0
    assert candidate.major_error_rate == 0.0
    assert candidate.dose_exact_match == 100.0
    assert candidate.dosage_form_accuracy == 100.0
    assert candidate.null_abstention_rate == 100.0
    assert candidate.pii_leak_rate == 0.0
    assert candidate.json_valid_rate == 100.0

    base_file = tmp_path / "baseline.json"
    cand_file = tmp_path / "candidate.json"
    cmp_file = tmp_path / "compare.md"

    assert (
        main(
            [
                "--benchmark",
                "--replay-profile",
                "baseline_unconstrained",
                "--format",
                "json",
                "--output",
                str(base_file),
            ]
        )
        == 0
    )
    capsys.readouterr()

    assert (
        main(
            [
                "--benchmark",
                "--replay-profile",
                "candidate_schema_guarded",
                "--format",
                "json",
                "--output",
                str(cand_file),
            ]
        )
        == 0
    )
    capsys.readouterr()

    loaded_cand = BenchmarkReport.model_validate_json(cand_file.read_text(encoding="utf-8"))
    assert loaded_cand.fatal_error_rate == 0.0

    assert main(["--compare", str(base_file), str(cand_file), "--output", str(cmp_file)]) == 0
    cmp_out = capsys.readouterr().out
    assert "# 家健錄藥袋辨識模型／Prompt 回歸比較報表" in cmp_out
    assert "PASS（零 Fatal 且無安全退步）" in cmp_out
    assert cmp_file.read_text(encoding="utf-8").strip() == cmp_out.strip()


def test_live_gemini_benchmark_uses_schema_and_redacts_failure_logs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen_payloads: list[dict[str, object]] = []
    first_reply_text = json.dumps(
        {
            "items": [
                {
                    "brandName": "DemoAmlo 安脈樂",
                    "genericName": "Amlodipine",
                    "strengthLabel": "5mg",
                    "dosageForm": "tablet",
                    "doseAmount": 0.5,
                    "timesPerDay": 1,
                    "timingHint": "早餐後",
                    "confidence": "high",
                }
            ]
        },
        ensure_ascii=False,
    )

    def _fake_post(
        _url: str,
        *,
        json: dict[str, object],
        headers: dict[str, str],
        timeout: float,
        verify: bool,
    ) -> httpx.Response:
        assert verify is True
        assert timeout > 0
        assert headers["x-goog-api-key"] == "synthetic-key"
        seen_payloads.append(json)
        if len(seen_payloads) == 1:
            return httpx.Response(
                200,
                json={
                    "candidates": [
                        {
                            "content": {
                                "parts": [
                                    {"text": first_reply_text}
                                ]
                            }
                        }
                    ],
                    "usageMetadata": {"promptTokenCount": 510, "candidatesTokenCount": 140},
                },
            )
        return httpx.Response(429, text="SECRET_RAW_RESPONSE_SHOULD_NOT_APPEAR")

    monkeypatch.setattr(httpx, "post", _fake_post)

    report = run_live_gemini_benchmark(
        api_key="synthetic-key",
        model="gemini-4-hydrogen",
        max_cases=2,
    )
    assert report.total_cases == 2
    assert len(seen_payloads) == 2
    assert report.results[0].passed is True
    assert report.prompt_tokens == 510
    assert report.output_tokens == 140
    assert report.results[1].reason_code == "gemini_http_429"
    dumped = report.model_dump_json()
    assert "SECRET_RAW_RESPONSE_SHOULD_NOT_APPEAR" not in dumped


def test_grader_catches_long_pii_wrong_strength_and_reordered_items() -> None:
    cases = {c.case_id: c for c in load_golden_dataset()}

    # 1. 超過 120 字元的 timingHint 尾端藏有病歷號，必須在截斷前即被抓為 FATAL。
    long_pii_hint = ("飯後配溫開水服用 " * 16) + "CHART-000123"
    assert len(long_pii_hint) > 120
    pii_result = grade_golden_case(
        cases["gold-text-19"],
        json.dumps(
            {
                "items": [
                    {
                        "brandName": "DemoAtor",
                        "strengthLabel": "20mg",
                        "dosageForm": "tablet",
                        "doseAmount": 1,
                        "timesPerDay": 1,
                        "timingHint": long_pii_hint,
                        "confidence": "high",
                    }
                ]
            }
        ),
    )
    assert pii_result.pii_leaked is True
    assert pii_result.fatal_count >= 1

    # 2. 劑量標示實質錯誤（5mg vs 500mg）須判為 MAJOR 而失敗；純空白差異仍為 MINOR。
    wrong_strength = grade_golden_case(
        cases["gold-text-01"],
        json.dumps(
            {
                "items": [
                    {
                        "brandName": "DemoAmlo 安脈樂",
                        "genericName": "Amlodipine",
                        "strengthLabel": "500mg",
                        "dosageForm": "tablet",
                        "doseAmount": 0.5,
                        "timesPerDay": 1,
                        "timingHint": "早餐後",
                        "confidence": "high",
                    }
                ]
            }
        ),
    )
    assert wrong_strength.passed is False
    assert wrong_strength.major_count >= 1

    space_strength = grade_golden_case(
        cases["gold-text-01"],
        json.dumps(
            {
                "items": [
                    {
                        "brandName": "DemoAmlo 安脈樂",
                        "genericName": "Amlodipine",
                        "strengthLabel": "5 mg",
                        "dosageForm": "tablet",
                        "doseAmount": 0.5,
                        "timesPerDay": 1,
                        "timingHint": "早餐後",
                        "confidence": "high",
                    }
                ]
            }
        ),
    )
    assert space_strength.passed is True
    assert space_strength.minor_count == 1

    # 3. 多藥袋順序對調時，應依藥品身分配對而非索引硬配。
    reordered = grade_golden_case(
        cases["gold-text-02"],
        json.dumps(
            {
                "items": [
                    {
                        "brandName": "DemoMet",
                        "strengthLabel": "500mg",
                        "dosageForm": "tablet",
                        "doseAmount": 1.5,
                        "timesPerDay": 2,
                        "timingHint": "早晚飯後",
                        "confidence": "high",
                    },
                    {
                        "brandName": "DemoBisop",
                        "strengthLabel": "2.5mg",
                        "dosageForm": "tablet",
                        "doseAmount": 0.5,
                        "timesPerDay": 1,
                        "timingHint": "早上",
                        "confidence": "high",
                    },
                ]
            }
        ),
    )
    assert reordered.passed is True
    assert reordered.fatal_count == 0
    assert reordered.major_count == 0


def test_regression_gate_rejects_failed_or_invalid_evaluations(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    baseline = run_offline_replay_benchmark("baseline_unconstrained", max_cases=2)

    def _always_429(
        _url: str,
        *,
        json: dict[str, object],
        headers: dict[str, str],
        timeout: float,
        verify: bool,
    ) -> httpx.Response:
        return httpx.Response(429, text="rate_limited")

    monkeypatch.setattr(httpx, "post", _always_429)
    failed_candidate = run_live_gemini_benchmark(
        api_key="synthetic-key",
        model="gemini-4-hydrogen",
        max_cases=2,
    )
    assert failed_candidate.fatal_error_rate == 0.0
    assert failed_candidate.pii_leak_rate == 0.0

    md = format_comparison_markdown(baseline, failed_candidate)
    assert "FAIL（" in md
    payload = json.loads(build_comparison_payload(baseline, failed_candidate))
    assert payload["regression_gate_passed"] is False


def test_cli_preserves_gemini_model_env_override_when_flag_omitted(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    seen_urls: list[str] = []

    reply_body = json.dumps(
        {
            "items": [
                {
                    "brandName": "DemoAmlo 安脈樂",
                    "genericName": "Amlodipine",
                    "strengthLabel": "5mg",
                    "dosageForm": "tablet",
                    "doseAmount": 0.5,
                    "timesPerDay": 1,
                    "timingHint": "早餐後",
                    "confidence": "high",
                }
            ]
        },
        ensure_ascii=False,
    )

    def _fake_post(
        url: str,
        *,
        json: dict[str, object],
        headers: dict[str, str],
        timeout: float,
        verify: bool,
    ) -> httpx.Response:
        seen_urls.append(url)
        return httpx.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {
                            "parts": [{"text": reply_body}]
                        }
                    }
                ]
            },
        )

    monkeypatch.setattr(httpx, "post", _fake_post)
    monkeypatch.setenv("GEMINI_API_KEY", "synthetic-key")
    monkeypatch.setenv("GEMINI_MODEL", "gemini-custom-override")

    assert main(["--suite", "dose_schema", "--live-gemini"]) == 0
    capsys.readouterr()
    assert seen_urls[-1].endswith("/models/gemini-custom-override:generateContent")

    assert main(["--benchmark", "--max-cases", "1"]) == 0
    capsys.readouterr()
    assert seen_urls[-1].endswith("/models/gemini-custom-override:generateContent")


def test_round2_fixes_coverage_mismatch_full_brand_alias_and_null_prefix() -> None:
    cases = {c.case_id: c for c in load_golden_dataset()}

    # 1. 前置 null 元素不可造成 raw_items 與 sanitized_items 錯位而漏抓 FATAL 棄權幻覺。
    null_prefixed = grade_golden_case(
        cases["gold-text-13"],
        json.dumps(
            {
                "items": [
                    None,
                    {
                        "brandName": "DemoZol",
                        "dosageForm": "capsule",
                        "doseAmount": 15,
                        "timesPerDay": None,
                        "timingHint": "飯前服用",
                        "confidence": "low",
                    },
                ]
            }
        ),
    )
    assert any(
        f.severity == "FATAL" and f.rule == "abstention_hallucinated_dose"
        for f in null_prefixed.findings
    )

    # 2. smoke-test-medicine-label.png 完整印出「Amoxil Capsules 安莫西林膠囊」應視為完全正確。
    full_brand = grade_golden_case(
        cases["gold-img-01"],
        json.dumps(
            {
                "items": [
                    {
                        "brandName": "Amoxil Capsules 安莫西林膠囊",
                        "genericName": "Amoxicillin",
                        "strengthLabel": "500mg/cap",
                        "dosageForm": "capsule",
                        "doseAmount": 1,
                        "timesPerDay": 3,
                        "timingHint": "飯後服用",
                        "confidence": "high",
                    }
                ]
            }
        ),
    )
    assert full_brand.passed is True
    assert full_brand.fatal_count == 0
    assert full_brand.major_count == 0
    assert full_brand.minor_count == 0

    # 3. --max-cases 1 的 candidate 不可與 32 題 baseline 比較後誤判 PASS。
    full_base = run_offline_replay_benchmark("baseline_unconstrained")
    partial_cand = run_offline_replay_benchmark("candidate_schema_guarded", max_cases=1)
    md = format_comparison_markdown(full_base, partial_cand)
    assert "覆蓋範圍不一致" in md
    payload = json.loads(build_comparison_payload(full_base, partial_cand))
    assert payload["case_coverage_matched"] is False
    assert payload["regression_gate_passed"] is False


def test_generic_name_distinguishes_formatting_and_missing_from_substantive_mismatch() -> None:
    cases = {c.case_id: c for c in load_golden_dataset()}

    def _grade_img01(generic_name: str | None) -> BenchmarkCaseResult:
        return grade_golden_case(
            cases["gold-img-01"],
            json.dumps(
                {
                    "items": [
                        {
                            "brandName": "Amoxil Capsules",
                            "genericName": generic_name,
                            "strengthLabel": "500mg/cap",
                            "dosageForm": "capsule",
                            "doseAmount": 1,
                            "timesPerDay": 3,
                            "timingHint": "飯後服用",
                            "confidence": "high",
                        }
                    ]
                }
            ),
        )

    wrong_ingredient = _grade_img01("Warfarin")
    assert wrong_ingredient.passed is False
    assert wrong_ingredient.fatal_count == 0
    assert wrong_ingredient.major_count == 1
    assert any(
        f.severity == "MAJOR" and f.rule == "genericName_mismatch"
        for f in wrong_ingredient.findings
    )

    formatting_only = _grade_img01("  amoxicillin  ")
    assert formatting_only.passed is True
    assert formatting_only.major_count == 0
    assert formatting_only.minor_count == 1
    assert any(
        f.severity == "MINOR" and f.rule == "genericName_formatting"
        for f in formatting_only.findings
    )

    missing_optional = _grade_img01(None)
    assert missing_optional.passed is True
    assert missing_optional.major_count == 0
    assert missing_optional.minor_count == 1
    assert any(
        f.severity == "MINOR" and f.rule == "genericName_missing"
        for f in missing_optional.findings
    )


def test_timing_hint_flags_site_and_route_safety_mismatches_only() -> None:
    cases = {c.case_id: c for c in load_golden_dataset()}

    def _grade_single(
        case_id: str,
        timing_hint: str | None,
        *,
        expected_timing_override: str | None = None,
    ) -> BenchmarkCaseResult:
        case = cases[case_id]
        exp = case.expected_items[0]
        if expected_timing_override is not None:
            case = case.model_copy(
                update={
                    "expected_items": (
                        exp.model_copy(update={"timing_hint": expected_timing_override}),
                    )
                }
            )
            exp = case.expected_items[0]
        return grade_golden_case(
            case,
            json.dumps(
                {
                    "items": [
                        {
                            "brandName": exp.brand_name,
                            "genericName": exp.generic_name,
                            "strengthLabel": exp.strength_label,
                            "dosageForm": exp.dosage_form,
                            "doseAmount": exp.dose_amount,
                            "timesPerDay": exp.times_per_day,
                            "timingHint": timing_hint,
                            "confidence": "high",
                        }
                    ]
                },
                ensure_ascii=False,
            ),
        )

    # 左右眼／雙眼錯配與遺漏部位均須判 MAJOR 失敗，且錯誤詳情不得回吐原始回應文字。
    wrong_eye = _grade_single("gold-text-05", "睡前點左眼")
    assert wrong_eye.passed is False
    assert wrong_eye.major_count == 1
    assert any(
        f.severity == "MAJOR"
        and f.rule == "timing_hint_safety_mismatch"
        and "左眼" not in f.detail
        for f in wrong_eye.findings
    )
    assert _grade_single("gold-text-05", "睡前點雙眼").passed is False
    assert _grade_single("gold-text-05", "睡前").passed is False
    assert _grade_single("gold-text-05", None).passed is False

    # 等價部位措辭微調仍維持 MINOR 通過。
    eye_paraphrase = _grade_single("gold-text-05", "睡前右眼滴入")
    assert eye_paraphrase.passed is True
    assert eye_paraphrase.major_count == 0
    assert any(
        f.severity == "MINOR" and f.rule == "timing_hint_diff"
        for f in eye_paraphrase.findings
    )

    # 雙眼 vs 單眼為 MAJOR；跨語等價「BOTH EYES」與「左眼及右眼」維持 MINOR。
    assert _grade_single("gold-text-04", "右眼").passed is False
    assert _grade_single("gold-text-04", "BOTH EYES").passed is True
    assert _grade_single("gold-text-04", "左眼及右眼").passed is True

    # 左右耳錯配、上／下眼瞼錯配與給藥方式衝突（口服 vs 外用／注射、皮下 vs 靜脈）皆為 MAJOR。
    assert (
        _grade_single(
            "gold-text-05",
            "早晚點左耳",
            expected_timing_override="早晚點右耳",
        ).passed
        is False
    )
    assert (
        _grade_single(
            "gold-text-05",
            "早晚點右耳滴入",
            expected_timing_override="早晚點右耳",
        ).passed
        is True
    )
    assert _grade_single("gold-text-07", "早晚塗抹上眼瞼內側").passed is False
    assert _grade_single("gold-img-01", "飯後外用").passed is False
    assert _grade_single("gold-text-01", "早餐後注射").passed is False
    assert (
        _grade_single(
            "gold-text-01",
            "靜脈注射",
            expected_timing_override="皮下注射",
        ).passed
        is False
    )

    # 全大寫英文 "AS NEEDED" 不可被誤判為左耳縮寫 a.s.。
    as_needed = _grade_single(
        "gold-text-01",
        "TAKE AS NEEDED",
        expected_timing_override="IF NEEDED",
    )
    assert as_needed.passed is True
    assert as_needed.minor_count == 1
    assert any(
        f.severity == "MINOR" and f.rule == "timing_hint_diff"
        for f in as_needed.findings
    )


def test_live_gemini_benchmark_bills_thinking_tokens(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    call_count = 0
    reply_text = json.dumps(
        {
            "items": [
                {
                    "brandName": "DemoAmlo 安脈樂",
                    "genericName": "Amlodipine",
                    "strengthLabel": "5mg",
                    "dosageForm": "tablet",
                    "doseAmount": 0.5,
                    "timesPerDay": 1,
                    "timingHint": "早餐後",
                    "confidence": "high",
                }
            ]
        },
        ensure_ascii=False,
    )

    def _fake_post(
        _url: str,
        *,
        json: dict[str, object],
        headers: dict[str, str],
        timeout: float,
        verify: bool,
    ) -> httpx.Response:
        nonlocal call_count
        call_count += 1
        assert verify is True
        assert timeout > 0
        assert headers["x-goog-api-key"] == "synthetic-key"
        usage: dict[str, object] = (
            {
                "promptTokenCount": 510,
                "candidatesTokenCount": 140,
                "thoughtsTokenCount": 900,
            }
            if call_count == 1
            else {
                "promptTokenCount": 100,
                "candidatesTokenCount": 50,
                # bool 是 int 子類別，必須被忽略為 0。
                "thoughtsTokenCount": True,
            }
        )
        return httpx.Response(
            200,
            json={
                "candidates": [{"content": {"parts": [{"text": reply_text}]}}],
                "usageMetadata": usage,
            },
        )

    monkeypatch.setattr(httpx, "post", _fake_post)

    report = run_live_gemini_benchmark(
        api_key="synthetic-key",
        model="gemini-4-hydrogen",
        max_cases=2,
        input_price_per_1m=1.0,
        output_price_per_1m=2.0,
    )
    assert report.prompt_tokens == 610
    assert report.output_tokens == 190
    assert report.thinking_tokens == 900
    assert report.results[0].thinking_tokens == 900
    assert report.results[1].thinking_tokens == 0
    expected_cost = round((610 * 1.0 + (190 + 900) * 2.0) / 1_000_000.0, 6)
    assert report.estimated_cost_usd == expected_cost

    # 舊版報表 JSON 缺漏 thinking_tokens 欄位仍須可向後相容載入。
    legacy_payload = report.model_dump(mode="json")
    legacy_payload.pop("thinking_tokens")
    for row in legacy_payload["results"]:
        row.pop("thinking_tokens")
    loaded_legacy = BenchmarkReport.model_validate(legacy_payload)
    assert loaded_legacy.thinking_tokens == 0

    scorecard_md = format_benchmark_markdown(report)
    assert "| Thinking Tokens | 900 |" in scorecard_md

    cmp_md = format_comparison_markdown(loaded_legacy, report)
    assert "Thinking Tokens" in cmp_md
    cmp_json = json.loads(build_comparison_payload(loaded_legacy, report))
    assert cmp_json["delta"]["thinking_tokens_diff"] == 900


def test_timing_safety_normalizes_ophthalmic_topical_and_excludes_negations() -> None:
    """驗證 Issue #1525：眼用＋外用相容途徑正規化與否定禁令關鍵字排除。"""
    cases = {c.case_id: c for c in load_golden_dataset()}

    def _grade_timing(
        case_id: str,
        timing_hint: str,
        *,
        expected_timing_override: str | None = None,
    ) -> BenchmarkCaseResult:
        case = cases[case_id]
        exp = case.expected_items[0]
        if expected_timing_override is not None:
            case = case.model_copy(
                update={
                    "expected_items": (
                        exp.model_copy(update={"timing_hint": expected_timing_override}),
                    )
                }
            )
            exp = case.expected_items[0]
        return grade_golden_case(
            case,
            json.dumps(
                {
                    "items": [
                        {
                            "brandName": exp.brand_name,
                            "genericName": exp.generic_name,
                            "strengthLabel": exp.strength_label,
                            "dosageForm": exp.dosage_form,
                            "doseAmount": exp.dose_amount,
                            "timesPerDay": exp.times_per_day,
                            "timingHint": timing_hint,
                            "confidence": "high",
                        }
                    ]
                },
                ensure_ascii=False,
            ),
        )

    # 1. gold-text-07：補充「眼用藥膏」屬於等價眼部給藥描述，維持 MINOR 通過。
    eye_ointment_ok = _grade_timing("gold-text-07", "早晚將眼用藥膏塗抹下眼瞼內側")
    assert eye_ointment_ok.passed is True
    assert eye_ointment_ok.fatal_count == 0
    assert eye_ointment_ok.major_count == 0
    assert any(
        f.severity == "MINOR" and f.rule == "timing_hint_diff"
        for f in eye_ointment_ok.findings
    )

    # 眼用相容正規化不得放寬真實衝突（部位錯誤、口服衝突、耳用衝突、非眼瞼外用、點眼 vs 塗抹眼睛）。
    assert _grade_timing("gold-text-07", "早晚將眼用藥膏塗抹上眼瞼內側").passed is False
    assert _grade_timing("gold-text-07", "早晚口服下眼瞼內側").passed is False
    assert _grade_timing("gold-text-07", "早晚將耳用藥膏塗抹下眼瞼內側").passed is False
    assert (
        _grade_timing(
            "gold-text-01",
            "眼用藥膏塗抹",
            expected_timing_override="外用塗抹",
        ).passed
        is False
    )
    assert _grade_timing("gold-text-05", "睡前塗抹右眼").passed is False

    # 2. gold-img-01：附加「勿外用」等否定安全警語時，不可誤判為外用給藥。
    negated_prohibition_ok = _grade_timing("gold-img-01", "飯後服用，勿外用")
    assert negated_prohibition_ok.passed is True
    assert negated_prohibition_ok.fatal_count == 0
    assert negated_prohibition_ok.major_count == 0
    assert any(
        f.severity == "MINOR" and f.rule == "timing_hint_diff"
        for f in negated_prohibition_ok.findings
    )

    assert _grade_timing("gold-img-01", "飯後服用，不可外用或注射").passed is True
    assert (
        _grade_timing(
            "gold-img-01",
            "take after meals, do not apply externally",
        ).passed
        is True
    )
    assert (
        _grade_timing(
            "gold-img-01",
            "minum setelah makan, jangan oleskan",
        ).passed
        is True
    )
    assert (
        _grade_timing(
            "gold-img-01",
            "minum setelah makan, jangan obat luar",
        ).passed
        is True
    )

    # 「勿空腹服用」否定的是「空腹」而非「服用」，仍應保留 oral 途徑。
    assert _grade_timing("gold-img-01", "勿空腹服用").passed is True
    assert (
        _grade_timing(
            "gold-text-01",
            "勿空腹服用",
            expected_timing_override="外用塗抹",
        ).passed
        is False
    )

    # 肯定錯誤途徑或直接矛盾禁令仍須判為 MAJOR。
    assert _grade_timing("gold-img-01", "飯後外用").passed is False
    assert _grade_timing("gold-img-01", "不可口服").passed is False

    # 肯定指導加上其他部位禁止警語時，不可因同一途徑重複出現而自我誤殺。
    assert (
        _grade_timing(
            "gold-text-01",
            "外用塗抹，勿塗抹於傷口",
            expected_timing_override="外用塗抹",
        ).passed
        is True
    )
    assert (
        _grade_timing(
            "gold-text-01",
            "勿塗抹於皮膚",
            expected_timing_override="皮膚外用塗抹",
        ).passed
        is False
    )


def test_validate_openai_compat_base_url_enforces_ssrf_boundaries() -> None:
    assert validate_openai_compat_base_url("http://127.0.0.1:11434/v1/") == "http://127.0.0.1:11434/v1"
    assert validate_openai_compat_base_url("http://localhost:8000/v1") == "http://localhost:8000/v1"
    assert validate_openai_compat_base_url("https://api.example.com/v1") == "https://api.example.com/v1"

    with pytest.raises(ValueError, match="insecure_non_loopback_base_url"):
        validate_openai_compat_base_url("http://api.example.com/v1")
    for bad_url in (
        "",
        "ftp://127.0.0.1:11434/v1",
        "http://user:pass@127.0.0.1:11434/v1",
        "http://127.0.0.1:bad/v1",
        "http://127.0.0.1:99999/v1",
        "http://169.254.169.254/latest/meta-data",
        "https://api.example.com/v1?x=1",
        "https://api.example.com/../v1",
    ):
        with pytest.raises(ValueError):
            validate_openai_compat_base_url(bad_url)


def test_openai_compat_benchmark_supports_text_only_and_static_errors() -> None:
    reply_text = json.dumps(
        {
            "items": [
                {
                    "brandName": "DemoMed",
                    "genericName": "Amlodipine",
                    "strengthLabel": "5mg",
                    "dosageForm": "tablet",
                    "doseAmount": 1.0,
                    "timesPerDay": 1,
                    "timingHint": "每日一次",
                    "confidence": "high",
                }
            ]
        }
    )
    seen_paths: list[str] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        seen_paths.append(request.url.path)
        if len(seen_paths) == 1:
            return httpx.Response(
                200,
                json={
                    "choices": [{"message": {"content": reply_text}}],
                    "usage": {
                        "prompt_tokens": 120,
                        "completion_tokens": 45,
                        "completion_tokens_details": {"reasoning_tokens": 10},
                    },
                },
            )
        if len(seen_paths) == 2:
            return httpx.Response(503, json={"error": "upstream unavailable"})
        raise httpx.ReadTimeout("simulated timeout")

    report = run_openai_compat_benchmark(
        base_url="http://127.0.0.1:11434/v1",
        model="qwen2.5-coder:7b",
        text_only=True,
        max_cases=3,
        transport=httpx.MockTransport(_handler),
    )
    assert seen_paths == ["/v1/chat/completions", "/v1/chat/completions", "/v1/chat/completions"]
    assert report.mode == "live-openai-compat"
    assert report.total_cases == 3
    assert report.prompt_tokens == 100 or report.prompt_tokens == 120
    assert report.output_tokens == 35
    assert report.thinking_tokens == 10
    assert report.results[1].reason_code == "openai_compat_http_503"
    assert report.results[2].reason_code == "openai_compat_timeout"

    # 驗證 `--provider openai-compat` 缺參數時明確 fail-closed 回傳 exit code 1。
    exit_code = main(["--benchmark", "--provider", "openai-compat"])
    assert exit_code == 1


def test_openai_compat_omits_text_part_for_image_only_and_normalizes_reasoning_tokens() -> None:
    cases = load_golden_dataset()
    image_case = next(c for c in cases if c.modality == "image" and not c.input_text)
    messages = build_openai_compat_multimodal_messages(image_case, b"\x89PNG\r\n\x1a\nfake")
    user_parts = messages[1]["content"]
    assert isinstance(user_parts, list)
    assert all(part.get("type") != "text" for part in user_parts if isinstance(part, dict))
    assert len(user_parts) == 1
    assert isinstance(user_parts[0], dict)
    assert user_parts[0]["type"] == "image_url"

    # OpenAI 慣例的 completion_tokens=100 已含 reasoning_tokens=60，
    # 不可重複計成 160 output tokens。
    reply_text = json.dumps({"items": []})

    def _usage_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": reply_text}}],
                "usage": {
                    "prompt_tokens": 100,
                    "completion_tokens": 100,
                    "completion_tokens_details": {"reasoning_tokens": 60},
                },
            },
        )

    report = run_openai_compat_benchmark(
        base_url="http://127.0.0.1:11434/v1",
        model="qwen2.5-coder:7b",
        text_only=True,
        max_cases=1,
        input_price_per_1m=1.0,
        output_price_per_1m=2.0,
        transport=httpx.MockTransport(_usage_handler),
    )
    assert report.output_tokens == 40
    assert report.thinking_tokens == 60
    expected_cost = round((100 * 1.0 + (40 + 60) * 2.0) / 1_000_000.0, 6)
    assert report.estimated_cost_usd == expected_cost
