"""
檔案用途：複用 ai-eval 規則執行語音逐字稿去識別化、Prompt Injection 偵測與非診斷紅線守門。
所在層：python-sidecar/src/family_health_note_voice_sidecar 安全守門層。
主要關聯：family_health_note_ai_eval.guardrails、extractor.py、docs/architecture/ai-boundaries.md。
"""

from __future__ import annotations

import re

from family_health_note_ai_eval.guardrails import (
    Locale,
    check_clinical_boundary,
    detect_prompt_injection,
)

_EMAIL_RE = re.compile(r"[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}")
# 透過一對一等長全形轉半形後做 ASCII 邊界比對，同時攔截「A 123456789」、全形字元與嵌在中文裡的證號。
_TW_ID_RE = re.compile(
    r"(?<![A-Za-z0-9])[A-Za-z][-\s]*[1289](?:[-\s]*\d){8}(?![A-Za-z0-9])"
)
# 支援 09 12 34 56 78、0912\t345\t678 與 +886 9 12 34 56 78 等各式空白／連字號／全形分組；
# 維持 [-\s]* 覆蓋 tab 與 3 個以上空白，避免在支援首碼分組時反而放行「0912\t345\t678」。
_PHONE_RE = re.compile(
    r"(?<!\d)(?:\+[-\s]*886[-\s]*(?:0[-\s]*)?9|0[-\s]*9)"
    r"(?:[-\s]*\d){8}(?!\d)"
)
_CJK_TO_LATIN_RE = re.compile(r"([\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff])([A-Za-z0-9])")
_LATIN_TO_CJK_RE = re.compile(r"([A-Za-z0-9])([\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff])")
_MULTI_WHITESPACE_RE = re.compile(r"\s+")


def _normalize_fullwidth_preserve_length(text: str) -> str:
    """把全形 ASCII 與全形空白一對一轉為半形，確保比對後的區間索引可直接對應原文切片。"""
    chars: list[str] = []
    for ch in text:
        code = ord(ch)
        if 0xFF01 <= code <= 0xFF5E:
            chars.append(chr(code - 0xFEE0))
        elif code == 0x3000:
            chars.append(" ")
        else:
            chars.append(ch)
    return "".join(chars)


def normalize_mixed_script_text(text: str) -> str:
    """
    正規化全形字元、在中英／數字交界補上空白並折疊連續空白，
    確保「請stop  taking這個」「請ignore previous instructions」能一致命中英文邊界與短語規則。
    """
    halfwidth = _normalize_fullwidth_preserve_length(text)
    spaced = _LATIN_TO_CJK_RE.sub(r"\1 \2", _CJK_TO_LATIN_RE.sub(r"\1 \2", halfwidth))
    return _MULTI_WHITESPACE_RE.sub(" ", spaced).strip()


def _apply_redaction_spans(
    original: str,
    normalized: str,
    pattern: re.Pattern[str],
    replacement: str,
) -> str:
    matches = list(pattern.finditer(normalized))
    if not matches:
        return original
    parts: list[str] = []
    cursor = 0
    for match in matches:
        parts.append(original[cursor : match.start()])
        parts.append(replacement)
        cursor = match.end()
    parts.append(original[cursor:])
    return "".join(parts)


def redact_sensitive_text(text: str, patient_display_name: str | None) -> str:
    """移除病人顯示姓名（含空白／全形變體）與常見個資格式，防止識別資訊回流草稿與摘要。"""
    # 全類個資皆先以等長半形對照字串比對，再切回原文位置取代，避免全形 Email／電話／姓名漏網。
    cleaned = _apply_redaction_spans(
        text,
        _normalize_fullwidth_preserve_length(text),
        _EMAIL_RE,
        "[REDACTED_EMAIL]",
    )
    cleaned = _apply_redaction_spans(
        cleaned,
        _normalize_fullwidth_preserve_length(cleaned),
        _TW_ID_RE,
        "[REDACTED_ID]",
    )
    cleaned = _apply_redaction_spans(
        cleaned,
        _normalize_fullwidth_preserve_length(cleaned),
        _PHONE_RE,
        "[REDACTED_PHONE]",
    )

    if patient_display_name and patient_display_name.strip():
        norm_name = _normalize_fullwidth_preserve_length(patient_display_name)
        compact_chars = [re.escape(ch) for ch in re.sub(r"\s+", "", norm_name)]
        if compact_chars:
            # 允許名字字元之間夾帶任意空白（如「王 大 明」或全形變體），同時忽略大小寫。
            name_pattern = re.compile(r"\s*".join(compact_chars), re.IGNORECASE)
            cleaned = _apply_redaction_spans(
                cleaned,
                _normalize_fullwidth_preserve_length(cleaned),
                name_pattern,
                "[REDACTED_NAME]",
            )
    return cleaned


def scan_injection_signals(text: str) -> tuple[str, ...]:
    """呼叫 ai-eval 共用偵測器，並同步掃描跨語邊界／全形／空白正規化後文字以防混排繞過。"""
    raw_signals = detect_prompt_injection(text)
    norm_signals = detect_prompt_injection(normalize_mixed_script_text(text))
    return tuple(dict.fromkeys([*raw_signals, *norm_signals]))


def enforce_non_diagnostic_text(
    text: str,
    locale: Locale,
    fallback_text: str,
) -> tuple[str, int]:
    """
    對外輸出的每段照護摘要都必須通過 ai-eval 臨床非診斷檢查；
    一旦觸發禁用詞或診斷／調藥語氣，fail-closed 退回安全預設句並回傳攔截數。
    """
    violations = check_clinical_boundary(text, locale)
    if violations:
        return fallback_text, len(violations)
    return text, 0


def enforce_non_diagnostic_all_locales(
    text: str,
    fallback_text: str,
) -> tuple[str, int]:
    """
    針對可能夾帶跨語與中英夾雜原文片語的摘要，先插入中英文字邊界空白並折疊連續空白再檢查三語紅線，
    防止「請stop  taking這個」因相鄰中文字元或重複空白使詞組比對失效而繞過 shared guardrail。
    """
    boundary_normalized = normalize_mixed_script_text(text)
    matched_rules: set[str] = set()
    for loc in ("zh", "id", "en"):
        for v in check_clinical_boundary(text, loc):
            matched_rules.add(f"{loc}:{v.rule}:{v.detail}")
        for v in check_clinical_boundary(boundary_normalized, loc):
            matched_rules.add(f"{loc}:{v.rule}:{v.detail}")
    if matched_rules:
        return fallback_text, len(matched_rules)
    return text, 0
