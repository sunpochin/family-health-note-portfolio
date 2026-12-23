"""
檔案用途：驗證 contracts.py 對藥袋草稿清洗、數值邊界、姓名去識別化與病人歸屬比對的單元測試。
所在層：ai-eval/tests 單元測試層。
主要關聯：family_health_note_ai_eval.contracts、supabase/functions/medication-ai-draft/medicationAiDraft.ts。
"""

from __future__ import annotations

import json

from family_health_note_ai_eval.contracts import (
    MAX_DRAFT_ITEMS,
    MAX_FREEFORM_LENGTH,
    MedicationDraftItem,
    draft_matches_patient,
    parse_gemini_draft_response,
    redact_patient_name_from_draft_items,
    sanitize_draft_item,
)


def test_parse_valid_envelope_and_bare_array() -> None:
    payload = {
        "items": [
            {
                "brandName": "  Norvasc  ",
                "genericName": "Amlodipine",
                "strengthLabel": "5 mg",
                "dosageForm": "tablet",
                "doseAmount": 1.5,
                "timesPerDay": 2.0,
                "timingHint": "早晚飯後",
                "confidence": "high",
            }
        ]
    }
    parsed_obj = parse_gemini_draft_response(json.dumps(payload))
    parsed_arr = parse_gemini_draft_response(json.dumps(payload["items"]))

    assert len(parsed_obj) == 1
    assert parsed_obj == parsed_arr
    item = parsed_obj[0]
    assert item.brand_name == "Norvasc"
    assert item.dose_amount == 1.5
    assert item.times_per_day == 2
    assert item.confidence == "high"


def test_dose_and_times_reject_bool_nan_and_out_of_range_without_clamping() -> None:
    # Python 的 bool 是 int 子類，這裡明確測 True/False 不可被誤當成 1 或 0。
    bool_item = sanitize_draft_item({"doseAmount": True, "timesPerDay": True, "confidence": "high"})
    assert bool_item is not None
    assert bool_item.dose_amount is None
    assert bool_item.times_per_day is None

    # 超出上限絕不夾成 9，非 0.5 級距也必須退回 None。
    for bad_dose in (0, 0.25, 0.33, 9.5, 28, -1, float("nan"), float("inf"), "1"):
        item = sanitize_draft_item({"doseAmount": bad_dose})
        assert item is not None
        assert item.dose_amount is None

    for bad_times in (0, -2, 1.5, 11, 99, float("inf"), "2"):
        item = sanitize_draft_item({"timesPerDay": bad_times})
        assert item is not None
        assert item.times_per_day is None

    # 超過 IEEE 754 float 上限（~1e308）的 400 位數整數不可讓 float() 拋出 OverflowError。
    huge_int_str = "9" * 400
    parsed = parse_gemini_draft_response(
        '{"items": [{"dosageForm": "tablet", "doseAmount": ' + huge_int_str + '}]}'
    )
    assert len(parsed) == 1
    assert parsed[0].dose_amount is None

    neg_huge_item = sanitize_draft_item({"doseAmount": -(10**400)})
    assert neg_huge_item is not None
    assert neg_huge_item.dose_amount is None


def test_parse_caps_items_and_truncates_freeform_length() -> None:
    oversized_name = "A" * (MAX_FREEFORM_LENGTH + 40)
    raw_items = [
        {"brandName": oversized_name, "dosageForm": "capsule", "doseAmount": 1}
        for _ in range(MAX_DRAFT_ITEMS + 5)
    ]
    parsed = parse_gemini_draft_response(json.dumps({"items": raw_items}))
    assert len(parsed) == MAX_DRAFT_ITEMS
    assert parsed[0].brand_name is not None
    assert len(parsed[0].brand_name) == MAX_FREEFORM_LENGTH


def test_malformed_json_and_non_dict_entries_fail_safe() -> None:
    assert parse_gemini_draft_response("{not valid json") == []
    assert parse_gemini_draft_response('{"items": [null, "text", 123]}') == []
    assert sanitize_draft_item(["not", "a", "dict"]) is None


def test_redact_patient_name_clears_only_matching_fields() -> None:
    items = [
        MedicationDraftItem(
            brand_name="王 大 明 血壓錠",
            generic_name="Amlodipine",
            strength_label="5 mg",
            dosage_form="tablet",
            dose_amount=0.5,
            times_per_day=1,
            timing_hint="王大明 早餐後",
            confidence="high",
        )
    ]
    redacted = redact_patient_name_from_draft_items(items, "王大明")
    assert len(redacted) == 1
    assert redacted[0].brand_name is None
    assert redacted[0].timing_hint is None
    # 無關欄位（成分、規格、劑型、劑量、次數）必須完整保留。
    assert redacted[0].generic_name == "Amlodipine"
    assert redacted[0].strength_label == "5 mg"
    assert redacted[0].dosage_form == "tablet"
    assert redacted[0].dose_amount == 0.5
    assert redacted[0].times_per_day == 1


def test_draft_matches_patient_enforces_exact_binding() -> None:
    patient_a = "00000000-0000-4000-8000-000000000001"
    patient_b = "00000000-0000-4000-8000-000000000002"
    assert draft_matches_patient(patient_a, patient_a) is True
    assert draft_matches_patient(f" {patient_a} ", patient_a) is True
    assert draft_matches_patient(patient_a, patient_b) is False
    assert draft_matches_patient(None, patient_a) is False
    assert draft_matches_patient("", patient_a) is False
