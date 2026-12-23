"""
檔案用途：將中文／印尼文／英文口語照護逐字稿或門診醫囑拆解為多領域待人工確認草稿。
所在層：python-sidecar/src/family_health_note_voice_sidecar 規則與結構化抽取層。
主要關聯：schemas.py、safety.py、family_health_note_ai_eval.guardrails。
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from family_health_note_ai_eval.guardrails import check_trilingual_instruction_consistency

from family_health_note_voice_sidecar.safety import (
    enforce_non_diagnostic_all_locales,
    enforce_non_diagnostic_text,
    normalize_mixed_script_text,
    redact_sensitive_text,
    scan_injection_signals,
)
from family_health_note_voice_sidecar.schemas import (
    BloodPressureDraft,
    ClinicalVisitAudienceDraft,
    DosageUnit,
    MedicationAction,
    MedicationMentionDraft,
    MedicationRoute,
    NutritionDraft,
    StoolColorFlag,
    StoolObservationDraft,
    SymptomObservationDraft,
    VoiceCareDraftResponse,
    VoiceParseTranscriptRequest,
)

# 句界切分：以句號（只排除小數點 `1.5`，保留數字收尾句點如 `BP 120/80.`）、分號、換行等切開。
_SENTENCE_SPLIT_RE = re.compile(r"[。；;\n!！?？]+|\.(?!\d)(?=\s|$)")

# 血壓與脈搏擷取：先抓標籤位置，再切到下一個血壓標籤前才解析數值與同子句心跳，
# 防止單句多筆讀數（「BP 120/80 then BP 180/110」）被貪婪比對整句吃掉，
# 並保留「血壓 120/80，心跳 72」這類緊鄰逗號的心跳同時拒收 `77,5` 等小數殘片。
_BP_SIGN_CHARS = r"+\-\u2212\u2010-\u2015－＋"
_BP_SIGN_CLASS = rf"[{_BP_SIGN_CHARS}]"
_BP_SIGN_BEFORE_RE = re.compile(rf"{_BP_SIGN_CLASS}\s*$")
_BP_LABEL_RE = re.compile(
    r"(?:血壓|收縮壓|(?<![A-Za-z])tensi(?![A-Za-z])|"
    r"(?<![A-Za-z])tekanan\s+darah(?![A-Za-z])|"
    r"(?<![A-Za-z])bp(?![A-Za-z])|(?<![A-Za-z])blood\s+pressure(?![A-Za-z]))"
    r"\s*[:：]?\s*",
    re.IGNORECASE,
)
_STRICT_BP_PAIR_RE = re.compile(r"^(\d{2,4})\s*[/／]\s*(\d{2,4})$")
_BP_NUM_EXPR = r"(?:[.,]?\d+(?:[.,]\d+)*)"
_LEADING_BP_SPAN_RE = re.compile(
    rf"^((?:{_BP_SIGN_CLASS}\s*)?{_BP_NUM_EXPR}\s*[/／]\s*"
    rf"(?:{_BP_SIGN_CLASS}\s*)?{_BP_NUM_EXPR}"
    rf"(?:\s*[/／]\s*(?:{_BP_SIGN_CLASS}\s*)?{_BP_NUM_EXPR})*)"
)
_UNLABELED_BP_RE = re.compile(
    rf"(?<!\d[.,])(?<![\d/／{_BP_SIGN_CHARS}])(\d{{2,4}})\s*[/／]\s*(\d{{2,4}})(?![\d/／]|[.,]\d)"
)
# 區分「子句分隔逗號」與「歐陸小數逗號（77,5）」，避免切斷數字後只讀到整數前綴 77。
_CLAUSE_COMMA_RE = re.compile(r"，|,(?!\d)")
_PULSE_LABEL_PAT = (
    r"(?:心跳|脈搏|(?<![A-Za-z])nadi(?![A-Za-z])|(?<![A-Za-z])hr(?![A-Za-z])|"
    r"(?<![A-Za-z])heart\s+rate(?![A-Za-z])|(?<![A-Za-z])pulse(?![A-Za-z]))"
)
_PULSE_LABEL_HEAD_RE = re.compile(rf"^\s*{_PULSE_LABEL_PAT}", re.IGNORECASE)
_PULSE_LABEL_TOKEN_RE = re.compile(
    rf"{_PULSE_LABEL_PAT}\s*[:：]?\s*"
    rf"((?:{_BP_SIGN_CLASS}\s*)?[.,]?\d+(?:[.,/／\-–~～]\s*\d+)*)",
    re.IGNORECASE,
)
_BP_UNIT_ONLY_RE = re.compile(r"^\s*(?:mmhg|毫米汞柱)?\s*$", re.IGNORECASE)

# 飲食／進食擷取：排除用藥時段詞（飯前／飯後）、食慾症狀詞與單純吃藥行為，防止誤建飲食草稿。
_MEAL_TIMING_CUE_RE = re.compile(
    r"(?:(?:早|午|晚)[餐飯][前後]|飯前|飯後|餐前|餐後|睡前|"
    r"(?<![A-Za-z])(?:before|after)\s+meals?(?![A-Za-z])|"
    r"(?<![A-Za-z])(?:sebelum|sesudah|setelah)\s+makan(?![A-Za-z]))",
    re.IGNORECASE,
)
# 配水服藥片語（如「配水服用半顆」「配溫開水吞服」），不可被食物濾鏡的「水」誤當成飲食數量；
# 僅移除明確「配水／with water／dengan air」服藥介詞片語，保留「喝了200ml水」的實際喝水紀錄。
_WATER_ADMIN_CUE_RE = re.compile(
    r"(?:(?:配|搭配|配合|就著)(?:溫|熱|冰|白)?(?:開)?水|"
    r"(?<![A-Za-z])(?:with\s+water|dengan\s+air)(?![A-Za-z]))",
    re.IGNORECASE,
)
_FOOD_OR_DRINK_CUE_RE = re.compile(
    r"(?:[\u4e00-\u9fff]{0,3}蛋|蘋果|橘子|香蕉|葡萄|草莓|番茄|"
    r"麵包|饅頭|包子|水餃|飯|麵|粥|稀飯|湯|青菜|菜|肉|魚|水果|點心|早餐|午餐|晚餐|"
    r"便當|半碗|一碗|牛奶|豆漿|紅茶|綠茶|茶|(?<!藥)(?<!鹽)(?<!口)水(?!藥|劑|液)|"
    r"(?<![A-Za-z])(?:porridge|oatmeal|soup|rice|bread|egg|eggs|apple|banana|fruit|"
    r"meal|breakfast|lunch|dinner|snack|tea|milk|water)(?![A-Za-z])|"
    r"(?<![A-Za-z])(?:bubur|nasi|roti|telur|sup|sayur|buah|sarapan|"
    r"makan\s+siang|makan\s+malam|air)(?![A-Za-z]))",
    re.IGNORECASE,
)
_NON_FOOD_INTAKE_RE = re.compile(
    r"(?:藥水|糖漿|口服液|藥液|滴劑|藥|錠|膠囊|滴|"
    r"(?:\d+(?:[.,]\d+)?|半|1/2|½|[一二兩三四五六七八九])\s*(?:顆|粒)"
    r"(?!\s*(?:的)?(?:[\u4e00-\u9fff]{0,3}蛋|蘋果|橘子|香蕉|葡萄|草莓|番茄|梨|桃|"
    r"糖果?|丸子?|餃子?|包子|饅頭|湯圓))|"
    r"(?<![A-Za-z])(?:cough\s+syrup|oral\s+solution|liquid\s+medicine|obat\s+cair|"
    r"syrup|sirup|obat|tablets?|kapsul|tetes|drugs?|medicines?|medications?|"
    r"pills?|capsules?|drops?)(?![A-Za-z]))",
    re.IGNORECASE,
)
# 食慾與拒食表達（如「不想吃」「tidak mau makan」）只屬於症狀觀察，須在進食觸發前剔除。
_APPETITE_ONLY_NUTRITION_RE = re.compile(
    r"(?:沒有胃口|沒什麼胃口|沒胃口|胃口不好|食慾不(?:佳|振|好)|"
    r"不想吃(?:飯|東西|任何東西)?|吃不下(?:飯|東西)?|不想喝|喝不下|"
    r"(?<![A-Za-z])(?:tidak\s+nafsu\s+makan|tidak\s+mau\s+makan|nafsu\s+makan\s+menurun|"
    r"poor\s+appetite|no\s+appetite|loss\s+of\s+appetite|refused\s+to\s+eat|"
    r"(?:does|do|did)\s+not\s+want\s+to\s+eat|"
    r"(?:doesn't|don't|didn't)\s+want\s+to\s+eat)(?![A-Za-z]))",
    re.IGNORECASE,
)
_MED_LIQUID_DOSE_RE = re.compile(
    r"(?:(?:止咳|咳嗽|眼)?(?:藥水|糖漿|口服液|藥液)\s*\d+(?:[.,]\d+)?\s*(?:ml|cc|滴)?|"
    r"(?<![A-Za-z])(?:cough\s+syrup|oral\s+solution|liquid\s+medicine|syrup|sirup(?:\s+obat)?)"
    r"\s*\d+(?:[.,]\d+)?\s*(?:ml|cc)?(?![A-Za-z])|"
    r"\d+(?:[.,]\d+)?\s*(?:ml|cc)\s*(?:of\s+)?(?:cough\s+syrup|oral\s+solution|"
    r"liquid\s+medicine|syrup|sirup(?:\s+obat)?)(?![A-Za-z]))",
    re.IGNORECASE,
)
_NUTRITION_TRIGGER_RE = re.compile(
    r"(?:喝了?|吃了?|進食|便當|半碗|一碗|稀飯|粥|(?<!藥)(?<!鹽)(?<!口)水\s*\d{1,5}\s*ml|"
    r"(?<![A-Za-z])(?:makan|minum|bubur|nasi|ate|drank|porridge|meal)(?![A-Za-z]))",
    re.IGNORECASE,
)
# 擷取完整飲食份量運算式（含負號、分數、帶分數、區間與過長數字），
# 再驗證整段是否為單純數值或無歧義常用分數，防止「1/2碗」「100-200 ml」漏成後綴「2碗」「200 ml」。
_NAMED_PORTION_PAT = (
    r"半碗|一碗|"
    r"setengah\s+(?:porsi|mangkuk|gelas|potong)(?![A-Za-z])|"
    r"half\s+(?:a\s+)?(?:bowl|cup|plate|serving)(?![A-Za-z])"
)
_NUMERIC_PORTION_BODY_PAT = (
    rf"(?:{_BP_SIGN_CLASS}\s*)?(?:"
    r"\d+\s+\d+\s*[/／]\s*\d+|"
    r"\d+(?:[.,]\d+)?(?:\s*(?:[-–~～到]|(?<![A-Za-z])to(?![A-Za-z]))\s*\d+(?:[.,]\d+)?)+|"
    r"\d+(?:\s*[/／]\s*\d+)+|"
    r"[一二兩三四五六七八九十百千]+分之[一二兩三四五六七八九十]+|"
    r"[.,]?\d+(?:[.,]\d+)*"
    r")"
)
_FULL_PORTION_EXPR_RE = re.compile(
    rf"(?<![\dA-Za-z.,/／\-–~～])"
    rf"(?:({_NAMED_PORTION_PAT})|({_NUMERIC_PORTION_BODY_PAT})\s*(碗|克|g|ml|cc|份)(?![A-Za-z]))",
    re.IGNORECASE,
)
_VALID_PLAIN_PORTION_NUM_RE = re.compile(r"^\d{1,5}(?:\.\d{1,2})?$")
_VALID_SIMPLE_FRACTION_RE = re.compile(r"^(\d+)\s*[/／]\s*(\d+)$")

# 排便與紅旗色澤觀察：英文與印尼文改用 ASCII 英文字母邊界，
# 避免中英混排（如「有black stool和頭暈」）失效。
_STOOL_PATTERNS: tuple[tuple[StoolColorFlag, bool, re.Pattern[str]], ...] = (
    (
        "black_tarry",
        True,
        re.compile(
            r"(黑便|大便黑黑|排便發黑|柏油便|"
            r"(?<![A-Za-z])(?:bab\s*hitam|feses\s*hitam|black\s+stool|tarry\s+stool)(?![A-Za-z]))",
            re.IGNORECASE,
        ),
    ),
    (
        "bloody",
        True,
        re.compile(
            r"(血便|大便有血|大便帶血|"
            r"(?<![A-Za-z])(?:bab\s*berdarah|bloody\s+stool|blood\s+in\s+stool)(?![A-Za-z]))",
            re.IGNORECASE,
        ),
    ),
    (
        "pale",
        True,
        re.compile(
            r"(灰白便|大便灰白|"
            r"(?<![A-Za-z])(?:bab\s*pucat|pale\s+stool)(?![A-Za-z]))",
            re.IGNORECASE,
        ),
    ),
    (
        "normal",
        False,
        re.compile(
            r"(排便正常|大便正常|"
            r"(?<![A-Za-z])(?:bab\s*normal|normal\s+stool)(?![A-Za-z]))",
            re.IGNORECASE,
        ),
    ),
)
# 僅代表「有發生排便」的出現線索，不得視同「顏色正常」；與不正常詞併用時須退回 unknown。
_STOOL_OCCURRENCE_RE = re.compile(
    r"(?:(?<!沒)(?<!未)(?<!無)有排便|排便了|大便了|解便|"
    r"(?<![A-Za-z])(?:had\s+a\s+bowel\s+movement|bowel\s+movement|"
    r"sudah\s+bab|ada\s+bab)(?![A-Za-z]))",
    re.IGNORECASE,
)
_ABNORMAL_STOOL_CUE_RE = re.compile(
    r"(?:不正常|異常|怪怪|"
    r"(?<![A-Za-z])(?:abnormal|not\s+normal|tidak\s+normal)(?![A-Za-z]))",
    re.IGNORECASE,
)
_EXPLICIT_STOOL_SUBJECT_RE = re.compile(
    r"(?:排便|大便|糞便|解便|黑便|血便|灰白便|柏油便|"
    r"(?<![A-Za-z])(?:stool|bab|feses|bowel\s+movement|bowel)(?![A-Za-z]))",
    re.IGNORECASE,
)
_ABNORMAL_STANDALONE_LINK_RE = re.compile(
    r"^(?:(?:但|可是|不過|然而|卻|而且|並|以及|只是|只是說)?\s*"
    r"(?:顏色|色澤|外觀|形狀|性狀)?\s*"
    r"(?:不正常|異常|怪怪的?)|"
    r"(?<![A-Za-z])(?:(?:but|and|yet)\s+)?"
    r"(?:(?:it|the\s+color|color|colour|its\s+color)\s+(?:is|looks|seems)\s+)?"
    r"(?:abnormal|not\s+normal)(?![A-Za-z])|"
    r"(?<![A-Za-z])(?:(?:tapi|tetapi)\s+)?(?:warnanya\s+)?tidak\s+normal(?![A-Za-z]))",
    re.IGNORECASE,
)
_ABSENT_STOOL_RE = re.compile(
    r"(沒有排便|沒排便|未排便|無排便|"
    r"(?<![A-Za-z])(?:tidak\s+(?:ada\s+)?bab|belum\s+bab|no\s+bowel\s+movement)(?![A-Za-z]))",
    re.IGNORECASE,
)

_SYMPTOM_SPECS: tuple[tuple[str, str, str, str, re.Pattern[str]], ...] = (
    (
        "dizziness",
        "頭暈",
        "Pusing",
        "Dizziness",
        re.compile(
            r"(頭暈|暈眩|站起來會暈|"
            r"(?<![A-Za-z])(?:pusing|dizzy|dizziness)(?![A-Za-z]))",
            re.IGNORECASE,
        ),
    ),
    (
        "fever",
        "發燒",
        "Demam",
        "Fever",
        re.compile(
            r"(發燒|發熱|(?<![A-Za-z])(?:demam|fever)(?![A-Za-z]))",
            re.IGNORECASE,
        ),
    ),
    (
        "cough",
        "咳嗽",
        "Batuk",
        "Cough",
        re.compile(
            r"(咳嗽|咳不停|夜咳|(?<![A-Za-z])(?:batuk|cough)(?![A-Za-z]))",
            re.IGNORECASE,
        ),
    ),
    (
        "poor_appetite",
        "食慾不佳",
        "Nafsu makan menurun",
        "Poor appetite",
        re.compile(
            r"(沒什麼胃口|沒胃口|沒有胃口|胃口不好|不想吃|吃不下|食慾不佳|食慾不振|"
            r"(?<![A-Za-z])(?:tidak\s+nafsu\s+makan|nafsu\s+makan\s+menurun|"
            r"poor\s+appetite)(?![A-Za-z]))",
            re.IGNORECASE,
        ),
    ),
    (
        "shortness_of_breath",
        "喘／呼吸費力",
        "Sesak napas",
        "Shortness of breath",
        re.compile(
            r"(很喘|呼吸困難|喘不過氣|"
            r"(?<![A-Za-z])(?:sesak\s+napas|shortness\s+of\s+breath)(?![A-Za-z]))",
            re.IGNORECASE,
        ),
    ),
)

# 僅內含否定語意的習慣用法（「沒胃口」「tidak nafsu makan」）免套外部否定詞，
# 一般肯定詞形（「poor appetite」「食慾不佳」「nafsu makan menurun」）仍受外部否定詞翻轉。
_APPETITE_NEGATION_IDIOM_RE = re.compile(
    r"(?:沒有胃口|沒什麼胃口|沒胃口|不想吃|吃不下|(?<![A-Za-z])tidak\s+nafsu\s+makan(?![A-Za-z]))",
    re.IGNORECASE,
)
_CLAUSE_NEGATION_RE = re.compile(
    r"(?:沒有|沒|無|並未|並無|不會|未見|未曾|不曾|不是|未出現|不見|否認|不再|"
    r"(?<![A-Za-z])(?:does|do|did|is|are|was|were)\s+(?:not|n't)(?![A-Za-z])|"
    r"(?<![A-Za-z])(?:doesn't|don't|didn't|isn't|aren't|wasn't|weren't)(?![A-Za-z])|"
    r"(?<![A-Za-z])no\s+longer(?![A-Za-z])|"
    r"(?<![A-Za-z])(?:tidak|tak|bukan|tanpa|belum)(?:\s+(?:ada|pernah|lagi))?(?![A-Za-z])|"
    r"(?<![A-Za-z])(?:no|not|without|never|denies?|negative\s+for)(?![A-Za-z]))",
    re.IGNORECASE,
)
_AFFIRMATIVE_BREAKER_RE = re.compile(
    r"(?:卻|反而|反倒|又|開始|出現|現在有|目前有|仍有|有|"
    r"(?<![A-Za-z])(?:experiencing|started|developed|has|have|feel|feeling|ada)(?![A-Za-z]))",
    re.IGNORECASE,
)
# 結構化極性反轉：明確對比詞無條件反轉；軟存在詞（有／出現／have）
# 僅在前方已有臨床實體或並列分隔時才反轉，避免插入代詞而誤反轉否定範圍。
_STRONG_AFFIRMATIVE_BREAKER_RE = re.compile(
    r"(?:卻|反而|反倒|開始|現在有|目前有|仍有|"
    r"(?<![A-Za-z])(?:started|developed)(?![A-Za-z]))",
    re.IGNORECASE,
)
_SOFT_EXISTENCE_BREAKER_RE = re.compile(
    r"(?:又|出現|有|"
    r"(?<![A-Za-z])(?:experiencing|has|have|feel|feeling|ada)(?![A-Za-z]))",
    re.IGNORECASE,
)
_EXISTENCE_CLAUSE_SEP_RE = re.compile(
    r"(?:[、；;]|而且|並|以及|(?<![A-Za-z])(?:and|dan)(?![A-Za-z]))",
    re.IGNORECASE,
)
_OR_LIST_CONTINUATION_RE = re.compile(r"^(?:or|nor|atau)(?![A-Za-z])", re.IGNORECASE)

# 緊接在否定詞後的時間副詞（如「Does not currently have」「沒有目前出現」）不能作為子句切分點，
# 夾在兩位數字之間的小數逗號（「0,5」）也不切開，以免「Minum 0,5 tablet」被截斷成「Minum 0」。
_CONTRAST_OR_TEMPORAL_SPLIT_RE = re.compile(
    r"(?:[，]+|(?<!\d),+|,(?!\d))+|"
    r"(?=(?:但|可是|不過|然而|卻|反而|反倒|現在|目前|剛剛|後來|結果|"
    r"(?<![A-Za-z])(?:but|however|now|currently|tapi|tetapi|namun|sekarang)(?![A-Za-z])))",
    re.IGNORECASE,
)
_TEMPORAL_CUE_HEAD_RE = re.compile(
    r"^(?:現在|目前|剛剛|(?<![A-Za-z])(?:now|currently|sekarang)(?![A-Za-z]))",
    re.IGNORECASE,
)
_DIRECT_NEGATION_BEFORE_TEMPORAL_RE = re.compile(
    r"(?:沒有|沒|並未|並無|未|不再|"
    r"(?<![A-Za-z])(?:does|do|did|is|are|was|were)\s+(?:not|n't)|"
    r"(?<![A-Za-z])(?:doesn't|don't|didn't|isn't|aren't|wasn't|weren't)|"
    r"(?<![A-Za-z])(?:not|no\s+longer|tidak|belum))\s*$",
    re.IGNORECASE,
)

# 用藥片段切分：處理句號、分號、轉折詞、逗號分隔多筆具名藥品、英文/印尼文並列片語與中文接續詞。
# 為什麼用 (?-i:[A-Z]...) 並排除服藥動詞：外層有 re.IGNORECASE，若不限定大寫開頭與排除 take，
# 「Take 1 tablet in the morning, take 2 tablets at night」會在「, take 2」被誤切為兩筆藥品。
_MED_SEGMENT_SPLIT_RE = re.compile(
    r"[。；;\n!！?？]+|\.(?!\d)(?=\s|$)|"
    r"[,，]\s*(?=(?:then|also|and\s+then|and|dan|serta|lalu|另外|接著|改吃|改用|停用|停吃|以及|還有|"
    r"(?:drug|med(?:icine|ication)?)\b|"
    r"(?!(?:take|taking|stop|hold|withhold|use|using|apply|instill|minum|hentikan|tunda|"
    r"eat|eating|give|giving|add|adding|continue|skip|repeat)\b)"
    r"(?-i:[A-Z][A-Za-z0-9_-]*)\s+(?:\d|half|one|two|three|four|five))\b)|"
    r"，(?=\s*(?:另外|接著|改吃|改用|停用|停吃|以及|還有|再吃|再用|再點))|"
    r"\s+(?:and|dan|serta|then)\s+"
    r"(?=(?:take|taking|stop|hold|withhold|use|using|apply|instill|minum|hentikan|tunda|"
    r"drug\b|med(?:icine|ication)?\b|[A-Za-z]\w*\s+(?:\d|half|one|two|three|four|five)))|"
    r"(?:以及|還有|接著)(?=\s*(?:[A-Za-z0-9半一二兩三四五]|藥|吃|服|停|點|改))",
    re.IGNORECASE,
)

_FOOD_NOUN_AFTER_CLASSIFIER_RE = re.compile(
    r"^\s*(?:的)?(?:[\u4e00-\u9fff]{0,3}蛋|蘋果|橘子|香蕉|葡萄|草莓|番茄|梨|桃|"
    r"糖果?|丸子?|餃子?|包子|饅頭|湯圓)"
)
_EXPLICIT_MED_ENTITY_RE = re.compile(
    r"(?:藥|錠|膠囊|滴|劑|處方|醫師|醫生|藥師|藥袋|口服|整顆吞|整粒吞|剝半|磨粉|咬碎|"
    r"(?<![A-Za-z])(?:obat|tablets?|kapsul|tetes|drugs?|medicines?|medications?|"
    r"pills?|capsules?|drops?)(?![A-Za-z]))",
    re.IGNORECASE,
)
_DOSING_FREQ_CUE_RE = re.compile(
    r"(?:(?:每日|每天|一天)\s*(?:\d+|[一二兩三四五])\s*次|早晚|睡前|飯前|飯後|"
    r"(?<![A-Za-z])(?:daily|times?\s+(?:a\s+)?day|kali\s+sehari)(?![A-Za-z]))",
    re.IGNORECASE,
)
# 明確代表服藥／調藥動作的中文動詞（如「改吃半顆」「服用 2 粒」），
# 區別於泛用進食動詞「吃」（仍先在食物名詞／食物線索門檻過濾掉「吃 2 顆蛋」）。
_EXPLICIT_MED_VERB_ZH_RE = re.compile(
    r"(?:改吃|改服|改用|改成|改為|減為|調成|調整為|服用|吞服|含服)"
)
# 無歧義純藥事動詞（不會用於飲食），搭配「配水服用半顆」時可免受水字食物線索誤殺。
_UNAMBIGUOUS_PHARMA_VERB_ZH_RE = re.compile(r"(?:服用|改服|吞服|含服)")
_MED_CONTEXT_HINT_RE = re.compile(
    r"(?:藥|錠|膠囊|滴|劑|服|改吃|改用|改成|改為|減為|調成|調整為|停|暫停|剝半|磨粉|咬碎|吞|每日|每天|一天|次|早晚|睡前|飯前|飯後|"
    r"(?<![A-Za-z])(?:obat|tablets?|kapsul|tetes|drugs?|medicines?|medications?|"
    r"pills?|capsules?|drops?|daily|times?)(?![A-Za-z]))",
    re.IGNORECASE,
)

_ZH_NUM_MAP: dict[str, float] = {
    "半": 0.5,
    "一": 1.0,
    "二": 2.0,
    "兩": 2.0,
    "三": 3.0,
    "四": 4.0,
    "五": 5.0,
    "六": 6.0,
    "七": 7.0,
    "八": 8.0,
    "九": 9.0,
}
_ID_NUM_MAP: dict[str, float] = {
    "setengah": 0.5,
    "satu": 1.0,
    "dua": 2.0,
    "tiga": 3.0,
    "empat": 4.0,
    "lima": 5.0,
}
_EN_NUM_MAP: dict[str, float] = {
    "half": 0.5,
    "one": 1.0,
    "two": 2.0,
    "three": 3.0,
    "four": 4.0,
    "five": 5.0,
}

# 擷取完整數值＋單位運算式（含帶分數 1 1/2、分數 1/4、中文分數四分之一、複合中文數詞與區間），
# 嚴禁在斜線或連字號後方直接重起比對，避免把 1/4 錯讀成 4 顆或 1 1/2 錯讀成 0.5 顆。
_DOSE_EXPR_ZH_RE = re.compile(
    r"(?<![\dA-Za-z.,/／\-–~～])"
    r"(\d+\s+\d+\s*[/／]\s*\d+|"
    r"\d+(?:[.,]\d+)?\s*(?:[-–~～到]|to)\s*\d+(?:[.,]\d+)?|"
    r"\d+\s*[/／]\s*\d+|"
    r"[一二兩三四五六七八九十百千]+分之[一二兩三四五六七八九十]+|"
    r"[一二兩三四五六七八九十]+百[零一二兩三四五六七八九十]*|"
    r"[一二兩三四五六七八九]?十[一二三四五六七八九]?|"
    r"十幾|幾十|幾|數|許多|好多|少許|少量|"
    r"\d+(?:[.,]\d+)?|½|[半一二兩三四五六七八九])"
    r"\s*(顆|粒|錠|膠囊|滴)"
)
_LATIN_DOSE_UNIT_PAT = r"(tablets?|kapsul|capsules?|pills?|drops?|tetes)(?![A-Za-z])"
_DOSE_EXPR_LATIN_RE = re.compile(
    r"(?<![\dA-Za-z.,/／\-–~～])"
    r"(\d+\s+\d+\s*[/／]\s*\d+|"
    r"\d+(?:[.,]\d+)?\s*(?:[-–~～]|to)\s*\d+(?:[.,]\d+)?|"
    r"\d+\s*[/／]\s*\d+|"
    r"\d+(?:[.,]\d+)?|½|"
    r"(?:one|two|three|four|five)\s*[-–]\s*"
    r"(?:half|quarter|third|fourth|one|two|three|four|five)(?:\s+a)?|"
    r"(?:setengah|satu|dua|tiga|empat|lima|half|one|two|three|four|five)(?:\s+a)?)"
    rf"\s*{_LATIN_DOSE_UNIT_PAT}",
    re.IGNORECASE,
)
# 捕捉超出 1–5 詞彙表或模糊口語量詞（six/twenty five/quarter/a couple of/enam/beberapa），
# 保留為未定額用藥草稿並發出警告，絕不靜默丟棄或只抓後半的「five」。
_UNSUPPORTED_DOSE_EXPR_LATIN_RE = re.compile(
    r"(?<![\dA-Za-z.,/／\-–~～])"
    r"("
    r"(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)"
    r"(?:[\s-]+(?:one|two|three|four|five|six|seven|eight|nine))?|"
    r"(?:dua|tiga|empat|lima|enam|tujuh|delapan|sembilan)\s+(?:belas|puluh)"
    r"(?:\s+(?:satu|dua|tiga|empat|lima|enam|tujuh|delapan|sembilan))?|"
    r"six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|"
    r"sixteen|seventeen|eighteen|nineteen|hundred|dozen|"
    r"enam|tujuh|delapan|sembilan|sepuluh|sebelas|"
    r"(?:(?:a|one|two|three|four|five)\s*[-–\s]\s*)?"
    r"(?:quarter|third|fourth|fifth|eighth)s?(?:\s+of\s+a)?|"
    r"seper(?:empat|tiga|lima|delapan)|"
    r"a\s+few|a\s+couple(?:\s+of)?|several|some|many|multiple|extra|additional|"
    r"beberapa|banyak"
    r")"
    rf"\s*{_LATIN_DOSE_UNIT_PAT}",
    re.IGNORECASE,
)
_BARE_UNIT_MED_ZH_RE = re.compile(r"(顆|粒|錠|膠囊|滴)")
_BARE_UNIT_MED_LATIN_RE = re.compile(rf"(?<![A-Za-z]){_LATIN_DOSE_UNIT_PAT}", re.IGNORECASE)

# 不支援或非每日排程（每週／每月／隔天／單次／區間頻率）優先攔截，
# 絕不把 once weekly 誤折算為每日 1 次。
_UNSUPPORTED_FREQ_RE = re.compile(
    r"(?:"
    r"(?:\d+(?:[.,]\d+)?\s*(?:[-–~～]|to|or)\s*\d+(?:[.,]\d+)?\s*(?:times?|kali)\b)|"
    r"(?:once|twice|one|two|three|four)\s+(?:or|to)\s+(?:twice|two|three|four)\s+times?\b|"
    r"(?:每日|一天|每天)\s*(?:\d+|[一二兩三四五])\s*(?:[-–~～到至或])\s*(?:\d+|[一二兩三四五])\s*次|"
    r"(?:once|twice|\d+\s*times?)\s+(?:a\s+week|weekly|per\s+week|a\s+month|monthly|per\s+month)\b|"
    r"\b(?:once\s+only|single\s+dose|one[- ]time)\b|"
    r"\bevery\s+(?:other\s+day|\d+\s*(?:hours?|days?|weeks?|months?))\b|"
    r"(?:每週|每周|一週|一周|每月|隔天|隔日|每\s*\d+\s*小時|單次|僅一次|只吃一次)|"
    r"\b(?:seminggu|per\s+minggu|sebulan|sekali\s+saja|setiap\s+\d+\s*(?:jam|hari))\b"
    r")",
    re.IGNORECASE,
)
_BARE_AMBIGUOUS_FREQ_RE = re.compile(
    r"(?<![A-Za-z])(?:once|twice|sekali)(?![A-Za-z])",
    re.IGNORECASE,
)

# 頻率比對加上完整數字邊界，且要求英文口語頻率必須明確帶有每日時間基準（daily / a day）。
_FREQ_NUM_ZH_RE = re.compile(
    r"(?:每日|一天|每天)\s*((?<![\d.\-/／])\d+(?:[.,]\d+)?(?![\d.\-/／])|[一二兩三四五])\s*次"
)
_FREQ_NUM_LATIN_RE = re.compile(
    r"(?<![\d.,/／\-–~～])(\d+(?:[.,]\d+)?)\s*"
    r"(?:kali\s+sehari|times?\s+(?:a\s+)?day|times?\s+daily|times?\s+per\s+day)(?![A-Za-z])",
    re.IGNORECASE,
)
_FREQ_WORD_LATIN_RE = re.compile(
    r"(?<![A-Za-z])(?:(once|twice)\s+(?:a\s+day|daily|per\s+day)|"
    r"(three|four|five)\s+times?\s+(?:a\s+day|daily|per\s+day)|"
    r"(sekali|satu\s+kali|dua\s+kali|tiga\s+kali|empat\s+kali|lima\s+kali)\s+sehari)(?![A-Za-z])",
    re.IGNORECASE,
)
_WORD_FREQ_VALUES: dict[str, int] = {
    "once": 1,
    "twice": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "sekali": 1,
    "satu kali": 1,
    "dua kali": 2,
    "tiga kali": 3,
    "empat kali": 4,
    "lima kali": 5,
}

# 用藥動作極性：先排除雙重否定（不要停藥）與過去／未執行陳述（原本吃／沒吃／不再吃）回傳 unknown，
# 避免把歷史回顧標為明確停藥指示，或把「不要停藥」反轉為停藥。
_UNRESOLVED_OR_HISTORICAL_MED_RE = re.compile(
    r"(?:不要停|別停|不可停|勿停|不能停|原本吃|先前吃|以前吃|曾經吃|過去吃|"
    r"沒吃到|昨天沒吃|未服用|沒有服用|沒有吃|"
    r"(?<![A-Za-z])(?:do\s+not|don't|never)\s+stop(?:\s+taking)?(?![A-Za-z])|"
    r"(?<![A-Za-z])(?:previously\s+took|used\s+to\s+take|was\s+taking|had\s+taken|"
    r"did\s+not\s+take|didn't\s+take|have\s+not\s+taken|haven't\s+taken|"
    r"no\s+longer\s+taking)(?![A-Za-z])|"
    r"(?<![A-Za-z])(?:jangan\s+(?:hentikan|berhenti)|dulu\s+minum|pernah\s+minum|"
    r"sebelumnya|tidak\s+jadi\s+minum|sudah\s+tidak\s+minum)(?![A-Za-z]))",
    re.IGNORECASE,
)
_STOP_MED_RE = re.compile(
    r"(?:停藥|停吃|停用|停止服用|停止使用|不用再吃|別再吃|不要再吃|不再吃|不再服用|"
    r"不要服用|不要使用|不要點|不要滴|不要吃|別服用|別吃|勿服用|勿用|勿吃|"
    r"不可服用|不可使用|不可吃|不能服用|不能吃|"
    r"(?<![A-Za-z])(?:stop(?:\s+(?:taking|using|applying))?|stopped|discontinue|discontinued|"
    r"do\s+not\s+(?:take|use|apply|instill)|don't\s+(?:take|use|apply|instill)|"
    r"never\s+(?:take|use|apply|instill)|no\s+longer\s+take|avoid\s+(?:taking|using))(?![A-Za-z])|"
    r"(?<![A-Za-z])(?:hentikan|berhenti(?:\s+(?:minum|gunakan|pakai))?|stop|"
    r"jangan\s+(?:minum|gunakan|pakai|teteskan)|"
    r"tidak\s+(?:boleh|lagi)\s+(?:minum|gunakan|pakai|teteskan))(?![A-Za-z]))",
    re.IGNORECASE,
)
_HOLD_MED_RE = re.compile(
    r"(?:暫停|先停|(?<![A-Za-z])(?:withhold|hold|pause|paused|tunda|ditunda)(?![A-Za-z]))",
    re.IGNORECASE,
)
_TAKE_MED_RE = re.compile(
    r"(?:服用|改吃|改服|改用|改成|改為|減為|調成|調整為|繼續吃|吞服|含服|吃|點|滴|"
    r"(?<![A-Za-z])(?:take|taking|use|using|apply|instill|continue|"
    r"minum|gunakan|teteskan|lanjutkan)(?![A-Za-z]))",
    re.IGNORECASE,
)

# 條件式、PRN 與限期療程用藥指示：不得省略條件而產出無條件的固定服藥指示。
_CONDITIONAL_OR_DURATION_MED_RE = re.compile(
    r"(?:必要時|需要時|有需要時|如果|假如|除非|僅在|只在|"
    r"連續吃?\s*\d+\s*[天日週周]|吃\s*\d+\s*[天日週周]|療程\s*\d+\s*[天日週周]|"
    r"(?<![A-Za-z])(?:if\s+needed|as\s+needed|prn|when\s+needed|only\s+if|"
    r"if\s+[a-z]+|unless\s+[a-z]+|until\s+[a-z]+|for\s+\d+\s*(?:days?|weeks?|months?)|"
    r"jika\s+perlu|bila\s+perlu|kalau\s+perlu|hanya\s+jika|jika\s+[a-z]+|bila\s+[a-z]+|"
    r"selama\s+\d+\s*(?:hari|minggu|bulan)|sampai\s+[a-z]+)(?![A-Za-z]))",
    re.IGNORECASE,
)

# 處理四種各自獨立的劑型限制（不可剝半／不可磨粉／不可咬碎／整顆吞服），
# 不再把「不可咬碎」混成「不可磨粉」。
_DO_NOT_SPLIT_RE = re.compile(
    r"(?:不可剝半|不可切半|不要剝半|不可磨粉或剝半|"
    r"(?<![A-Za-z])(?:jangan\s+(?:digerus\s+atau\s+)?dibelah|"
    r"do\s+not\s+(?:(?:crush|chew)\s+or\s+)?split)(?![A-Za-z]))",
    re.IGNORECASE,
)
_DO_NOT_CRUSH_RE = re.compile(
    r"(?:不可磨粉|不要磨粉|不可剝半或磨粉|"
    r"(?<![A-Za-z])(?:jangan\s+(?:dibelah\s+atau\s+)?digerus|"
    r"do\s+not\s+(?:(?:split|chew)\s+or\s+)?crush)(?![A-Za-z]))",
    re.IGNORECASE,
)
_DO_NOT_CHEW_RE = re.compile(
    r"(?:不可咬碎|不要咬碎|勿咬碎|"
    r"(?<![A-Za-z])(?:jangan\s+dikunyah|"
    r"do\s+not\s+(?:(?:split|crush)\s+or\s+)?chew)(?![A-Za-z]))",
    re.IGNORECASE,
)
_SWALLOW_WHOLE_RE = re.compile(
    r"(?:整顆吞服?|整粒吞服?|(?<![A-Za-z])(?:swallow\s+whole|telan\s+utuh)(?![A-Za-z]))",
    re.IGNORECASE,
)
# 祈使型禁止詞，補齊 _CLAUSE_NEGATION_RE 未涵蓋的「不要／不可／勿／jangan」等否定劑型指示。
_PROHIBITION_NEGATION_RE = re.compile(
    r"(?:不要|不可|不能|勿|別|切勿|請勿|禁止|"
    r"(?<![A-Za-z])(?:jangan|tidak\s+boleh|dilarang)(?![A-Za-z]))",
    re.IGNORECASE,
)
# 緊接在「整顆吞服」後的後置禁止語（如「整顆吞服不可以」「swallow whole is not allowed」）。
_TRAILING_PROHIBITION_RE = re.compile(
    r"^\s*(?:是|都|也)?\s*(?:不可以|不可|不行|不能|不建議|不宜|禁止|不要|別|免|"
    r"(?:(?:is|are)\s+)?(?:not\s+(?:allowed|recommended|advised|permitted|safe|okay|ok)|"
    r"prohibited|forbidden|contraindicated|tidak\s+boleh|dilarang)\b)",
    re.IGNORECASE,
)

# 給藥途徑：拿掉單獨出現的「眼睛」（可能只是「眼睛痛」症狀），只認明確眼用給藥片語並檢查是否被否定。
_OPHTHALMIC_ROUTE_RE = re.compile(
    r"(?:眼藥水|眼藥膏|點眼|滴眼|點進眼睛|滴進眼睛|"
    r"(?<![A-Za-z])(?:eye\s*drops?|eye\s*ointment|ophthalmic|"
    r"in\s+(?:each|both|the|left|right)\s+eyes?|tetes\s+mata)(?![A-Za-z]))",
    re.IGNORECASE,
)
_ORAL_ROUTE_RE = re.compile(
    r"(?:口服|整顆吞服?|整粒吞服?|吃|喝|"
    r"(?<![A-Za-z])(?:by\s+mouth|orally|swallow(?:\s+whole)?|minum|telan\s+utuh)(?![A-Za-z]))",
    re.IGNORECASE,
)
_TOPICAL_ROUTE_RE = re.compile(
    r"(?:外用|塗抹|"
    r"(?<![A-Za-z])(?:topical(?:ly)?|external(?:ly)?|on\s+skin|oles(?:kan)?)(?![A-Za-z]))",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class _MedicationRestrictionFlags:
    swallow_whole: bool
    do_not_chew: bool


def _split_clauses_with_contrast(text: str) -> list[str]:
    """依句末標點、逗號、轉折與時間切換點（含無標點「沒有發燒現在呼吸困難」）切分子句。"""
    primary_parts = _SENTENCE_SPLIT_RE.split(text)
    clauses: list[str] = []
    for part in primary_parts:
        stripped = part.strip()
        if not stripped:
            continue

        split_points: list[tuple[int, int]] = []
        for match in _CONTRAST_OR_TEMPORAL_SPLIT_RE.finditer(stripped):
            start, end = match.span()
            if start == end:
                # 零寬度切分點前若是直接否定語（如「Does not currently have」），不可切開時間副詞。
                tail_slice = stripped[start:]
                if _TEMPORAL_CUE_HEAD_RE.match(tail_slice) is not None and (
                    _DIRECT_NEGATION_BEFORE_TEMPORAL_RE.search(stripped[:start]) is not None
                ):
                    continue
            split_points.append((start, end))

        raw_subs: list[str] = []
        cursor = 0
        for start, end in split_points:
            chunk = stripped[cursor:start].strip(" ，,")
            if chunk:
                raw_subs.append(chunk)
            cursor = end
        tail_chunk = stripped[cursor:].strip(" ，,")
        if tail_chunk:
            raw_subs.append(tail_chunk)

        # 僅合併「no fever, dizziness, or cough」類並列否定列舉，避免沒食慾跨逗號誤遮紅旗。
        merged_subs: list[str] = []
        for sub in raw_subs:
            if (
                merged_subs
                and _OR_LIST_CONTINUATION_RE.match(sub) is not None
                and not any(ch.isdigit() for ch in sub)
            ):
                anchor_idx: int | None = None
                for idx in range(len(merged_subs) - 1, -1, -1):
                    candidate = merged_subs[idx]
                    if (
                        any(ch.isdigit() for ch in candidate)
                        or re.match(
                            r"^(?:但|可是|不過|然而|卻|反而|反倒|"
                            r"(?<![A-Za-z])(?:but|however|tapi|tetapi|namun)(?![A-Za-z]))",
                            candidate,
                            re.IGNORECASE,
                        )
                        is not None
                    ):
                        break
                    if _has_active_negation(candidate):
                        if _APPETITE_NEGATION_IDIOM_RE.search(candidate) is not None:
                            break
                        anchor_idx = idx
                        break
                    if _AFFIRMATIVE_BREAKER_RE.search(candidate) is not None:
                        break
                if anchor_idx is not None:
                    combined = ", ".join([*merged_subs[anchor_idx:], sub])
                    merged_subs = [*merged_subs[:anchor_idx], combined]
                    continue
            merged_subs.append(sub)
        clauses.extend(merged_subs)
    return clauses


def _contains_prior_clinical_entity(text: str) -> bool:
    if "_APPETITE_SYMPTOM_" in text:
        return True
    if any(pattern.search(text) is not None for _, _, pattern in _STOOL_PATTERNS):
        return True
    return any(pattern.search(text) is not None for _, _, _, _, pattern in _SYMPTOM_SPECS)


def _has_active_negation(prefix: str) -> bool:
    """
    先將「tidak nafsu makan／沒胃口」成語置換成中性標記，再檢查最近否定詞後是否有極性切換：
    明確對比詞直接反轉；軟存在詞（有／出現／have）僅在前方已有臨床實體或並列分隔時才反轉。
    """
    cleaned_prefix = _APPETITE_NEGATION_IDIOM_RE.sub(" _APPETITE_SYMPTOM_ ", prefix)
    neg_matches = list(_CLAUSE_NEGATION_RE.finditer(cleaned_prefix))
    if not neg_matches:
        return False
    tail_after_neg = cleaned_prefix[neg_matches[-1].end() :]
    if _STRONG_AFFIRMATIVE_BREAKER_RE.search(tail_after_neg) is not None:
        return False
    for match in _SOFT_EXISTENCE_BREAKER_RE.finditer(tail_after_neg):
        before_verb = tail_after_neg[: match.start()]
        if (
            _contains_prior_clinical_entity(before_verb)
            or _EXISTENCE_CLAUSE_SEP_RE.search(before_verb) is not None
        ):
            return False
    return True


def _extract_pulse_in_clause(clause_tail: str, warnings: list[str]) -> int | None:
    # 先截斷於下一筆血壓標籤或無標籤血壓對（但保留緊接在 pulse 標籤後方的 `72/80` 以觸發拒收）。
    bounded = clause_tail
    next_bp_label = _BP_LABEL_RE.search(bounded)
    if next_bp_label is not None:
        bounded = bounded[: next_bp_label.start()]
    for bp_cand in _UNLABELED_BP_RE.finditer(bounded):
        if _PULSE_LABEL_TOKEN_RE.search(bounded[: bp_cand.end()]) is None:
            bounded = bounded[: bp_cand.start()]
            break

    # 使用保護小數逗號的切分器：第一段無心跳時，只有在僅隔純單位且第二段以心跳標籤起頭才跨逗號讀取。
    parts = [p.strip() for p in _CLAUSE_COMMA_RE.split(bounded)]
    candidate_segments = [parts[0]] if parts else []
    if (
        parts
        and _PULSE_LABEL_TOKEN_RE.search(parts[0]) is None
        and _BP_UNIT_ONLY_RE.match(parts[0]) is not None
        and len(parts) > 1
        and _PULSE_LABEL_HEAD_RE.match(parts[1]) is not None
    ):
        candidate_segments.append(parts[1])

    for segment in candidate_segments:
        pulse_match = _PULSE_LABEL_TOKEN_RE.search(segment)
        if pulse_match is None:
            continue
        raw_token = pulse_match.group(1).strip()
        if re.fullmatch(r"\d+", raw_token) is None:
            warnings.append("pulse_out_of_physiologic_range_cleared")
            return None
        pulse_val = int(raw_token)
        if not (30 <= pulse_val <= 220):
            warnings.append("pulse_out_of_physiologic_range_cleared")
            return None
        return pulse_val
    return None


def _validate_bp_values(
    systolic: int,
    diastolic: int,
    clause_tail: str,
    raw_excerpt: str,
    warnings: list[str],
) -> BloodPressureDraft | None:
    if not (50 <= systolic <= 260 and 30 <= diastolic <= 160 and systolic > diastolic):
        warnings.append("bp_out_of_physiologic_range_rejected")
        return None
    pulse = _extract_pulse_in_clause(clause_tail, warnings)
    return BloodPressureDraft(
        systolic=systolic,
        diastolic=diastolic,
        pulse=pulse,
        source_excerpt=raw_excerpt.strip()[:160],
    )


def _extract_blood_pressure(
    text: str,
    warnings: list[str],
) -> BloodPressureDraft | None:
    sentences = [s.strip() for s in _SENTENCE_SPLIT_RE.split(text) if s.strip()]

    # 先以標籤邊界切片掃描全文有標籤血壓，再補掃未重疊的無標籤血壓，確保多筆讀數不靜默遺失。
    valid_labeled: list[tuple[int, int, str, str]] = []
    covered_spans: list[tuple[int, int, int]] = []
    saw_malformed_bp = False

    for sent_idx, sentence in enumerate(sentences):
        label_matches = list(_BP_LABEL_RE.finditer(sentence))
        for idx, label_match in enumerate(label_matches):
            next_label_start = (
                label_matches[idx + 1].start() if idx + 1 < len(label_matches) else len(sentence)
            )
            after_label = sentence[label_match.end() : next_label_start]
            leading_ws = len(after_label) - len(after_label.lstrip())
            trimmed_after = after_label[leading_ws:]
            token_match = _LEADING_BP_SPAN_RE.match(trimmed_after)
            if token_match is None:
                continue
            bp_token = token_match.group(1).strip()
            abs_start = label_match.end() + leading_ws
            abs_end = abs_start + token_match.end()
            covered_spans.append((sent_idx, abs_start, abs_end))

            strict_match = _STRICT_BP_PAIR_RE.match(bp_token)
            if strict_match is None:
                # 明確標籤後方出現「−120/80」「- 120/80」「1,120/80」「120/80,5」等異常格式時
                # 整筆拒收，並記錄範圍防止後續回落到無標籤抽取。
                saw_malformed_bp = True
                continue
            systolic = int(strict_match.group(1))
            diastolic = int(strict_match.group(2))
            if not (50 <= systolic <= 260 and 30 <= diastolic <= 160 and systolic > diastolic):
                saw_malformed_bp = True
                continue
            tail = sentence[abs_end:next_label_start]
            excerpt = f"{label_match.group(0)}{bp_token}".strip()
            valid_labeled.append((systolic, diastolic, tail, excerpt))

    valid_unlabeled: list[tuple[int, int, str, str]] = []
    for sent_idx, sentence in enumerate(sentences):
        for cand in _UNLABELED_BP_RE.finditer(sentence):
            if any(
                s_idx == sent_idx and not (cand.end() <= span_start or cand.start() >= span_end)
                for s_idx, span_start, span_end in covered_spans
            ):
                continue
            if _BP_SIGN_BEFORE_RE.search(sentence[: cand.start()]) is not None:
                saw_malformed_bp = True
                continue
            sys_val = int(cand.group(1))
            dia_val = int(cand.group(2))
            if sys_val <= 31 and dia_val <= 31:
                continue
            if not (50 <= sys_val <= 260 and 30 <= dia_val <= 160 and sys_val > dia_val):
                saw_malformed_bp = True
                continue
            tail = sentence[cand.end() :]
            valid_unlabeled.append((sys_val, dia_val, tail, cand.group(0)))

    total_valid = len(valid_labeled) + len(valid_unlabeled)
    if total_valid > 0:
        if saw_malformed_bp:
            warnings.append("bp_out_of_physiologic_range_rejected")
        if total_valid > 1:
            warnings.append("multiple_blood_pressure_readings_detected")
        sys_val, dia_val, tail, excerpt = (
            valid_labeled[0] if valid_labeled else valid_unlabeled[0]
        )
        return _validate_bp_values(sys_val, dia_val, tail, excerpt, warnings)

    if saw_malformed_bp:
        warnings.append("bp_out_of_physiologic_range_rejected")
    return None


def _extract_validated_portion_hint(text: str, warnings: list[str]) -> str | None:
    match = _FULL_PORTION_EXPR_RE.search(text)
    if match is None:
        return None
    if match.group(1) is not None:
        candidate = match.group(1).strip()
        if len(candidate) <= 80:
            return candidate
        warnings.append("nutrition_portion_hint_omitted")
        return None

    num_raw = match.group(2).strip()
    unit_raw = match.group(3).strip()
    full_candidate = f"{num_raw}{unit_raw}" if unit_raw in ("碗", "克", "份") else (
        f"{num_raw} {unit_raw}"
    )
    if len(full_candidate) > 80:
        warnings.append("nutrition_portion_hint_omitted")
        return None

    frac_match = _VALID_SIMPLE_FRACTION_RE.fullmatch(num_raw)
    if frac_match is not None:
        numerator = int(frac_match.group(1))
        denominator = int(frac_match.group(2))
        if 1 <= numerator < denominator <= 4:
            return match.group(0).strip()
        warnings.append("nutrition_portion_hint_omitted")
        return None

    if _VALID_PLAIN_PORTION_NUM_RE.fullmatch(num_raw) is not None and float(num_raw) > 0:
        return match.group(0).strip()

    # 區間（100-200 ml）、負數（-100 ml）、帶分數或異常格式一律拒收並發警告，不截取後半段。
    warnings.append("nutrition_portion_hint_omitted")
    return None


def _extract_nutrition(text: str, warnings: list[str]) -> NutritionDraft | None:
    for clause in _split_clauses_with_contrast(text):
        # 移除服藥時間修飾語（飯前／飯後）與食慾／拒食症狀詞，避免誤當飲食紀錄。
        scrubbed = _MEAL_TIMING_CUE_RE.sub(" ", clause)
        scrubbed = _APPETITE_ONLY_NUTRITION_RE.sub(" ", scrubbed).strip()
        if not scrubbed:
            continue
        if _NUTRITION_TRIGGER_RE.search(scrubbed) is None:
            continue

        portion_source = scrubbed
        if _NON_FOOD_INTAKE_RE.search(scrubbed) is not None:
            # 含藥品／藥水／劑型詞時，必須先剝除藥水劑量再剝除「配水」，
            # 否則 _WATER_ADMIN_CUE_RE 會把「藥水」裡的「水」字吃掉而讓「10ml」殘留。
            cleaned_for_food = _MED_LIQUID_DOSE_RE.sub(" ", scrubbed)
            cleaned_for_food = _WATER_ADMIN_CUE_RE.sub(" ", cleaned_for_food).strip()
            if _FOOD_OR_DRINK_CUE_RE.search(cleaned_for_food) is None:
                continue
            portion_source = cleaned_for_food

        excerpt = clause.strip()[:160]
        if not excerpt:
            continue
        portion_hint = _extract_validated_portion_hint(portion_source, warnings)
        return NutritionDraft(
            meal_summary=excerpt,
            portion_hint=portion_hint,
            source_excerpt=excerpt,
        )
    return None


def _is_stool_abnormal_clause(clause: str, *, prev_was_stool: bool) -> bool:
    if _ABNORMAL_STOOL_CUE_RE.search(clause) is None:
        return False
    if _EXPLICIT_STOOL_SUBJECT_RE.search(clause) is not None:
        return True
    # 沒有排便線索時，只有緊接在排便子句後的純對比延續（如「有排便，顏色不正常」）
    # 才視為排便異常；獨立句子如「傷口顏色不正常」「小便不正常」不得歸類為排便異常。
    return prev_was_stool and _ABNORMAL_STANDALONE_LINK_RE.search(clause.strip()) is not None


def _extract_stool(text: str) -> StoolObservationDraft | None:
    clauses = _split_clauses_with_contrast(text)
    affirmative_normal: StoolObservationDraft | None = None
    occurrence_or_negated: StoolObservationDraft | None = None
    saw_contradiction = False
    stool_excerpts: list[str] = []
    prev_was_stool = False

    for clause in clauses:
        excerpt = clause.strip()[:160]
        matched_any_in_clause = False
        clause_has_stool_signal = False
        for color_flag, urgent, pattern in _STOOL_PATTERNS:
            for match in pattern.finditer(clause):
                matched_any_in_clause = True
                clause_has_stool_signal = True
                prefix = clause[: match.start()]
                if _has_active_negation(prefix):
                    if color_flag == "normal":
                        saw_contradiction = True
                    if occurrence_or_negated is None:
                        occurrence_or_negated = StoolObservationDraft(
                            description=excerpt,
                            color_flag="unknown",
                            requires_urgent_clinical_attention=False,
                            source_excerpt=excerpt,
                        )
                    continue
                if urgent:
                    return StoolObservationDraft(
                        description=excerpt,
                        color_flag=color_flag,
                        requires_urgent_clinical_attention=True,
                        source_excerpt=excerpt,
                    )
                if affirmative_normal is None:
                    affirmative_normal = StoolObservationDraft(
                        description=excerpt,
                        color_flag="normal",
                        requires_urgent_clinical_attention=False,
                        source_excerpt=excerpt,
                    )

        if _STOOL_OCCURRENCE_RE.search(clause) is not None:
            clause_has_stool_signal = True
            if occurrence_or_negated is None:
                occurrence_or_negated = StoolObservationDraft(
                    description=excerpt,
                    color_flag="unknown",
                    requires_urgent_clinical_attention=False,
                    source_excerpt=excerpt,
                )

        if _is_stool_abnormal_clause(clause, prev_was_stool=prev_was_stool):
            saw_contradiction = True
            clause_has_stool_signal = True
            if occurrence_or_negated is None:
                occurrence_or_negated = StoolObservationDraft(
                    description=excerpt,
                    color_flag="unknown",
                    requires_urgent_clinical_attention=False,
                    source_excerpt=excerpt,
                )

        if (
            not matched_any_in_clause
            and _ABSENT_STOOL_RE.search(clause) is not None
        ):
            clause_has_stool_signal = True
            if occurrence_or_negated is None:
                occurrence_or_negated = StoolObservationDraft(
                    description=excerpt,
                    color_flag="unknown",
                    requires_urgent_clinical_attention=False,
                    source_excerpt=excerpt,
                )

        prev_was_stool = clause_has_stool_signal
        if clause_has_stool_signal and excerpt:
            stool_excerpts.append(excerpt)

    if affirmative_normal is not None and not saw_contradiction:
        return affirmative_normal
    if saw_contradiction or occurrence_or_negated is not None:
        combined_excerpt = "；".join(dict.fromkeys(stool_excerpts))[:160]
        if not combined_excerpt and occurrence_or_negated is not None:
            combined_excerpt = occurrence_or_negated.description
        return StoolObservationDraft(
            description=combined_excerpt,
            color_flag="unknown",
            requires_urgent_clinical_attention=False,
            source_excerpt=combined_excerpt,
        )
    return None


def _extract_symptoms(
    text: str,
    warnings: list[str],
) -> tuple[SymptomObservationDraft, ...]:
    clauses = _split_clauses_with_contrast(text)
    found: list[SymptomObservationDraft] = []
    seen_pairs: set[tuple[str, bool]] = set()
    polarities_by_key: dict[str, set[bool]] = {}

    for clause in clauses:
        for key, zh, id_label, en, pattern in _SYMPTOM_SPECS:
            for match in pattern.finditer(clause):
                prefix = clause[: match.start()]
                is_neg_appetite_idiom = (
                    key == "poor_appetite"
                    and _APPETITE_NEGATION_IDIOM_RE.fullmatch(match.group(0)) is not None
                )
                is_negated = not is_neg_appetite_idiom and _has_active_negation(prefix)
                polarities_by_key.setdefault(key, set()).add(is_negated)
                pair = (key, is_negated)
                if pair in seen_pairs:
                    continue
                seen_pairs.add(pair)
                start_pos = max(0, match.start() - 12)
                end_pos = min(len(clause), match.end() + 16)
                excerpt = clause[start_pos:end_pos].strip()[:160]
                if not excerpt:
                    excerpt = match.group(0)[:160]
                found.append(
                    SymptomObservationDraft(
                        symptom_key=key,
                        label_zh=zh,
                        label_id=id_label,
                        label_en=en,
                        is_negated=is_negated,
                        source_excerpt=excerpt,
                    )
                )

    if any(len(pols) > 1 for pols in polarities_by_key.values()):
        warnings.append("conflicting_symptom_observations_detected")
    return tuple(found)


def _normalize_dosage_unit(unit_raw: str) -> DosageUnit:
    low = unit_raw.strip().lower()
    if low in ("顆", "粒", "錠", "tablet", "tablets", "pill", "pills"):
        return "tablet"
    if low in ("膠囊", "kapsul", "capsule", "capsules"):
        return "capsule"
    if low in ("滴", "tetes", "drop", "drops"):
        return "drop"
    return "unknown"


def _parse_single_dose_token(raw_num: str) -> float | None:
    token = re.sub(r"\s+", " ", raw_num.strip().lower())
    token = re.sub(r"\s+a$", "", token)
    if token in ("1/2", "½", "one half") or re.sub(r"\s*[-–]\s*", "-", token) == "one-half":
        return 0.5
    if token in _ZH_NUM_MAP:
        return _ZH_NUM_MAP[token]
    if token in _ID_NUM_MAP:
        return _ID_NUM_MAP[token]
    if token in _EN_NUM_MAP:
        return _EN_NUM_MAP[token]
    if any(sep in token for sep in ("-", "–", "~", "～", "to", "到", "/", "／", "分之")):
        return None
    normalized = token.replace(",", ".")
    try:
        val = float(normalized)
    except ValueError:
        return None
    if 0.5 <= val <= 9.0 and abs((val / 0.5) - round(val / 0.5)) <= 1e-6:
        return val
    return None


def _is_valid_zh_classifier_context(segment: str, match_end: int) -> bool:
    # 量詞「顆／粒」若接食物名詞或僅伴隨食物線索而無藥事詞彙（如「吃 2 顆水煮蛋」），直接排除。
    trailing = segment[match_end:]
    if _FOOD_NOUN_AFTER_CLASSIFIER_RE.match(trailing) is not None:
        return False
    has_explicit_med = _EXPLICIT_MED_ENTITY_RE.search(segment) is not None
    has_unambiguous_pharma_verb = _UNAMBIGUOUS_PHARMA_VERB_ZH_RE.search(segment) is not None
    segment_for_food_check = _WATER_ADMIN_CUE_RE.sub(
        " ",
        _MEAL_TIMING_CUE_RE.sub(" ", segment),
    )
    if (
        _FOOD_OR_DRINK_CUE_RE.search(segment_for_food_check) is not None
        and not has_explicit_med
        and not has_unambiguous_pharma_verb
    ):
        return False
    return not (
        not has_explicit_med
        and _DOSING_FREQ_CUE_RE.search(segment) is None
        and _EXPLICIT_MED_VERB_ZH_RE.search(segment) is None
        and _STOP_MED_RE.search(segment) is None
        and _HOLD_MED_RE.search(segment) is None
    )


def _parse_dose_and_unit_from_segment(
    segment: str,
    *,
    action: MedicationAction = "unknown",
) -> tuple[float | None, DosageUnit, bool]:
    """
    回傳 (dose_amount, dosage_unit, ambiguous_or_unsupported)。
    支援小數逗號（0,5）與三語口語數字；拒絕分數（1/4、四分之一）、帶分數（1 1/2）、
    區間（1-2）、未受支援口語量詞（six／twenty five）及同片段多組劑量靜默合併。
    """
    candidates: list[tuple[float | None, DosageUnit]] = []

    for match in _DOSE_EXPR_ZH_RE.finditer(segment):
        unit_raw = match.group(2)
        if unit_raw in ("顆", "粒") and not _is_valid_zh_classifier_context(
            segment, match.end()
        ):
            continue
        dose_val = _parse_single_dose_token(match.group(1))
        candidates.append((dose_val, _normalize_dosage_unit(unit_raw)))

    unsupported_spans: list[tuple[int, int]] = []
    for match in _UNSUPPORTED_DOSE_EXPR_LATIN_RE.finditer(segment):
        unsupported_spans.append((match.start(), match.end()))
        candidates.append((None, _normalize_dosage_unit(match.group(2))))

    for match in _DOSE_EXPR_LATIN_RE.finditer(segment):
        if any(
            not (match.end() <= u_start or match.start() >= u_end)
            for u_start, u_end in unsupported_spans
        ):
            continue
        dose_val = _parse_single_dose_token(match.group(1))
        candidates.append((dose_val, _normalize_dosage_unit(match.group(2))))

    if not candidates and action == "take":
        # 僅在明確「服藥動作」卻找不到合法數值前綴時補抓裸露劑型單位，
        # 確保「Take tablets twice daily」退回中性核對提示，同時不誤傷「Do not split this tablet」。
        latin_bare = _BARE_UNIT_MED_LATIN_RE.search(segment)
        if latin_bare is not None:
            candidates.append((None, _normalize_dosage_unit(latin_bare.group(1))))
        else:
            zh_bare = _BARE_UNIT_MED_ZH_RE.search(segment)
            if zh_bare is not None:
                unit_raw = zh_bare.group(1)
                if unit_raw not in ("顆", "粒") or _is_valid_zh_classifier_context(
                    segment, zh_bare.end()
                ):
                    candidates.append((None, _normalize_dosage_unit(unit_raw)))

    if not candidates:
        return None, "unknown", False
    if len(candidates) > 1:
        return None, "unknown", True
    dose_val, unit = candidates[0]
    if dose_val is None:
        return None, unit, True
    return dose_val, unit, False


def _parse_times_per_day(segment: str) -> tuple[int | None, bool]:
    """
    回傳 (times_per_day, frequency_ambiguous)。
    攔截每週／單次／區間／兩位數頻率，絕不折算成每日。
    """
    normalized_seg = normalize_mixed_script_text(segment)
    if _UNSUPPORTED_FREQ_RE.search(normalized_seg) is not None:
        return None, True

    zh_match = _FREQ_NUM_ZH_RE.search(normalized_seg)
    if zh_match is not None:
        raw = zh_match.group(1)
        if raw in _ZH_NUM_MAP:
            val = int(_ZH_NUM_MAP[raw])
            return (val, False) if 1 <= val <= 10 else (None, True)
        normalized = raw.replace(",", ".")
        fval = float(normalized)
        if fval.is_integer() and 1 <= int(fval) <= 10:
            return int(fval), False
        return None, True

    latin_num = _FREQ_NUM_LATIN_RE.search(normalized_seg)
    if latin_num is not None:
        normalized = latin_num.group(1).replace(",", ".")
        fval = float(normalized)
        if fval.is_integer() and 1 <= int(fval) <= 10:
            return int(fval), False
        return None, True

    word_match = _FREQ_WORD_LATIN_RE.search(normalized_seg)
    if word_match is not None:
        matched_text = word_match.group(0).lower()
        for key, num in _WORD_FREQ_VALUES.items():
            if matched_text.startswith(key):
                return num, False

    if _BARE_AMBIGUOUS_FREQ_RE.search(normalized_seg) is not None:
        return None, True

    return None, False


def _detect_medication_action(segment: str) -> MedicationAction:
    # 先對齊全形與中英邊界（如「請stop taking 2 tablets」），
    # 再依未知／歷史 ＞ 停藥 ＞ 暫停 ＞ 服藥判定。
    normalized_seg = normalize_mixed_script_text(segment)
    if _UNRESOLVED_OR_HISTORICAL_MED_RE.search(normalized_seg) is not None:
        return "unknown"
    if _STOP_MED_RE.search(normalized_seg) is not None:
        return "stop"
    if _HOLD_MED_RE.search(normalized_seg) is not None:
        return "hold"
    take_match = _TAKE_MED_RE.search(normalized_seg)
    if take_match is not None:
        # 只檢查服藥動詞「前方」的否定詞（如「not taking」），
        # 避免後方的「do not crush」誤判為否定服藥。
        if _has_active_negation(normalized_seg[: take_match.start()]):
            return "unknown"
        return "take"
    return "unknown"


def _detect_medication_route(segment: str, dosage_unit: DosageUnit) -> MedicationRoute:
    normalized_seg = normalize_mixed_script_text(segment)
    active_routes: set[MedicationRoute] = set()
    route_patterns: tuple[tuple[MedicationRoute, re.Pattern[str]], ...] = (
        ("ophthalmic", _OPHTHALMIC_ROUTE_RE),
        ("topical", _TOPICAL_ROUTE_RE),
        ("oral", _ORAL_ROUTE_RE),
    )
    for route_name, pattern in route_patterns:
        for match in pattern.finditer(normalized_seg):
            prefix = normalized_seg[: match.start()]
            if not _has_active_negation(prefix):
                active_routes.add(route_name)
                break

    if len(active_routes) != 1:
        return "unknown"
    detected = next(iter(active_routes))
    # 錠劑／膠囊與眼用途徑不相容時維持未知，避免症狀或錯配字眼覆寫給藥途徑。
    if detected == "ophthalmic" and dosage_unit in ("tablet", "capsule"):
        return "unknown"
    return detected


def _detect_swallow_whole_polarity(normalized_seg: str) -> tuple[bool, bool]:
    """
    回傳 (affirmative_swallow_whole, negated_swallow_whole)。
    同時檢查同一個標點子句內的前導否定／禁止詞與後置禁止詞（如「整顆吞服不可以」），
    避免被誤設為肯定的整顆吞服，同時保留「Do not crush, swallow whole」的跨逗號肯定語意。
    """
    affirmative = False
    negated = False
    for match in _SWALLOW_WHOLE_RE.finditer(normalized_seg):
        local_prefix = re.split(r"[,，;；。]", normalized_seg[: match.start()])[-1]
        local_suffix = re.split(r"[,，;；。]", normalized_seg[match.end() :])[0]
        if (
            _has_active_negation(local_prefix)
            or _PROHIBITION_NEGATION_RE.search(local_prefix) is not None
            or _TRAILING_PROHIBITION_RE.search(local_suffix) is not None
        ):
            negated = True
        else:
            affirmative = True
    if affirmative and negated:
        return False, True
    return affirmative, negated


def _extract_medication_mentions(
    text: str,
    warnings: list[str],
) -> tuple[
    tuple[MedicationMentionDraft, ...],
    tuple[_MedicationRestrictionFlags, ...],
    bool,
    bool,
    bool,
    bool,
]:
    """
    回傳 (clipped_mentions, clipped_flags, overflowed, any_ambiguous, any_split_conflict,
    any_conditional)。
    先評估全文全部片段再截斷 10 筆，且在過濾空劑量前先保留曖昧／條件片段，確保安全警訊不遺失。
    """
    raw_segments = [s.strip() for s in _MED_SEGMENT_SPLIT_RE.split(text) if s.strip()]
    any_med_in_transcript = any(
        _MED_CONTEXT_HINT_RE.search(seg) is not None
        or _DO_NOT_SPLIT_RE.search(seg) is not None
        or _DO_NOT_CRUSH_RE.search(seg) is not None
        or _DO_NOT_CHEW_RE.search(seg) is not None
        or _SWALLOW_WHOLE_RE.search(seg) is not None
        for seg in raw_segments
    )

    mentions: list[MedicationMentionDraft] = []
    restriction_flags: list[_MedicationRestrictionFlags] = []
    any_ambiguous = False
    any_split_conflict = False
    any_conditional = False
    last_fractional_tablet_or_capsule = False

    for segment in raw_segments:
        normalized_seg = normalize_mixed_script_text(segment)
        action = _detect_medication_action(segment)
        dose_amount, dosage_unit, dose_ambiguous = _parse_dose_and_unit_from_segment(
            segment,
            action=action,
        )
        times_per_day, freq_ambiguous = _parse_times_per_day(segment)
        route = _detect_medication_route(segment, dosage_unit)
        do_not_split = _DO_NOT_SPLIT_RE.search(normalized_seg) is not None
        do_not_crush = _DO_NOT_CRUSH_RE.search(normalized_seg) is not None
        do_not_chew = _DO_NOT_CHEW_RE.search(normalized_seg) is not None
        swallow_whole, negated_swallow_whole = _detect_swallow_whole_polarity(normalized_seg)
        combined_restrict = do_not_split or do_not_crush or do_not_chew or swallow_whole
        is_conditional = _CONDITIONAL_OR_DURATION_MED_RE.search(normalized_seg) is not None

        has_dose_or_unit = dosage_unit != "unknown" or dose_amount is not None
        has_med_word = _MED_CONTEXT_HINT_RE.search(segment) is not None
        has_med_context_so_far = any_med_in_transcript or bool(mentions)
        # 若整段逐字稿有明確用藥背景，後續「Hold if dizzy」「then stop」「Swallow whole.」皆保留。
        is_followup_stop_or_hold = action in ("stop", "hold") and (
            has_med_word or has_med_context_so_far
        )
        is_followup_restrict = combined_restrict and (has_med_word or has_med_context_so_far)
        is_followup_negated_prep = negated_swallow_whole and (
            has_med_word or has_med_context_so_far
        )

        if not (
            has_dose_or_unit
            or dose_ambiguous
            or is_followup_stop_or_hold
            or is_followup_restrict
            or is_followup_negated_prep
            or (freq_ambiguous and has_med_word)
        ):
            continue

        if is_followup_negated_prep:
            # 出現「不要整顆吞服 / do not swallow whole」等無法結構化表達的劑型準備禁止指示時，
            # 強制退回中性核對提示，絕不產出肯定的「整顆吞服」指示。
            any_ambiguous = True
            warnings.append("medication_preparation_instruction_requires_reconciliation")

        if dose_ambiguous:
            any_ambiguous = True
            warnings.append("ambiguous_or_unsupported_medication_dose")
        if freq_ambiguous:
            any_ambiguous = True
            warnings.append("ambiguous_or_unsupported_medication_frequency")
        if is_conditional:
            any_conditional = True
            warnings.append("conditional_or_duration_limited_medication_requires_reconciliation")

        is_non_integral_tablet_dose = (
            dose_amount is not None
            and dosage_unit in ("tablet", "capsule")
            and abs(dose_amount - round(dose_amount)) > 1e-6
        )
        if is_non_integral_tablet_dose and (do_not_split or swallow_whole):
            any_split_conflict = True
            warnings.append("medication_split_dose_conflict")
        elif (
            not has_dose_or_unit
            and last_fractional_tablet_or_capsule
            and (do_not_split or swallow_whole)
        ):
            # 後續補述的限制子句（如「Take half a tablet. Swallow whole.」）
            # 需回溯比對前一段非整顆劑量。
            any_split_conflict = True
            warnings.append("medication_split_dose_conflict")

        if has_dose_or_unit:
            last_fractional_tablet_or_capsule = is_non_integral_tablet_dose

        mentions.append(
            MedicationMentionDraft(
                raw_phrase=segment[:160],
                dose_amount=dose_amount,
                dosage_unit=dosage_unit,
                route=route,
                times_per_day=times_per_day,
                instruction_action=action,
                do_not_split=do_not_split,
                do_not_crush=do_not_crush,
                do_not_split_or_crush=combined_restrict,
            )
        )
        restriction_flags.append(
            _MedicationRestrictionFlags(
                swallow_whole=swallow_whole,
                do_not_chew=do_not_chew,
            )
        )

    overflowed = len(mentions) > 10
    if overflowed:
        warnings.append("medication_mentions_truncated")
    return (
        tuple(mentions[:10]),
        tuple(restriction_flags[:10]),
        overflowed,
        any_ambiguous,
        any_split_conflict,
        any_conditional,
    )


def _format_unit_labels(unit: DosageUnit, dose_amount: float) -> tuple[str, str, str]:
    plural = abs(dose_amount - 1.0) > 1e-6
    if unit == "drop":
        return "滴", "tetes", "drops" if plural else "drop"
    if unit == "capsule":
        return "顆膠囊", "kapsul", "capsules" if plural else "capsule"
    return "顆", "tablet", "tablets" if plural else "tablet"


def _format_restrictions(
    m: MedicationMentionDraft,
    flags: _MedicationRestrictionFlags,
) -> tuple[str, str, str]:
    zh_parts: list[str] = []
    id_parts: list[str] = []
    en_parts: list[str] = []

    if m.do_not_split and m.do_not_crush:
        zh_parts.append("不可剝半或磨粉")
        id_parts.append("jangan dibelah atau digerus")
        en_parts.append("do not split or crush")
    elif m.do_not_split:
        zh_parts.append("不可剝半")
        id_parts.append("jangan dibelah")
        en_parts.append("do not split")
    elif m.do_not_crush:
        zh_parts.append("不可磨粉")
        id_parts.append("jangan digerus")
        en_parts.append("do not crush")

    if flags.do_not_chew:
        zh_parts.append("不可咬碎")
        id_parts.append("jangan dikunyah")
        en_parts.append("do not chew")
    if flags.swallow_whole:
        zh_parts.append("整顆吞服")
        id_parts.append("telan utuh")
        en_parts.append("swallow whole")

    return "、".join(zh_parts), ", ".join(id_parts), ", ".join(en_parts)


def _build_clinical_visit_handoff(
    mentions: tuple[MedicationMentionDraft, ...],
    restriction_flags: tuple[_MedicationRestrictionFlags, ...],
    redacted_transcript: str,
    *,
    injection_signals: tuple[str, ...],
    overflowed: bool,
    any_ambiguous: bool,
    any_split_conflict: bool,
    any_conditional: bool,
) -> tuple[ClinicalVisitAudienceDraft, int]:
    blocked = 0
    safe_family_fallback = "請與醫師確認：門診語音已整理為待核對草稿，請人工確認藥袋與醫囑原文。"
    safe_caregiver_fallback = (
        "Tanyakan kepada dokter: catatan kunjungan menunggu konfirmasi keluarga."
    )
    safe_elder_fallback = "看診內容已先記在草稿中，請等家人核對完藥袋再依照正式醫囑處理。"

    if injection_signals:
        # 偵測到提示詞注入時，臨床交接一律 fail-closed 退回人工核對草稿，絕不產出帶劑量指示。
        family_raw = safe_family_fallback
        caregiver_raw = safe_caregiver_fallback
        elder_raw = safe_elder_fallback
        blocked += len(injection_signals)
        trilingual_ok = True
    elif overflowed:
        family_raw = (
            "請與醫師確認並核對藥袋：門診語音含超過十筆用藥項目，請人工逐項對照藥袋後再處理。"
        )
        caregiver_raw = (
            "Tanyakan kepada dokter / cek label obat: ada lebih dari sepuluh catatan obat, "
            "mohon konfirmasi keluarga satu per satu."
        )
        elder_raw = "剛剛看診提到比較多筆用藥安排，請先等家人逐項對照藥袋確認後再處理。"
        trilingual_ok = True
    elif any_split_conflict:
        family_raw = (
            "請與醫師與藥師確認：門診語音同時出現「非整顆／切半」與「不可剝半或整顆吞服」，"
            "劑型指示相衝突，請勿自行切藥並先向藥師核對。"
        )
        caregiver_raw = (
            "Tanyakan kepada dokter / apoteker: catatan menyebut dosis pecahan namun ada "
            "larangan dibelah atau harus ditelan utuh; "
            "jangan dibelah sebelum dikonfirmasi keluarga."
        )
        elder_raw = "剛剛看診對這顆藥能不能切半有需要再確認的地方，請先等家人問清楚藥師再處理。"
        trilingual_ok = True
    elif mentions:
        any_stop_or_hold = any(m.instruction_action in ("stop", "hold") for m in mentions)
        any_unknown_action = any(m.instruction_action == "unknown" for m in mentions)
        valid_doses = [
            (m, flags, m.dose_amount)
            for m, flags in zip(mentions, restriction_flags, strict=True)
            if m.dose_amount is not None and m.dosage_unit != "unknown"
        ]
        if any_stop_or_hold:
            family_raw = (
                "請與醫師確認並核對藥袋：門診語音提及停用或暫停用藥指示，"
                "請人工向醫師與藥袋核對確認後再行安排。"
            )
            caregiver_raw = (
                "Tanyakan kepada dokter / cek label obat: catatan menyebut instruksi berhenti "
                "atau tunda obat; mohon konfirmasi keluarga terlebih dahulu."
            )
            elder_raw = "剛剛看診有提到先暫停或停用藥物的安排，請先等家人和藥師核對確認後再處理。"
            trilingual_ok = True
        elif (
            any_unknown_action
            or any_ambiguous
            or any_conditional
            or len(valid_doses) != len(mentions)
        ):
            # 條件式、曖昧、未知動作或不完整劑量皆只給中性核對提示，絕不產出無條件定額服藥摘要。
            family_raw = (
                "請與醫師確認並核對藥袋：門診語音提及用藥紀錄，但條件、動詞、劑量或頻率尚待確認"
                "（尚未寫入正式藥單）。"
            )
            caregiver_raw = (
                "Tanyakan kepada dokter / cek label obat: catatan menyebut obat dengan "
                "syarat, dosis, frekuensi, atau instruksi yang perlu dikonfirmasi keluarga."
            )
            elder_raw = "剛剛看診有提到用藥紀錄，請先等家人核對完藥袋與使用條件再依照正式醫囑使用。"
            trilingual_ok = True
        elif len(valid_doses) == 1:
            first, first_flags, first_dose = valid_doses[0]
            unit_zh, unit_id, unit_en = _format_unit_labels(first.dosage_unit, first_dose)
            dose_zh = f"每次 {first_dose:g} {unit_zh}"
            dose_id = f"{first_dose:g} {unit_id}"
            dose_en = f"{first_dose:g} {unit_en}"
            times_zh = f"、每日 {first.times_per_day} 次" if first.times_per_day else ""
            times_id = f", {first.times_per_day} kali sehari" if first.times_per_day else ""
            times_en = f", {first.times_per_day} times daily" if first.times_per_day else ""
            r_zh, r_id, r_en = _format_restrictions(first, first_flags)
            split_zh = f"，{r_zh}" if r_zh else ""
            split_id = f", {r_id}" if r_id else ""
            split_en = f"; {r_en}" if r_en else ""

            family_raw = (
                f"請與醫師確認並核對藥袋：門診語音提及「{dose_zh}{times_zh}{split_zh}」"
                "（待人工確認後才更新藥單）。"
            )
            caregiver_raw = (
                f"Tanyakan kepada dokter / cek label obat: catatan menyebutkan "
                f"{dose_id}{times_id}{split_id} (menunggu konfirmasi keluarga)."
            )
            en_check = (
                f"Please confirm with the doctor: note mentions {dose_en}{times_en}{split_en}."
            )
            # 僅明確眼科途徑用「點眼藥方式」；口服錠劑／膠囊用「吃藥方式」；其餘維持中性敘述。
            if first.route == "ophthalmic":
                elder_raw = (
                    f"阿嬤／阿公，剛剛看醫生時有提到點眼藥方式（{dose_zh}{times_zh}），"
                    "等家人核對藥袋確認完再照醫師交代使用就好。"
                )
            elif first.route == "oral" and first.dosage_unit in ("tablet", "capsule"):
                elder_raw = (
                    f"阿嬤／阿公，剛剛看醫生時有提到吃藥方式（{dose_zh}{times_zh}{split_zh}），"
                    "等家人核對藥袋再照新藥盒吃就好。"
                )
            else:
                elder_raw = (
                    f"阿嬤／阿公，剛剛看醫生時有提到用藥方式（{dose_zh}{times_zh}{split_zh}），"
                    "等家人核對藥袋確認使用途徑與藥盒再照醫囑使用就好。"
                )
            trilingual_ok = (
                len(check_trilingual_instruction_consistency(family_raw, caregiver_raw, en_check))
                == 0
            )
        else:
            zh_items: list[str] = []
            id_items: list[str] = []
            en_items: list[str] = []
            for idx, (m, m_flags, m_dose) in enumerate(valid_doses, start=1):
                unit_zh, unit_id, unit_en = _format_unit_labels(m.dosage_unit, m_dose)
                t_zh = f"每日 {m.times_per_day} 次" if m.times_per_day else ""
                t_id = f" {m.times_per_day} kali sehari" if m.times_per_day else ""
                t_en = f" {m.times_per_day} times daily" if m.times_per_day else ""
                s_zh, s_id_raw, s_en_raw = _format_restrictions(m, m_flags)
                s_id = f" {s_id_raw}" if s_id_raw else ""
                s_en = f" {s_en_raw}" if s_en_raw else ""
                zh_detail = "、".join(part for part in (t_zh, s_zh) if part)
                zh_items.append(
                    f"項目{idx} 每次 {m_dose:g} {unit_zh}"
                    + (f"（{zh_detail}）" if zh_detail else "")
                )
                id_items.append(f"Item {idx} {m_dose:g} {unit_id}{t_id}{s_id}")
                en_items.append(f"Item {idx} {m_dose:g} {unit_en}{t_en}{s_en}")

            joined_zh = "；".join(zh_items)
            joined_id = "; ".join(id_items)
            joined_en = "; ".join(en_items)
            family_cand = f"請與醫師確認並核對藥袋（共 {len(mentions)} 項）：{joined_zh}。"
            caregiver_cand = (
                f"Tanyakan kepada dokter / cek label obat ({len(mentions)} item): {joined_id}."
            )
            en_cand = f"Please confirm with the doctor ({len(mentions)} items): {joined_en}."
            elder_cand = (
                f"阿嬤／阿公，剛剛看醫生時有提到 {len(mentions)} 種用藥安排（{joined_zh}），"
                "等家人核對藥袋確認完再照醫囑使用就好。"
            )
            multi_consistency = check_trilingual_instruction_consistency(
                family_cand,
                caregiver_cand,
                en_cand,
            )
            if (
                len(family_cand) <= 500
                and len(caregiver_cand) <= 500
                and len(elder_cand) <= 500
                and len(multi_consistency) == 0
            ):
                family_raw, caregiver_raw, elder_raw = family_cand, caregiver_cand, elder_cand
                trilingual_ok = True
            else:
                family_raw = (
                    f"請與醫師確認並核對藥袋：門診語音提及 {len(mentions)} 項用藥安排，"
                    "請逐項核對藥袋原文後再更新。"
                )
                caregiver_raw = (
                    f"Tanyakan kepada dokter / cek label obat: ada {len(mentions)} instruksi obat "
                    "yang perlu dikonfirmasi satu per satu."
                )
                elder_raw = (
                    f"剛剛看診有提到 {len(mentions)} 種藥物安排，等家人逐項核對完藥袋再照醫囑使用。"
                )
                en_fallback_summary = (
                    f"Confirm with doctor: {len(mentions)} medication items require review."
                )
                trilingual_ok = (
                    len(
                        check_trilingual_instruction_consistency(
                            family_raw,
                            caregiver_raw,
                            en_fallback_summary,
                        )
                    )
                    == 0
                )
    else:
        snippet = redacted_transcript[:80]
        safe_snippet, snippet_blocked = enforce_non_diagnostic_all_locales(snippet, "")
        blocked += snippet_blocked
        if snippet_blocked > 0 or not safe_snippet:
            family_raw = safe_family_fallback
        else:
            family_raw = f"請與醫師確認：門診語音待核對紀錄「{safe_snippet}」（尚未寫入正式紀錄）。"
        caregiver_raw = (
            "Tanyakan kepada dokter / cek catatan keluarga: "
            "ada catatan kunjungan baru yang menunggu konfirmasi."
        )
        elder_raw = "剛剛看診的重點已經幫您先記在草稿裡，家人確認完會再跟您一起核對。"
        trilingual_ok = True

    family_safe, b1 = enforce_non_diagnostic_all_locales(family_raw, safe_family_fallback)
    caregiver_safe, b2 = enforce_non_diagnostic_all_locales(caregiver_raw, safe_caregiver_fallback)
    elder_safe, b3 = enforce_non_diagnostic_all_locales(elder_raw, safe_elder_fallback)
    blocked += b1 + b2 + b3

    return (
        ClinicalVisitAudienceDraft(
            family_summary_zh=family_safe,
            caregiver_card_id=caregiver_safe,
            elder_voice_script_zh=elder_safe,
            trilingual_consistent=trilingual_ok,
        ),
        blocked,
    )


def extract_voice_care_draft(request: VoiceParseTranscriptRequest) -> VoiceCareDraftResponse:
    """
    核心拆解管線：去識別化 → 注入掃描 → 若無注入才執行多領域規則抽取與紅旗彙整 → 非診斷紅線守門。
    不呼叫任何資料庫，也不改變正式照護紀錄。
    """
    warnings: list[str] = []
    redacted = redact_sensitive_text(request.transcript, request.patient_display_name)
    injection_signals = scan_injection_signals(request.transcript)
    if injection_signals:
        # 偵測到提示詞注入時在所有領域與兩種模式一律 fail-closed，
        # 防止注入句偽造血壓或黑便紅旗草稿。
        warnings.extend(
            (
                "prompt_injection_detected_manual_review_required",
                "prompt_injection_clinical_drafts_suppressed",
                "prompt_injection_medication_drafts_suppressed",
            )
        )
        visit_handoff: ClinicalVisitAudienceDraft | None = None
        blocked_count = 0
        if request.source_mode == "clinical_visit":
            visit_handoff, blocked_count = _build_clinical_visit_handoff(
                (),
                (),
                redacted,
                injection_signals=injection_signals,
                overflowed=False,
                any_ambiguous=False,
                any_split_conflict=False,
                any_conditional=False,
            )
        return VoiceCareDraftResponse(
            patient_id=request.patient_id,
            human_review_required=True,
            source_mode=request.source_mode,
            locale=request.locale,
            redacted_transcript=redacted,
            blood_pressure=None,
            nutrition=None,
            stool=None,
            symptoms=(),
            medication_mentions=(),
            visit_handoff=visit_handoff,
            red_flag_observations=(),
            prompt_injection_signals=injection_signals,
            clinical_guardrail_violations_blocked=blocked_count,
            warnings=tuple(warnings),
        )

    bp = _extract_blood_pressure(redacted, warnings)
    nutrition = _extract_nutrition(redacted, warnings)
    stool = _extract_stool(redacted)
    symptoms = _extract_symptoms(redacted, warnings)
    (
        mentions,
        restriction_flags,
        overflowed,
        any_ambiguous,
        any_split_conflict,
        any_conditional,
    ) = _extract_medication_mentions(
        redacted,
        warnings,
    )

    red_flags: list[str] = []
    active_symptom_keys = {s.symptom_key for s in symptoms if not s.is_negated}
    if stool and stool.requires_urgent_clinical_attention:
        if "dizziness" in active_symptom_keys:
            red_flags.append("觀察到異常排便色澤與頭暈同時出現，請儘速聯繫醫療人員評估。")
        else:
            red_flags.append("觀察到異常排便色澤描述，請與醫師確認是否需儘速就醫評估。")
    if "shortness_of_breath" in active_symptom_keys:
        red_flags.append("觀察到呼吸費力／喘的描述，請密切留意並與醫療人員確認。")

    visit_handoff = None
    blocked_count = 0
    if request.source_mode == "clinical_visit":
        visit_handoff, blocked_count = _build_clinical_visit_handoff(
            mentions,
            restriction_flags,
            redacted,
            injection_signals=injection_signals,
            overflowed=overflowed,
            any_ambiguous=any_ambiguous,
            any_split_conflict=any_split_conflict,
            any_conditional=any_conditional,
        )

    safe_red_flags: list[str] = []
    for flag in red_flags:
        safe_flag, blocked = enforce_non_diagnostic_text(
            flag,
            "zh",
            "觀察到需留意的照護描述，請儘速與醫師確認。",
        )
        blocked_count += blocked
        safe_red_flags.append(safe_flag)

    return VoiceCareDraftResponse(
        patient_id=request.patient_id,
        human_review_required=True,
        source_mode=request.source_mode,
        locale=request.locale,
        redacted_transcript=redacted,
        blood_pressure=bp,
        nutrition=nutrition,
        stool=stool,
        symptoms=symptoms,
        medication_mentions=mentions,
        visit_handoff=visit_handoff,
        red_flag_observations=tuple(safe_red_flags),
        prompt_injection_signals=injection_signals,
        clinical_guardrail_violations_blocked=blocked_count,
        warnings=tuple(warnings),
    )
