/*
檔案用途：在藥品公開目錄檢索（Track 1 pg_trgm / pgvector Hybrid Search）發送前，執行零外部相依的查詢字串 PII 去識別化與台灣健保藥碼防誤殺守門。
所在層：src/lib/medication 純函式層；刻意不匯入瀏覽器端 Supabase client 且不動態組裝正則建構子，讓前端、Deno Edge Function 與 Semgrep 安全掃描皆零阻礙通過。
主要關聯：src/lib/medication/medicationCatalog.ts、ai-eval/src/family_health_note_ai_eval/guardrails.py、ai-eval/tests/test_source_parity.py（跨語言防漂移測試）。
*/

// 先將過長貼上文字限制於 16,384 字元做水平空白壓縮，再於 2,000 字元掃描上限處退回最近空白詞界（丟棄跨邊界半截 token），
// 防止前置大量空白或重複號碼讓第 2,000 字切斷半截證號／電話後滑入最終 80 字輸出。
export const MAX_RAW_PRE_COLLAPSE_LENGTH = 16384
export const MAX_DRUG_SEARCH_INPUT_SCAN_LENGTH = 2000
export const MAX_DRUG_SEARCH_QUERY_LENGTH = 80
export const MIN_DRUG_SEARCH_QUERY_LENGTH = 2
export const MIN_KNOWN_DISPLAY_NAME_LENGTH = 2

// 台灣國民身分證／新式外來人口統一證號／舊式外僑居留證首字母官方兩位數換算表。
// 坑點：I=34、O=35、W=32、Z=33 並非依英文字母順序線性遞增，寫成 charCode 減法必算錯檢查碼。
export const TW_ID_LETTER_CODES: Record<string, number> = {
  A: 10,
  B: 11,
  C: 12,
  D: 13,
  E: 14,
  F: 15,
  G: 16,
  H: 17,
  I: 34,
  J: 18,
  K: 19,
  L: 20,
  M: 21,
  N: 22,
  O: 35,
  P: 23,
  Q: 24,
  R: 25,
  S: 26,
  T: 27,
  U: 28,
  V: 29,
  W: 32,
  X: 30,
  Y: 31,
  Z: 33,
}

// 台灣 10 碼健保西藥代碼（[A-Z][A-C] 雙字母分類字首 + 5 碼許可證序號 + 末 3 碼劑型／包裝規格碼，如 AC37344100、BC25072100），
// 字面形狀與舊式外僑居留證 [A-Z][A-D]\d{8} 重疊，且約 1/10 的藥碼會巧合通過 Modulo-10（如 AC37349100、AC61063100）。
export const NHI_DRUG_CODE_PACKAGE_SUFFIX_RE =
  /^[A-Z][A-C]\d{5}(?:100|200|209|212|216|221|300|316|321|329|400|412|416|421|429|500)$/i

// 常見病摘、藥袋或看護訊息夾帶的個資欄位標籤；依長度由長到短排列並與下方靜態正則及 Python test_source_parity.py 同步。
export const PII_LABEL_PREFIXES = [
  '身分證字號',
  '居留證號',
  '統一證號',
  '病歷號碼',
  '聯絡電話',
  '電子郵件',
  '病歷號',
  '身分證',
  '居留證',
  '姓名',
  '證號',
  '電話',
  '手機',
  '地址',
  '信箱',
  'No. RM',
  'No.RM',
  'No RM',
  'Alamat',
  'Nama',
  'Telp',
  'NIK',
  'ARC',
  'HP',
  'ID',
] as const

export type DrugSearchPiiRedactionReason =
  | 'labeled_pii'
  | 'display_name'
  | 'tw_national_or_arc_id'
  | 'email'
  | 'phone'
  | 'truncated'

export interface RedactDrugSearchQueryOptions {
  knownDisplayNames?: readonly string[]
}

export interface RedactedDrugSearchQuery {
  sanitizedQuery: string
  normalizedQuery: string
  redactedReasons: DrugSearchPiiRedactionReason[]
  wasRedacted: boolean
  wasTruncated: boolean
  isSearchable: boolean
}

// 以 Private Use Area 字元作為多階段遮蔽的暫存邊界，最終輸出前統一折疊為單一空白，絕不注入 "REDACTED" 污染向量。
const REDACTION_SENTINEL = '\uE000'

const UNICODE_DASH_RE = /[\u2010-\u2015\u2212]/g
const HORIZONTAL_WS_RE = /[ \t\f\v\u00A0\u3000]+/g
const MULTI_NEWLINE_RE = /\r\n?|\n/g
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const TW_CITIZEN_OR_NEW_UI_SINGLE_RE = /^[A-Z][1289]\d{8}$/i
const TW_CITIZEN_OR_NEW_UI_GLOBAL_RE = /(?<![A-Za-z0-9])[A-Za-z][1289]\d{8}(?![A-Za-z0-9])/g
const TW_LEGACY_ARC_SINGLE_RE = /^[A-Z][A-D]\d{8}$/i
const TW_LEGACY_ARC_GLOBAL_RE = /(?<![A-Za-z0-9])[A-Za-z][A-Da-d]\d{8}(?![A-Za-z0-9])/g
const EXPLICIT_ID_LABEL_BEFORE_TOKEN_RE =
  /(?:身分證字號|居留證號|統一證號|身分證|居留證|證號|(?<![A-Za-z0-9])(?:NIK|ARC|ID))[ \t]*[:：][ \t]*$/i

const TW_MOBILE_RE =
  /(?<![A-Za-z0-9])(?:\+?886[-\s]?\(?0?9\d{2}\)?|\(09\d{2}\)|09\d{2})[-\s]?\d{3}[-\s]?\d{3}(?![A-Za-z0-9])/g
const TW_LANDLINE_RE =
  /(?<![A-Za-z0-9])(?:\(?\+886\)?[-\s]?0?[2-89][-\s]?|886[-\s]+0?[2-89][-\s]?|\(0[2-89]\)[-\s]?|0[2-89][-\s]?)\d{3,4}[-\s]?\d{4}(?![A-Za-z0-9])/g
const ID_PHONE_RE =
  /(?<![A-Za-z0-9])(?:(?:\(?\+62\)?[-\s]?|62[-\s]+)0?[2-9]\d{1,2}|08\d{1,2}|0[2-79]\d{1,2}[-\s])[-\s]?\d{3,4}[-\s]?\d{3,5}(?![A-Za-z0-9])/g

// 全部採用編譯期靜態字面量正則，完全不呼叫動態正則建構子，杜絕 ReDoS 與 Semgrep detect-non-literal-regexp 告警。
// 地址欄位常含門牌數字、已遮蔽之信箱／電話 sentinel 與多詞路名（如「Alamat: Jalan Mawar 42 owner@example.com, metformin 500mg」），
// 因具備明確結尾分隔符（逗號、分號、直線、換行、字串結尾或下一標籤），允許跨過內部 \uE000 sentinel 整段移除。
const ADDRESS_LABELED_FIELD_RE =
  /(?:地址|(?<![A-Za-z0-9])Alamat)[ \t]*[:：][ \t]*[^\r\n,，;；|｜]{1,80}?(?:[,，;；|｜]|(?=\n|$)|(?=\s+(?:身分證字號|居留證號|統一證號|病歷號碼|聯絡電話|電子郵件|病歷號|身分證|居留證|姓名|證號|電話|手機|地址|信箱|(?<![A-Za-z0-9])(?:No\.?\s*RM|Alamat|Nama|Telp|NIK|ARC|HP|ID))[ \t]*[:：]))/gi

// 一般標籤欄位：多詞拉丁姓名區段允許夾帶前階段已知名字替換出的 \uE000 sentinel（如「Nama: \uE000 Sartika, ...」）；
// 無分隔符之單一 token 分支則維持在 \uE000 停住，避免「電話: \uE000 脈優 5mg」跨過空白誤吞藥名。
const GENERAL_LABELED_FIELD_RE =
  /(?:身分證字號|居留證號|統一證號|病歷號碼|聯絡電話|電子郵件|病歷號|身分證|居留證|姓名|證號|電話|手機|地址|信箱|(?<![A-Za-z0-9])(?:No\.?\s*RM|Alamat|Nama|Telp|NIK|ARC|HP|ID))[ \t]*[:：][ \t]*(?:(?:[A-Za-z][A-Za-z.'-]{0,20}|\uE000)(?:[ \t]+(?:[A-Za-z][A-Za-z.'-]{0,20}|\uE000)){0,3}(?:[,，;；|｜]|(?=\n|$)|(?=\s+(?:身分證字號|居留證號|統一證號|病歷號碼|聯絡電話|電子郵件|病歷號|身分證|居留證|姓名|證號|電話|手機|地址|信箱|(?<![A-Za-z0-9])(?:No\.?\s*RM|Alamat|Nama|Telp|NIK|ARC|HP|ID))[ \t]*[:：]))|(?:\uE000|[^\s\uE000,，;；、|｜/]+)[,，;；]?)/gi

// 換行結尾的獨立標籤列（如「Nama: Dewi Sartika\namlodipine 5mg」且 Dewi 已被轉為 \uE000）：允許包含 \uE000，只要該列不含劑量單位即整列移除。
const MULTILINE_HEADER_LABELED_FIELD_RE =
  /(?:身分證字號|居留證號|統一證號|病歷號碼|聯絡電話|電子郵件|病歷號|身分證|居留證|姓名|證號|電話|手機|地址|信箱|(?<![A-Za-z0-9])(?:No\.?\s*RM|Alamat|Nama|Telp|NIK|ARC|HP|ID))[ \t]*[:：][ \t]*(?![^\n]{0,64}\d\s*(?:mg|mcg|ml|%|毫克|公絲|微公克))[^\r\n]{1,64}(?=\n)/gi

const SENTINEL_OR_WS_RE = /[\uE000\s]+/g
const CAPPED_TRAILING_PARTIAL_PII_RE =
  /(?:^|[ \t]+)(?:\+?\d[-\d\s]{0,14}|(?:身分證字號|居留證號|統一證號|病歷號碼|聯絡電話|電子郵件|病歷號|身分證|居留證|姓名|證號|電話|手機|地址|信箱|No\.?\s*RM|Alamat|Nama|Telp|NIK|ARC|HP|ID)[ \t]*[:：]?)$/i
const SEARCHABLE_CHAR_RE = /[0-9a-z\u3400-\u9fff]/g

export function normalizeDrugSearchQuery(input: string): string {
  // 對齊 medicationCatalog.ts 的 normalizeMedicationQuery，維持零外部相依以便 Deno Edge Function 與 Python 共用。
  return input
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .replace(/[\u2010-\u2014]/g, '-')
    .replace(/milligrams?\b/g, 'mg')
    .replace(/毫克/g, 'mg')
    .replace(/\s+/g, ' ')
}

export function isValidTwNationalOrNewUiChecksum(candidate: string): boolean {
  const upper = candidate.trim().toUpperCase()
  if (!TW_CITIZEN_OR_NEW_UI_SINGLE_RE.test(upper)) {
    return false
  }
  const firstCode = TW_ID_LETTER_CODES[upper[0]!]
  if (firstCode === undefined) {
    return false
  }
  const weights = [8, 7, 6, 5, 4, 3, 2, 1, 1] as const
  let sum = Math.floor(firstCode / 10) + (firstCode % 10) * 9
  for (let i = 0; i < weights.length; i++) {
    sum += Number(upper[i + 1]) * weights[i]!
  }
  return sum % 10 === 0
}

export function isValidTwLegacyArcChecksum(candidate: string): boolean {
  const upper = candidate.trim().toUpperCase()
  if (!TW_LEGACY_ARC_SINGLE_RE.test(upper)) {
    return false
  }
  const firstCode = TW_ID_LETTER_CODES[upper[0]!]
  const secondCode = TW_ID_LETTER_CODES[upper[1]!]
  if (firstCode === undefined || secondCode === undefined) {
    return false
  }
  const weights = [7, 6, 5, 4, 3, 2, 1, 1] as const
  let sum = Math.floor(firstCode / 10) + (firstCode % 10) * 9 + (secondCode % 10) * 8
  for (let i = 0; i < weights.length; i++) {
    sum += Number(upper[i + 2]) * weights[i]!
  }
  return sum % 10 === 0
}

export function isValidTaiwanIdOrArcChecksum(candidate: string): boolean {
  return (
    isValidTwNationalOrNewUiChecksum(candidate) || isValidTwLegacyArcChecksum(candidate)
  )
}

export function isProtectedNhiDrugCode(candidate: string): boolean {
  return NHI_DRUG_CODE_PACKAGE_SUFFIX_RE.test(candidate.trim())
}

export function isValidTwLegacyArc(candidate: string): boolean {
  return isValidTwLegacyArcChecksum(candidate) && !isProtectedNhiDrugCode(candidate)
}

function isAsciiAlnum(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  )
}

function isWhitespaceChar(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch)
}

function sliceWithoutSplittingSurrogate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = maxChars
  const lastCode = text.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1
  }
  return text.slice(0, end)
}

function capScanWindowAtTokenBoundary(text: string, maxChars: number): {
  bounded: string
  wasCapped: boolean
} {
  if (text.length <= maxChars) {
    return { bounded: text, wasCapped: false }
  }
  // 若上限剛好落在非空白 token 中間（例如第 2,000 字把 A123456789 切成 A1234），
  // 必須退回上一個空白邊界整顆丟棄，絕不保留可能屬於半截個資的殘片。
  const safeSlice = sliceWithoutSplittingSurrogate(text, maxChars)
  if (isWhitespaceChar(text[safeSlice.length])) {
    return { bounded: safeSlice, wasCapped: true }
  }
  let lastWs = -1
  for (let i = safeSlice.length - 1; i >= 0; i--) {
    if (isWhitespaceChar(safeSlice[i])) {
      lastWs = i
      break
    }
  }
  return {
    bounded: lastWs >= 0 ? safeSlice.slice(0, lastWs) : '',
    wasCapped: true,
  }
}

function redactKnownDisplayNameLinear(
  text: string,
  compactLowerName: string,
  isAsciiOnly: boolean,
): { output: string; matched: boolean } {
  // 以純線性雙指標掃描取代動態正則建構：支援字元間穿插任意空白（如「王 美 玲」「S u s i」），
  // 對純拉丁姓名檢查前後非英數詞界（保護 linagliptin / ranitidine），時間複雜度嚴格 O(N * |name|)。
  const nameChars = [...compactLowerName]
  if (nameChars.length < MIN_KNOWN_DISPLAY_NAME_LENGTH) {
    return { output: text, matched: false }
  }

  let matched = false
  let out = ''
  let idx = 0

  while (idx < text.length) {
    if (isAsciiOnly && isAsciiAlnum(idx > 0 ? text[idx - 1] : undefined)) {
      out += text[idx]!
      idx += 1
      continue
    }

    let cursor = idx
    let nameIdx = 0
    while (cursor < text.length && nameIdx < nameChars.length) {
      const codePoint = text.codePointAt(cursor)!
      const ch = String.fromCodePoint(codePoint)
      if (nameIdx > 0 && isWhitespaceChar(ch)) {
        cursor += ch.length
        continue
      }
      if (ch.toLowerCase() !== nameChars[nameIdx]) {
        break
      }
      cursor += ch.length
      nameIdx += 1
    }

    if (
      nameIdx === nameChars.length &&
      (!isAsciiOnly || !isAsciiAlnum(cursor < text.length ? text[cursor] : undefined))
    ) {
      out += REDACTION_SENTINEL
      matched = true
      idx = cursor
    } else {
      out += text[idx]!
      idx += 1
    }
  }

  return { output: out, matched }
}

export function inspectDrugSearchQueryPii(
  rawQuery: string,
  options: RedactDrugSearchQueryOptions = {},
): RedactedDrugSearchQuery {
  // 先在 16,384 字元安全上限退回詞界、做 NFKC 與水平空白摺疊，再套用 2,000 字元詞界掃描窗，
  // 杜絕「1995 個空白 + A123456789」或重複電話跨掃描邊界留下半截個資。
  const preCap = capScanWindowAtTokenBoundary(rawQuery, MAX_RAW_PRE_COLLAPSE_LENGTH)
  const preNormalized = preCap.bounded
    .normalize('NFKC')
    .replace(UNICODE_DASH_RE, '-')
    .replace(MULTI_NEWLINE_RE, '\n')
    .replace(HORIZONTAL_WS_RE, ' ')
    .trim()
  const scanCap = capScanWindowAtTokenBoundary(
    preNormalized,
    MAX_DRUG_SEARCH_INPUT_SCAN_LENGTH,
  )
  let wasInputCapped = preCap.wasCapped || scanCap.wasCapped
  let working = scanCap.bounded
  if (wasInputCapped) {
    // 掃描窗發生截斷時，額外剔除尾端可能被切剩前半段的空白分隔電話或孤立標籤（如 "... 0912 345"）。
    working = working.replace(CAPPED_TRAILING_PARTIAL_PII_RE, '')
  }

  const reasons: DrugSearchPiiRedactionReason[] = []
  const recordReason = (reason: DrugSearchPiiRedactionReason) => {
    if (!reasons.includes(reason)) {
      reasons.push(reason)
    }
  }

  // 1. 電子郵件
  working = working.replace(EMAIL_RE, () => {
    recordReason('email')
    return REDACTION_SENTINEL
  })

  // 2a. 國民身分證 [12] 與新式外來人口統一證號 [89]（含手誤打錯一碼亦遮蔽，零藥碼碰撞）
  working = working.replace(TW_CITIZEN_OR_NEW_UI_GLOBAL_RE, () => {
    recordReason('tw_national_or_arc_id')
    return REDACTION_SENTINEL
  })

  // 2b. 舊式外僑居留證 [A-Z][A-D]\d{8}（具備明確證號標籤時優先遮蔽；未標註時保護台灣 10 碼健保藥碼）
  working = working.replace(TW_LEGACY_ARC_GLOBAL_RE, (match, offset: number, fullText: string) => {
    const prefixContext = fullText.slice(Math.max(0, offset - 24), offset)
    const hasExplicitIdLabel = EXPLICIT_ID_LABEL_BEFORE_TOKEN_RE.test(prefixContext)
    if (hasExplicitIdLabel) {
      recordReason('labeled_pii')
      return REDACTION_SENTINEL
    }
    if (!isValidTwLegacyArc(match)) {
      return match
    }
    recordReason('tw_national_or_arc_id')
    return REDACTION_SENTINEL
  })

  // 3. 台灣手機、市話（含 +886 國際格式）與印尼看護手機／市話號碼
  for (const phonePattern of [TW_MOBILE_RE, TW_LANDLINE_RE, ID_PHONE_RE]) {
    working = working.replace(phonePattern, () => {
      recordReason('phone')
      return REDACTION_SENTINEL
    })
  }

  // 4. 呼叫端本機已知的照護對象／使用者姓名（線性掃描，依緊湊長度由長到短排序）
  const dedupedNames = new Map<string, { lower: string; isAsciiOnly: boolean }>()
  for (const name of options.knownDisplayNames ?? []) {
    const compact = name.normalize('NFKC').replace(/\s+/g, '')
    if ([...compact].length < MIN_KNOWN_DISPLAY_NAME_LENGTH) continue
    const lower = compact.toLowerCase()
    if (!dedupedNames.has(lower)) {
      dedupedNames.set(lower, {
        lower,
        isAsciiOnly: /^[\x20-\x7E]+$/.test(compact),
      })
    }
  }
  const sortedNames = [...dedupedNames.values()].sort(
    (a, b) => [...b.lower].length - [...a.lower].length,
  )
  for (const entry of sortedNames) {
    const res = redactKnownDisplayNameLinear(working, entry.lower, entry.isAsciiOnly)
    if (res.matched) {
      working = res.output
      recordReason('display_name')
    }
  }

  // 5. 換行獨立標籤列、地址標籤與一般標籤前綴欄位（涵蓋換行結尾、逗號結尾與多詞路名／拉丁姓名）
  working = working.replace(MULTILINE_HEADER_LABELED_FIELD_RE, () => {
    recordReason('labeled_pii')
    return REDACTION_SENTINEL
  })
  working = working.replace(ADDRESS_LABELED_FIELD_RE, () => {
    recordReason('labeled_pii')
    return REDACTION_SENTINEL
  })
  working = working.replace(GENERAL_LABELED_FIELD_RE, () => {
    recordReason('labeled_pii')
    return REDACTION_SENTINEL
  })

  // 將所有 sentinel 與連續空白折疊為單一空白，絕不填入 "[REDACTED]" 字樣以免污染 pg_trgm 與向量語意。
  const collapsed = working.replace(SENTINEL_OR_WS_RE, ' ').trim()

  if (collapsed.length > MAX_DRUG_SEARCH_QUERY_LENGTH) {
    wasInputCapped = true
  }
  if (wasInputCapped) {
    recordReason('truncated')
  }
  const cappedSanitized = sliceWithoutSplittingSurrogate(
    collapsed,
    MAX_DRUG_SEARCH_QUERY_LENGTH,
  ).trim()
  const normalizedQuery = normalizeDrugSearchQuery(cappedSanitized)
  const searchableMatches = normalizedQuery.match(SEARCHABLE_CHAR_RE) ?? []
  const isSearchable =
    [...normalizedQuery].length >= MIN_DRUG_SEARCH_QUERY_LENGTH &&
    searchableMatches.length >= MIN_DRUG_SEARCH_QUERY_LENGTH
  const wasRedacted = reasons.some(reason => reason !== 'truncated')

  return {
    sanitizedQuery: isSearchable ? cappedSanitized : '',
    normalizedQuery: isSearchable ? normalizedQuery : '',
    redactedReasons: reasons,
    wasRedacted,
    wasTruncated: wasInputCapped,
    isSearchable,
  }
}

export function redactDrugSearchQueryPii(
  rawQuery: string,
  options: RedactDrugSearchQueryOptions = {},
): string {
  return inspectDrugSearchQueryPii(rawQuery, options).sanitizedQuery
}
