/*
檔案用途：AI 藥袋草稿的純邏輯（組 Gemini 請求、呼叫、驗證回應、姓名去識別化），刻意不 import
任何 Deno 專屬 API 或環境變數，讓 `bun test` 能在一般 Node/Bun 環境直接測試。
所在層：supabase/functions/medication-ai-draft 純函式層；index.ts 負責串接 Deno/HTTP/Supabase。
主要關聯：index.ts 呼叫本檔的 callGeminiGenerateContent、parseGeminiDraftResponse、
redactPatientNameFromDraftItems；tests/unit/medicationAiDraft.test.ts 直接測試本檔匯出的函式；
劑型值域對齊 src/features/medication/hooks/useMedicationAdminForm.ts 的 DOSAGE_FORM_LABELS／DOSE_STEP。
*/

export type DosageForm = 'tablet' | 'capsule' | 'liquid' | 'powder' | 'eye_drop' | 'eye_ointment' | 'topical'
export type DraftConfidence = 'high' | 'low'

export interface MedicationDraftItem {
  brandName: string | null
  genericName: string | null
  strengthLabel: string | null
  dosageForm: DosageForm | null
  doseAmount: number | null
  timesPerDay: number | null
  timingHint: string | null
  confidence: DraftConfidence
}

const VALID_DOSAGE_FORMS: DosageForm[] = ['tablet', 'capsule', 'liquid', 'powder', 'eye_drop', 'eye_ointment', 'topical']

// 為什麼預設模型寫在程式碼而非強制讀 secret：模型 ID 不是機密，放進 Supabase Secrets 只看得到
// SHA256 摘要、事後無法確認線上實際跑哪一版；改以程式碼常數為單一來源，仍保留 GEMINI_MODEL
// 環境變數作緊急熱切換覆寫（#1436）。
// 為什麼從 gemini-4-hydrogen 切換為 gemini-3.5-flash-lite（#1513／#1533）：在 32 題合成 Golden Dataset
// 搭配下方 responseSchema 欄位級 description 實測，兩次連續驗證皆達成 Fatal 0%、PII 0%、Abstain 100%、
// Dose 100%、Form 100%、Major 6.25%–12.50%、0 thinking tokens、總 token 降 59.4% 且 p50 快 4.8 倍；
// 若線上遇到極端個案需要退回前版，仍可透過 GEMINI_MODEL=gemini-4-hydrogen 即時熱切換。
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite'

// 為什麼設 45 秒上限：Supabase Edge Function 牆鐘上限約 150 秒；上游若無回應卻不設 timeout，
// 平台會直接切斷並回 503（Content-Length: 0、無日誌），讓呼叫端乾等兩分半（#1436）。
export const GEMINI_TIMEOUT_MS = 45_000

// 為什麼是 0.5～9、且必須是 0.5 的倍數：對齊 useMedicationAdminForm 的 DOSE_STEP=0.5 與表單
// 上下限，不是這個範圍或不是這個級距的值，前端 <input type="number" step="0.5"> 本來就選不出來，
// 硬塞進去只會顯示一個照護者調不出來、看起來卻很精確的假劑量。
const MIN_DOSE_AMOUNT = 0.5
const MAX_DOSE_AMOUNT = 9
const DOSE_STEP = 0.5

// timesPerDay 沒有既有表單值域可對齊，這裡抓一個寬鬆上限，純粹是防止模型幻覺出一個三位數的
// 離譜次數，不是產品規格書上的既有邊界。
const MAX_TIMES_PER_DAY = 10

// 自由文字欄位（品名、劑量標示、服藥時機原文）的長度上限，防止模型把整段說明文字塞進單一欄位。
const MAX_FREEFORM_LENGTH = 120

// 藥袋照片實務上不會有幾十種藥品，這裡擋一個寬鬆上限純粹是防止模型幻覺出過量項目讓前端
// 渲染異常，不是產品規格。
const MAX_DRAFT_ITEMS = 20

// Gemini 的 responseSchema 用 OpenAPI 子集描述型別，字串要大寫（OBJECT/ARRAY/STRING/...）——
// 這是官方 REST 介面既定的格式，不是本專案自創的命名慣例。
// 為什麼把欄位抽取值域邊界放進 schema 的 description 而非繼續加長下面的 Prompt（#1533）：
// 實測發現對輕量模型在長段 Prompt 堆疊負向限制會造成跨欄位干擾（藥名與強度規格互相污染），
// 改將規則直接綁定在各 JSON key 的 description 上，可在解碼階段精準對位且不增加計費 prompt tokens。
export const GEMINI_DRAFT_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          brandName: {
            type: 'STRING',
            nullable: true,
            description: '藥袋上的主要藥品商品名（保留完整拼字，不含診所名稱、劑量濃度容量或劑型用途詞如口服錠、膠囊、眼藥水、眼藥膏、乳膏、粉劑、Tablet、Tetes Mata）；未另標學名時藥名留在此欄',
          },
          genericName: {
            type: 'STRING',
            nullable: true,
            description: '藥袋明確標示的有效成分或學名；若未另外標示請填 null，勿將主要藥名移至此欄',
          },
          strengthLabel: {
            type: 'STRING',
            nullable: true,
            description: '藥袋印刷的完整濃度與容量規格（如 5mg、1% 15g、500mg/cap），不含 /瓶、/盒 等包裝單位',
          },
          dosageForm: { type: 'STRING', nullable: true, enum: VALID_DOSAGE_FORMS },
          doseAmount: { type: 'NUMBER', nullable: true },
          timesPerDay: { type: 'INTEGER', nullable: true },
          timingHint: {
            type: 'STRING',
            nullable: true,
            description: '藥袋原文的用藥時機、用法與給藥部位（如飯前、飯後、睡前、左眼、右眼、雙眼、下眼瞼內側、患部皮膚），勿省略給藥部位或給藥方式',
          },
          confidence: { type: 'STRING', enum: ['high', 'low'] },
        },
        required: ['confidence'],
      },
    },
  },
  required: ['items'],
} as const

// 給模型的指令，刻意用中文為主（台灣藥袋多半是中文／印尼文混排）。「不要輸出姓名」只是
// 多一層防線，不能取代下面的 redactPatientNameFromDraftItems——模型仍可能忽略指令，
// 回傳前一律要再過濾一次；這件事也不能反過來被誤讀成「先去識別化才送出」，
// 整張照片是先送給 Gemini，過濾只發生在拿到結果之後（見 index.ts 與規劃文件 §2）。
export function buildGeminiDraftPrompt(): string {
  return [
    '你是藥袋辨識助手。請閱讀這張藥袋或藥品標籤照片，盡可能列出每一種藥品的資訊。',
    '只能根據照片上實際印刷或手寫的文字回答，看不清楚或不確定的欄位請填 null，不要用常識猜測或編造數值。',
    '劑量欄位請填「一次吃幾顆/幾毫升」的數字，不要填總量或一天的總劑量。',
    '眼藥水使用 eye_drop，皮膚外用藥使用 topical，不可當作口服藥錠。眼藥水只在照片明載每次滴數時填 doseAmount；外用藥塗抹量無明確對應數字時填 null，不自行換算克數或塗抹次數。',
    '眼用藥膏或眼用凝膠使用 eye_ointment，不可辨識成皮膚用藥或眼藥水滴數。',
    '絕對不要在任何欄位中輸出病人姓名、病歷號或其他可識別特定病人身分的文字。',
    '輸出必須符合提供的 JSON schema，不要加入 schema 以外的欄位或任何說明文字。',
  ].join('\n')
}

export function buildGeminiRequestBody(imageBytes: Uint8Array, mimeType: string): Record<string, unknown> {
  return {
    contents: [
      {
        role: 'user',
        parts: [
          { text: buildGeminiDraftPrompt() },
          { inlineData: { mimeType, data: uint8ArrayToBase64(imageBytes) } },
        ],
      },
    ],
    generationConfig: {
      // temperature 0：這是結構化資料擷取，不是創作，降低模型自行「補完」看不清楚欄位的機率。
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: GEMINI_DRAFT_RESPONSE_SCHEMA,
    },
  }
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> }
    finishReason?: string
  }>
  promptFeedback?: { blockReason?: string }
}

// 為什麼用純 REST fetch 而非官方 SDK：比照 medicationOcr.ts 的 callVisionTextDetection 既有慣例——
// 這個檔案要同時給 Deno Edge Function 與 bun test 執行，REST 介面依賴面最小，
// 也不用煩惱官方 Node SDK 在 Deno 執行環境下是否相容。
export async function callGeminiGenerateContent(
  imageBytes: Uint8Array,
  mimeType: string,
  apiKey: string,
  model: string = DEFAULT_GEMINI_MODEL,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = GEMINI_TIMEOUT_MS,
): Promise<string> {
  const response = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(buildGeminiRequestBody(imageBytes, mimeType)),
      signal: AbortSignal.timeout(timeoutMs),
    },
  )
  if (!response.ok) throw new Error(`Gemini API request failed with status ${response.status}`)
  const payload = (await response.json()) as GeminiGenerateContentResponse
  if (payload.promptFeedback?.blockReason) {
    throw new Error(`Gemini blocked the request: ${payload.promptFeedback.blockReason}`)
  }
  const text = payload.candidates?.[0]?.content?.parts?.[0]?.text
  if (!text) throw new Error('Gemini API returned no content')
  return text
}

// 失敗原因代碼白名單：日誌只能記這裡回傳的固定代碼，絕不能記例外訊息本身。
// 為什麼不能直接記 message：catch 涵蓋 fetch、response.json()、Supabase 與 Gemini 回應解析，
// 例如 Gemini 回了壞掉的 JSON 時，SyntaxError 的訊息會夾帶一小段回應內容，裡面可能有模型寫出的藥名或病人文字，
// 截短不等於去識別化（Codex review on #1255；docs/architecture/ai-boundaries.md 限定 Function log 只記筆數與 stage）。
// 這裡只從訊息「抽出」狀態碼與 Google 公布的 blockReason 列舉值，其餘一律歸到固定代碼。
const STATIC_FAILURE_REASONS: Record<string, string> = {
  'Gemini API returned no content': 'gemini_no_content',
  'Unable to read paid feature suspensions': 'entitlement_suspension_read_failed',
  'Unable to read household premium': 'entitlement_household_read_failed',
  'Unable to read medication AI draft entitlement': 'entitlement_legacy_read_failed',
  'Unable to record medication AI draft call attempt': 'quota_log_insert_failed',
  'Unable to read patient display name for redaction': 'patient_name_read_failed',
  'Supabase service role credentials are unavailable': 'service_role_unavailable',
}

export function classifyDraftFailureReason(cause: unknown): string {
  // AbortSignal.timeout 在 Deno/Bun 會拋出 name === 'TimeoutError' 的 DOMException；
  // 先於 Error 檢查，避免不同執行期 DOMException 與 Error 繼承差異導致漏判成 unknown。
  if (cause && typeof cause === 'object' && 'name' in cause && (cause as { name?: unknown }).name === 'TimeoutError') {
    return 'gemini_timeout'
  }
  if (!(cause instanceof Error)) return 'unknown'
  const known = STATIC_FAILURE_REASONS[cause.message]
  if (known) return known
  const status = /^Gemini API request failed with status (\d{3})$/.exec(cause.message)
  if (status) return `gemini_http_${status[1]}`
  const blocked = /^Gemini blocked the request: ([A-Z_]{1,40})$/.exec(cause.message)
  if (blocked) return `gemini_blocked_${blocked[1].toLowerCase()}`
  // 只看例外類型、不看訊息：這兩類的訊息最可能夾帶外部內容（回應片段、網址）。
  if (cause instanceof SyntaxError) return 'invalid_json'
  if (cause instanceof TypeError) return 'network_or_type_error'
  return 'unknown'
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  // 為什麼用 btoa 而非 Buffer：沿用 medicationOcr.ts 的既有理由——btoa/atob 是 Deno 與 bun 兩邊
  // 都內建的 Web API，Buffer 在部分 Deno 情境下不保證存在。
  return btoa(binary)
}

// ---------------------------------------------------------------------------
// 回應驗證：模型輸出一律當成不可信輸入，逐欄位驗證型別與值域，型別不對就把「那個欄位」
// 設為 null，而不是整張草稿都丟掉——其他欄位可能仍然是照護者省得下的力氣。
// ---------------------------------------------------------------------------

function sanitizeString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > MAX_FREEFORM_LENGTH ? trimmed.slice(0, MAX_FREEFORM_LENGTH) : trimmed
}

function sanitizeDosageForm(value: unknown): DosageForm | null {
  return typeof value === 'string' && (VALID_DOSAGE_FORMS as string[]).includes(value) ? (value as DosageForm) : null
}

// 為什麼不做「超出範圍就夾到邊界值」：那會讓照護者看到一個像是精準辨識、實際上是我們自己
// 編出來的劑量（例如模型回傳 15，夾成 9，照護者會以為藥袋真的寫著 9 顆）。超出範圍、
// 型別不對，或不是 0.5 的倍數（表單 step），一律回 null，讓照護者自己看著藥袋填，
// 比一個錯的但看起來合理的數字安全。
function sanitizeDoseAmount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < MIN_DOSE_AMOUNT || value > MAX_DOSE_AMOUNT) return null
  const steps = value / DOSE_STEP
  if (Math.abs(steps - Math.round(steps)) > 1e-6) return null
  return value
}

function sanitizeTimesPerDay(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) return null
  if (value < 1 || value > MAX_TIMES_PER_DAY) return null
  return value
}

// confidence 是非 nullable 欄位，型別不對時沒有「留空」這個選項可用，預設回 'low'
// 而不是拋錯整筆——'low' 是比較保守（要求照護者更謹慎覆核）的方向，不是憑空造高信心。
function sanitizeConfidence(value: unknown): DraftConfidence {
  return value === 'high' ? 'high' : 'low'
}

function sanitizeDraftItem(raw: unknown): MedicationDraftItem | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  return {
    brandName: sanitizeString(record.brandName),
    genericName: sanitizeString(record.genericName),
    strengthLabel: sanitizeString(record.strengthLabel),
    dosageForm: sanitizeDosageForm(record.dosageForm),
    doseAmount: sanitizeDoseAmount(record.doseAmount),
    timesPerDay: sanitizeTimesPerDay(record.timesPerDay),
    timingHint: sanitizeString(record.timingHint),
    confidence: sanitizeConfidence(record.confidence),
  }
}

// 為什麼要兼容「裸陣列」：雖然 responseSchema 已經要求 `{ items: [...] }` 的外層物件，
// 模型偶爾仍會忽略 schema 直接回傳陣列本身，這裡多接受一種常見誤差；實際欄位驗證
// 仍全部由 sanitizeDraftItem 負責，不是放寬驗證。
function extractRawItemsArray(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed
  if (typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as Record<string, unknown>).items)) {
    return (parsed as Record<string, unknown>).items as unknown[]
  }
  return []
}

// 為什麼「JSON 解析失敗」與「解析出空陣列」都回傳 `[]`、不拋例外：呼叫端（index.ts）仍要能
// 用 200 回傳一個空 items 陣列——模型看不出任何藥品，或回應格式意外跑掉，都不代表這次
// Gemini 呼叫本身失敗（quota 已經合理地消耗掉了一次），不需要因此讓整個 request 502。
export function parseGeminiDraftResponse(rawText: string): MedicationDraftItem[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return []
  }
  const rawItems = extractRawItemsArray(parsed)
  return rawItems
    .slice(0, MAX_DRAFT_ITEMS)
    .map(sanitizeDraftItem)
    .filter((item): item is MedicationDraftItem => item !== null)
}

// ---------------------------------------------------------------------------
// 姓名去識別化：逐欄位比對並個別清成 null，不是整個項目捨棄——劑量、劑型、次數等欄位
// 跟姓名無關，不該因為同一筆藥品的品名欄位含姓名就把整筆藥品資訊都丟掉。
// 邏輯比照 medicationOcr.ts 的 redactPatientNameLines：逐一比對、忽略大小寫與空白。
// ---------------------------------------------------------------------------

function normalizeForMatch(value: string): string {
  return value.replace(/\s+/g, '').toLowerCase()
}

export function redactPatientNameFromDraftItems(
  items: MedicationDraftItem[],
  patientDisplayName: string,
): MedicationDraftItem[] {
  const normalizedName = normalizeForMatch(patientDisplayName)
  if (!normalizedName) return items
  const redact = (value: string | null): string | null =>
    value !== null && normalizeForMatch(value).includes(normalizedName) ? null : value
  return items.map(item => ({
    ...item,
    brandName: redact(item.brandName),
    genericName: redact(item.genericName),
    strengthLabel: redact(item.strengthLabel),
    timingHint: redact(item.timingHint),
  }))
}
