/*
檔案用途：測試 AI 藥袋草稿純邏輯——組 Gemini 請求、呼叫回應解析、劑量／劑型值域驗證、姓名去識別化。
所在層：tests/unit；直接匯入不含 Deno 專屬 import 的 medicationAiDraft.ts，不執行 Edge Function 本體。
主要關聯：supabase/functions/medication-ai-draft/medicationAiDraft.ts。
*/
import { describe, expect, test } from 'bun:test'
import {
  buildGeminiRequestBody,
  callGeminiGenerateContent,
  classifyDraftFailureReason,
  DEFAULT_GEMINI_MODEL,
  GEMINI_TIMEOUT_MS,
  parseGeminiDraftResponse,
  redactPatientNameFromDraftItems,
  type MedicationDraftItem,
} from '../../supabase/functions/medication-ai-draft/medicationAiDraft.ts'

describe('buildGeminiRequestBody', () => {
  test('eye and skin routes are present in the schema and never require guessing an ointment amount', () => {
    const body = buildGeminiRequestBody(new Uint8Array([1]), 'image/jpeg')
    const encoded = JSON.stringify(body)
    expect(encoded).toContain('eye_drop')
    expect(encoded).toContain('topical')
    expect(encoded).toContain('不自行換算克數')
  })
  test('把照片與提示詞包進 inlineData，並要求 JSON schema 結構化輸出', () => {
    const body = buildGeminiRequestBody(new Uint8Array([1, 2, 3]), 'image/jpeg')
    const contents = body.contents as Array<{ parts: Array<Record<string, unknown>> }>
    const inlineData = contents[0].parts[1].inlineData as { mimeType: string; data: string }
    expect(inlineData.mimeType).toBe('image/jpeg')
    expect(inlineData.data.length).toBeGreaterThan(0)
    const generationConfig = body.generationConfig as Record<string, unknown>
    expect(generationConfig.responseMimeType).toBe('application/json')
    expect(generationConfig.responseSchema).toBeDefined()
    const itemProps = (generationConfig.responseSchema as {
      properties: { items: { items: { properties: Record<string, { description?: string }> } } }
    }).properties.items.items.properties
    // 確保核心欄位的抽取邊界描述仍綁在 responseSchema 上，不因日後重構而被悄悄移除。
    for (const key of ['brandName', 'genericName', 'strengthLabel', 'timingHint']) {
      expect(typeof itemProps[key].description).toBe('string')
      expect(itemProps[key].description!.length).toBeGreaterThan(0)
    }
  })
})

describe('callGeminiGenerateContent', () => {
  test('把 candidates[0].content.parts[0].text 當成原始回應文字回傳', async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"items":[]}' }] } }],
    }), { status: 200 })) as unknown as typeof fetch
    const text = await callGeminiGenerateContent(new Uint8Array([1]), 'image/jpeg', 'fake-key', 'gemini-3.5-flash-lite', fakeFetch)
    expect(text).toBe('{"items":[]}')
  })

  test('promptFeedback.blockReason 存在時拋出例外，讓呼叫端能標記這次嘗試失敗', async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({
      promptFeedback: { blockReason: 'SAFETY' },
    }), { status: 200 })) as unknown as typeof fetch
    await expect(
      callGeminiGenerateContent(new Uint8Array([1]), 'image/jpeg', 'fake-key', 'gemini-3.5-flash-lite', fakeFetch),
    ).rejects.toThrow('SAFETY')
  })

  test('HTTP 狀態非 2xx 時拋出例外', async () => {
    const fakeFetch = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch
    await expect(
      callGeminiGenerateContent(new Uint8Array([1]), 'image/jpeg', 'fake-key', 'gemini-3.5-flash-lite', fakeFetch),
    ).rejects.toThrow('status 500')
  })

  test('回應沒有任何文字內容時拋出例外', async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ candidates: [{}] }), { status: 200 })) as unknown as typeof fetch
    await expect(
      callGeminiGenerateContent(new Uint8Array([1]), 'image/jpeg', 'fake-key', 'gemini-3.5-flash-lite', fakeFetch),
    ).rejects.toThrow('no content')
  })

  test('預設模型為 gemini-3.5-flash-lite，timeout 在合理區間（<= 60s），且呼叫 fetch 時會帶上 AbortSignal timeout', async () => {
    expect(DEFAULT_GEMINI_MODEL).toBe('gemini-3.5-flash-lite')
    expect(GEMINI_TIMEOUT_MS).toBeGreaterThan(0)
    expect(GEMINI_TIMEOUT_MS).toBeLessThanOrEqual(60_000)
    let capturedUrl = ''
    let capturedSignal: AbortSignal | undefined
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url)
      capturedSignal = init?.signal ?? undefined
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"items":[]}' }] } }],
      }), { status: 200 })
    }) as unknown as typeof fetch
    await callGeminiGenerateContent(new Uint8Array([1]), 'image/jpeg', 'fake-key', undefined, fakeFetch, 1234)
    expect(capturedUrl).toContain('/models/gemini-3.5-flash-lite:generateContent')
    expect(capturedSignal).toBeInstanceOf(AbortSignal)
  })

  test('TimeoutError 會被分類為 gemini_timeout', () => {
    expect(classifyDraftFailureReason(new DOMException('timed out', 'TimeoutError'))).toBe('gemini_timeout')
  })
})

describe('parseGeminiDraftResponse', () => {
  test('合法回應：解析出每個欄位並保留原始標示字串', () => {
    const raw = JSON.stringify({
      items: [{
        brandName: '心康錠',
        genericName: 'Amlodipine',
        strengthLabel: '5 mg',
        dosageForm: 'tablet',
        doseAmount: 1,
        timesPerDay: 2,
        timingHint: '飯後',
        confidence: 'high',
      }],
    })
    const items = parseGeminiDraftResponse(raw)
    expect(items).toEqual([{
      brandName: '心康錠',
      genericName: 'Amlodipine',
      strengthLabel: '5 mg',
      dosageForm: 'tablet',
      doseAmount: 1,
      timesPerDay: 2,
      timingHint: '飯後',
      confidence: 'high',
    }])
  })

  test('非 JSON 內容回傳空陣列，不拋出例外', () => {
    expect(parseGeminiDraftResponse('不是 JSON')).toEqual([])
  })

  test('相容裸陣列（沒有外層 items 物件）', () => {
    const raw = JSON.stringify([{ confidence: 'low' }])
    expect(parseGeminiDraftResponse(raw)).toHaveLength(1)
  })

  test('缺欄位或型別錯誤：只把那個欄位變成 null，不丟掉整筆藥品', () => {
    const raw = JSON.stringify({
      items: [{ brandName: 123, dosageForm: 'syrup', doseAmount: '1', confidence: 'maybe' }],
    })
    const [item] = parseGeminiDraftResponse(raw)
    expect(item.brandName).toBeNull()
    expect(item.dosageForm).toBeNull()
    expect(item.doseAmount).toBeNull()
    expect(item.confidence).toBe('low')
  })

  test('劑量超出 0.5～9 範圍一律回 null，絕不夾到邊界值', () => {
    const raw = JSON.stringify({ items: [{ doseAmount: 15, confidence: 'low' }, { doseAmount: 0, confidence: 'low' }] })
    const items = parseGeminiDraftResponse(raw)
    expect(items[0].doseAmount).toBeNull()
    expect(items[1].doseAmount).toBeNull()
  })

  test('劑量不是 0.5 的倍數時回 null（對齊表單 step）', () => {
    const raw = JSON.stringify({ items: [{ doseAmount: 1.3, confidence: 'low' }] })
    expect(parseGeminiDraftResponse(raw)[0].doseAmount).toBeNull()
  })

  test('劑量在範圍內且是 0.5 的倍數時保留原值', () => {
    const raw = JSON.stringify({ items: [{ doseAmount: 1.5, confidence: 'low' }] })
    expect(parseGeminiDraftResponse(raw)[0].doseAmount).toBe(1.5)
  })

  test('timesPerDay 非整數或超出上限時回 null', () => {
    const raw = JSON.stringify({ items: [{ timesPerDay: 2.5, confidence: 'low' }, { timesPerDay: 99, confidence: 'low' }] })
    const items = parseGeminiDraftResponse(raw)
    expect(items[0].timesPerDay).toBeNull()
    expect(items[1].timesPerDay).toBeNull()
  })

  test('空字串欄位視同缺值，回 null', () => {
    const raw = JSON.stringify({ items: [{ brandName: '   ', confidence: 'low' }] })
    expect(parseGeminiDraftResponse(raw)[0].brandName).toBeNull()
  })

  test('項目數量超過上限時只取前 20 筆', () => {
    const items = Array.from({ length: 30 }, () => ({ confidence: 'low' }))
    const raw = JSON.stringify({ items })
    expect(parseGeminiDraftResponse(raw)).toHaveLength(20)
  })
})

describe('redactPatientNameFromDraftItems', () => {
  const baseItem: MedicationDraftItem = {
    brandName: '心康錠 王小明',
    genericName: null,
    strengthLabel: null,
    dosageForm: 'tablet',
    doseAmount: 1,
    timesPerDay: 2,
    timingHint: '病患王小明 飯後',
    confidence: 'high',
  }

  test('含病人姓名的欄位被清成 null，其他欄位（劑量、劑型、次數）保留', () => {
    const [item] = redactPatientNameFromDraftItems([baseItem], '王小明')
    expect(item.brandName).toBeNull()
    expect(item.timingHint).toBeNull()
    expect(item.dosageForm).toBe('tablet')
    expect(item.doseAmount).toBe(1)
    expect(item.timesPerDay).toBe(2)
    expect(item.confidence).toBe('high')
  })

  test('忽略大小寫與空白差異', () => {
    const item: MedicationDraftItem = { ...baseItem, brandName: 'Patient: John Doe', timingHint: null }
    const [redacted] = redactPatientNameFromDraftItems([item], 'john  doe')
    expect(redacted.brandName).toBeNull()
  })

  test('病人姓名為空字串時原樣回傳，不誤刪任何欄位', () => {
    const [item] = redactPatientNameFromDraftItems([baseItem], '')
    expect(item).toEqual(baseItem)
  })

  test('沒有任何欄位命中姓名時保留全部內容', () => {
    const item: MedicationDraftItem = { ...baseItem, brandName: '阿斯匹靈', timingHint: '睡前' }
    const [redacted] = redactPatientNameFromDraftItems([item], '陳大文')
    expect(redacted).toEqual(item)
  })
})

describe('classifyDraftFailureReason', () => {
  test('Gemini 的 HTTP 狀態碼與 blockReason 轉成固定代碼', () => {
    expect(classifyDraftFailureReason(new Error('Gemini API request failed with status 404'))).toBe('gemini_http_404')
    expect(classifyDraftFailureReason(new Error('Gemini blocked the request: PROHIBITED_CONTENT'))).toBe('gemini_blocked_prohibited_content')
    expect(classifyDraftFailureReason(new Error('Gemini API returned no content'))).toBe('gemini_no_content')
  })

  test('固定訊息的內部錯誤轉成固定代碼', () => {
    expect(classifyDraftFailureReason(new Error('Unable to record medication AI draft call attempt'))).toBe('quota_log_insert_failed')
    expect(classifyDraftFailureReason(new Error('Unable to read patient display name for redaction'))).toBe('patient_name_read_failed')
  })

  test('例外訊息夾帶的外部內容絕不會出現在代碼裡（壞掉的 JSON、網路錯誤、未知錯誤）', () => {
    const leakyJson = (() => {
      try {
        JSON.parse('{"items":[{"brandName":"陳大文的降血壓藥" oops')
      } catch (error) {
        return error
      }
      return new Error('unreachable')
    })()
    expect(classifyDraftFailureReason(leakyJson)).toBe('invalid_json')
    expect(classifyDraftFailureReason(new TypeError('error sending request for url (https://example.test/陳大文)'))).toBe('network_or_type_error')
    expect(classifyDraftFailureReason(new Error('陳大文 Amlodipine 5mg'))).toBe('unknown')
    expect(classifyDraftFailureReason('plain string 陳大文')).toBe('unknown')
    // 狀態碼與 blockReason 的格式不符時（可能被塞進其他內容）不能原樣帶出。
    expect(classifyDraftFailureReason(new Error('Gemini API request failed with status 404 陳大文'))).toBe('unknown')
    expect(classifyDraftFailureReason(new Error('Gemini blocked the request: bad value 陳大文'))).toBe('unknown')
  })
})
