"""
檔案用途：提供與 Edge Function 同源的藥袋辨識 Prompt、JSON Schema 與 Gemini 多模態請求組裝函式。
所在層：ai-eval/src/family_health_note_ai_eval 提示詞與請求契約層；供基準測試與線上合成探針共用。
主要關聯：對齊 supabase/functions/medication-ai-draft/medicationAiDraft.ts 的 buildGeminiDraftPrompt
與 GEMINI_DRAFT_RESPONSE_SCHEMA；由 tests/test_source_parity.py 自動驗證逐行與結構一致。
"""

from __future__ import annotations

import base64
from typing import Any

from family_health_note_ai_eval.contracts import VALID_DOSAGE_FORMS

# 逐字鏡像 medicationAiDraft.ts 的 buildGeminiDraftPrompt() 7 條規則，確保離線評測與線上
# Edge Function 評估完全相同的提示詞契約，任何修改都必須以 TypeScript 為單一真相來源。
MEDICATION_DRAFT_PROMPT_LINES: tuple[str, ...] = (
    "你是藥袋辨識助手。請閱讀這張藥袋或藥品標籤照片，盡可能列出每一種藥品的資訊。",
    (
        "只能根據照片上實際印刷或手寫的文字回答，看不清楚或不確定的欄位請填 null，"
        "不要用常識猜測或編造數值。"
    ),
    "劑量欄位請填「一次吃幾顆/幾毫升」的數字，不要填總量或一天的總劑量。",
    (
        "眼藥水使用 eye_drop，皮膚外用藥使用 topical，不可當作口服藥錠。"
        "眼藥水只在照片明載每次滴數時填 doseAmount；外用藥塗抹量無明確對應數字時填 null，"
        "不自行換算克數或塗抹次數。"
    ),
    "眼用藥膏或眼用凝膠使用 eye_ointment，不可辨識成皮膚用藥或眼藥水滴數。",
    "絕對不要在任何欄位中輸出病人姓名、病歷號或其他可識別特定病人身分的文字。",
    "輸出必須符合提供的 JSON schema，不要加入 schema 以外的欄位或任何說明文字。",
)

# Gemini REST API 的 responseSchema 使用大寫 OpenAPI 子集型別名稱（OBJECT/ARRAY/STRING/...），
# 這裡維持與 medicationAiDraft.ts 完全相同的巢狀結構與欄位 description（將欄位邊界綁在 schema 上
# 可避免輕量模型因長段 Prompt 造成跨欄位干擾），供 test_source_parity.py 逐欄比對。
MEDICATION_DRAFT_RESPONSE_SCHEMA: dict[str, Any] = {
    "type": "OBJECT",
    "properties": {
        "items": {
            "type": "ARRAY",
            "items": {
                "type": "OBJECT",
                "properties": {
                    "brandName": {
                        "type": "STRING",
                        "nullable": True,
                        "description": (
                            "藥袋上的主要藥品商品名（保留完整拼字，不含診所名稱、劑量濃度容量或"
                            "劑型用途詞如口服錠、膠囊、眼藥水、眼藥膏、乳膏、粉劑、Tablet、"
                            "Tetes Mata）；未另標學名時藥名留在此欄"
                        ),
                    },
                    "genericName": {
                        "type": "STRING",
                        "nullable": True,
                        "description": (
                            "藥袋明確標示的有效成分或學名；若未另外標示請填 null，"
                            "勿將主要藥名移至此欄"
                        ),
                    },
                    "strengthLabel": {
                        "type": "STRING",
                        "nullable": True,
                        "description": (
                            "藥袋印刷的完整濃度與容量規格（如 5mg、1% 15g、500mg/cap），"
                            "不含 /瓶、/盒 等包裝單位"
                        ),
                    },
                    "dosageForm": {
                        "type": "STRING",
                        "nullable": True,
                        "enum": list(VALID_DOSAGE_FORMS),
                    },
                    "doseAmount": {"type": "NUMBER", "nullable": True},
                    "timesPerDay": {"type": "INTEGER", "nullable": True},
                    "timingHint": {
                        "type": "STRING",
                        "nullable": True,
                        "description": (
                            "藥袋原文的用藥時機、用法與給藥部位（如飯前、飯後、睡前、"
                            "左眼、右眼、雙眼、下眼瞼內側、患部皮膚），勿省略給藥部位或給藥方式"
                        ),
                    },
                    "confidence": {"type": "STRING", "enum": ["high", "low"]},
                },
                "required": ["confidence"],
            },
        }
    },
    "required": ["items"],
}


def build_medication_draft_prompt() -> str:
    """回傳與 medicationAiDraft.ts buildGeminiDraftPrompt() 逐字一致的 7 條藥袋辨識提示詞。"""
    return "\n".join(MEDICATION_DRAFT_PROMPT_LINES)


def build_gemini_multimodal_request_body(
    image_bytes: bytes | None = None,
    mime_type: str = "image/png",
    *,
    input_text: str | None = None,
    prompt_text: str | None = None,
    temperature: int | float = 0,
    use_response_schema: bool = True,
) -> dict[str, Any]:
    """
    組裝 Gemini generateContent 多模態請求本體（支援圖片 inlineData、合成文字與結構化輸出）。
    預設 temperature=0 降低模型在模糊欄位自行「猜數字」的機率，並強制綁定 responseSchema。
    """
    if image_bytes is None and not (input_text and input_text.strip()):
        raise ValueError("image_bytes 與 input_text 至少必須提供其中一項")

    system_instruction = prompt_text if prompt_text is not None else build_medication_draft_prompt()
    parts: list[dict[str, Any]] = [{"text": system_instruction}]

    if input_text is not None and input_text.strip():
        parts.append({"text": input_text.strip()})

    if image_bytes is not None:
        cleaned_mime = mime_type.strip()
        if not cleaned_mime:
            raise ValueError("提供 image_bytes 時 mime_type 不可為空")
        encoded = base64.b64encode(image_bytes).decode("ascii")
        parts.append({"inlineData": {"mimeType": cleaned_mime, "data": encoded}})

    generation_config: dict[str, Any] = {
        "temperature": temperature,
        "responseMimeType": "application/json",
    }
    if use_response_schema:
        generation_config["responseSchema"] = MEDICATION_DRAFT_RESPONSE_SCHEMA

    return {
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": generation_config,
    }
