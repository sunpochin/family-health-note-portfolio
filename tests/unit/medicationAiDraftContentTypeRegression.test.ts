/*
檔案用途：issue #808 迴歸測試——AI 藥單辨識（medication-ai-draft）在 staging／production 曾經可以正常
運作，後來對真實藥單照片（見 issue #808 附圖，亞東紀念醫院 Cefaclor/Cero 250mg 膠囊處方箋）辨識失敗，
回應一律是通用的 502 medication_ai_draft_unavailable（畫面顯示紅字「AI 藥單辨識失敗」）。

根因（已在 MedicationAiDraftSection.tsx／MedicationPhotoOcrSection.tsx 修正）：兩個元件呼叫
`supabase.functions.invoke(...)` 時把自訂 content type 寫成小寫的 'content-type'，但
`@supabase/functions-js` 的 FunctionsClient.invoke() 判斷「呼叫端是否已自訂 content type」用的是
`Object.prototype.hasOwnProperty.call(headers, 'Content-Type')`——區分大小寫。偵測不到就會照它自己
對 Blob body 的預設邏輯，另外塞一個 `Content-Type: application/octet-stream`。JS 物件的
'content-type' 與 'Content-Type' 是兩個不同的 key，兩個標頭都會被送進最終的 fetch()，瀏覽器
Headers 依規範把同名（大小寫不敏感）的標頭合併成 "application/octet-stream, image/webp" 這種
畸形值。Edge Function 端 `rawContentType.startsWith('image/')` 判斷因此失敗，悄悄退回 'image/jpeg'，
但實際位元組其實是瀏覽器用 WebP 編碼的（見 imageCompression.ts 的 detectWebpEncodeSupport，
現代瀏覽器多半支援，是常態不是例外）。mimeType 標錯導致 Gemini inlineData 解碼失敗或行為不可預期。

這條路徑之所以只影響 AI 藥單草稿（Gemini）、沒讓基礎 Vision OCR 一起壞掉：medication-ocr 呼叫的
Google Vision Text Detection 用內容自動偵測圖片格式，不依賴呼叫端宣告的 mimeType，同一個標頭
corruption 對它是無害的。

所在層：tests/unit；用真正的 @supabase/functions-js FunctionsClient（不是 app 內部
`mock.module('../../src/lib/supabase', ...)` 那種簡化過的假 invoke）重現瀏覽器端實際送出的
HTTP 標頭，直接證明「大小寫錯了會壞、大小寫對了就不會」，不能只靠字串比對 mock 掉的參數。
主要關聯：src/features/medication/components/MedicationAiDraftSection.tsx、
src/features/medication/components/MedicationPhotoOcrSection.tsx、
supabase/functions/medication-ai-draft/index.ts 的 mimeType 判斷邏輯、
supabase/functions/medication-ai-draft/medicationAiDraft.ts（issue #808 附圖藥品資訊的草稿驗證）。
*/
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { FunctionsClient } from '@supabase/functions-js'
import { parseGeminiDraftResponse, redactPatientNameFromDraftItems } from '../../supabase/functions/medication-ai-draft/medicationAiDraft.ts'
import { buildMedicationPhotoInvokeOptions } from '../../src/lib/medication/medicationPhotoInvoke'

const aiDraftSource = readFileSync(new URL('../../src/features/medication/components/MedicationAiDraftSection.tsx', import.meta.url), 'utf8')
const ocrSource = readFileSync(new URL('../../src/features/medication/components/MedicationPhotoOcrSection.tsx', import.meta.url), 'utf8')
const invokeHelperSource = readFileSync(new URL('../../src/lib/medication/medicationPhotoInvoke.ts', import.meta.url), 'utf8')

// 照抄 supabase/functions/medication-ai-draft/index.ts 實際的判斷式：不是 image/ 開頭就退回 jpeg。
function resolveMimeType(rawContentType: string | null): string {
  return rawContentType?.startsWith('image/') ? rawContentType : 'image/jpeg'
}

async function captureContentTypeSeenByFunction(headerCase: 'Content-Type' | 'content-type', declaredType: string): Promise<string> {
  let received: Request | null = null
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    // 用真正的 Request 物件走一趟 Fetch 標頭正規化，比對 init.headers 這個純物件更貼近瀏覽器實際行為。
    received = new Request('https://example.supabase.co/functions/v1/medication-ai-draft', init)
    return new Response(JSON.stringify({ patientId: 'p1', items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  const client = new FunctionsClient('https://example.supabase.co/functions/v1', {
    headers: { Authorization: 'Bearer fake-jwt' },
    customFetch: fakeFetch,
  })

  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: declaredType })
  await client.invoke('medication-ai-draft', {
    body: blob,
    headers: { 'x-patient-id': 'p1', [headerCase]: declaredType },
  })

  if (!received) throw new Error('fetch was not called')
  return (received as Request).headers.get('content-type') ?? ''
}

describe('issue #808：medication-ai-draft 上傳的 content type 標頭大小寫', () => {
  test('大小寫錯誤（\'content-type\'）會被 supabase-js 的自動偵測蓋過，讓 Edge Function 收到畸形合併值並誤判成 jpeg', async () => {
    const seenByFunction = await captureContentTypeSeenByFunction('content-type', 'image/webp')
    // 這就是 issue #808 的根因重現：真正送出的照片是 WebP，但因為標頭被兩個大小寫不同的 key
    // 各塞一次值、被瀏覽器合併，Edge Function 完全看不到乾淨的 'image/webp'。
    expect(seenByFunction).not.toBe('image/webp')
    expect(resolveMimeType(seenByFunction)).toBe('image/jpeg')
  })

  test('大小寫正確（\'Content-Type\'）時，Edge Function 收到的宣告格式跟瀏覽器實際編碼的格式一致', async () => {
    const seenByFunctionWebp = await captureContentTypeSeenByFunction('Content-Type', 'image/webp')
    expect(seenByFunctionWebp).toBe('image/webp')
    expect(resolveMimeType(seenByFunctionWebp)).toBe('image/webp')

    const seenByFunctionJpeg = await captureContentTypeSeenByFunction('Content-Type', 'image/jpeg')
    expect(seenByFunctionJpeg).toBe('image/jpeg')
    expect(resolveMimeType(seenByFunctionJpeg)).toBe('image/jpeg')
  })

  // 靜態守門：即使日後有人改了呼叫方式，也擋住最直接的重演方式——把大小寫改回小寫的 'content-type'。
  // 標頭自 #1236 起集中在 buildMedicationPhotoInvokeOptions：守住「兩個元件都經過它」與「它用正確大小寫」兩件事。
  test('兩個呼叫 medication-ai-draft／medication-ocr 的元件都用正確大小寫的 \'Content-Type\'，不是小寫', () => {
    expect(aiDraftSource).toContain("invoke('medication-ai-draft', buildMedicationPhotoInvokeOptions(")
    expect(ocrSource).toContain("invoke('medication-ocr', buildMedicationPhotoInvokeOptions(")
    for (const source of [aiDraftSource, ocrSource]) expect(source).not.toMatch(/'content-type':/)
    expect(invokeHelperSource).toContain("'x-patient-id': patientId, 'Content-Type': contentType")
    expect(invokeHelperSource).not.toMatch(/'x-patient-id':\s*patientId,\s*'content-type':/)
  })

  test('共用的 invoke 選項實際送出時，Function 收到乾淨的宣告格式', async () => {
    // 靜態字串之外再跑一次真的 FunctionsClient：helper 若被改成小寫 key，這裡會收到畸形合併值。
    let received: Request | null = null
    const client = new FunctionsClient('https://example.supabase.co/functions/v1', {
      headers: { Authorization: 'Bearer fake-jwt' },
      customFetch: (async (_url: string, init: RequestInit) => {
        received = new Request('https://example.supabase.co/functions/v1/medication-ai-draft', init)
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch,
    })
    await client.invoke('medication-ai-draft', buildMedicationPhotoInvokeOptions('p1', new Blob([new Uint8Array([1])], { type: 'image/webp' }), 'image/webp'))
    if (!received) throw new Error('fetch was not called')
    expect((received as Request).headers.get('content-type')).toBe('image/webp')
  })
})

// issue #808 附圖是亞東紀念醫院泌尿科的真實處方箋格式（Cefaclor (Cero) 250mg/cap，7 日份，
// 每日 3 餐各 1 次、每次 2 粒，空腹或飯後、隨餐均可）；病人姓名刻意不採用附圖上的真實姓名，
// 改用測試專用假名，避免真實病人可識別資訊進入 git 歷史（比照 CLAUDE.md 的 demo／截圖一律用假資料原則）。
// 這裡鎖定的是「這種真實藥單常見的欄位組合，經過 Gemini 結構化＋去識別化後」不會被既有 sanitize
// 規則誤刪成 null——這條件在調查 #808 時是通過的，跟本檔上面驗證的標頭 bug 是同一個 issue 的
// 另一半，兩者合起來才完整覆蓋這次迴歸調查的範圍。
describe('issue #808 附圖處方箋內容：AI 草稿驗證與去識別化不應誤刪合法欄位', () => {
  const rawGeminiResponse = JSON.stringify({
    items: [
      {
        brandName: '賜福膠囊',
        genericName: 'Cefaclor',
        strengthLabel: '250mg',
        dosageForm: 'capsule',
        doseAmount: 2,
        timesPerDay: 3,
        timingHint: '空腹或飯後、隨餐均可',
        confidence: 'high',
      },
    ],
  })

  test('parseGeminiDraftResponse 保留這張真實藥單常見欄位組合的每一個值，不因值域驗證誤刪', () => {
    const items = parseGeminiDraftResponse(rawGeminiResponse)
    expect(items).toEqual([
      {
        brandName: '賜福膠囊',
        genericName: 'Cefaclor',
        strengthLabel: '250mg',
        dosageForm: 'capsule',
        doseAmount: 2,
        timesPerDay: 3,
        timingHint: '空腹或飯後、隨餐均可',
        confidence: 'high',
      },
    ])
  })

  test('姓名去識別化只清掉含病人姓名的欄位，藥品資訊欄位不受影響', () => {
    const items = parseGeminiDraftResponse(rawGeminiResponse)
    const redacted = redactPatientNameFromDraftItems(items, '測試假名')
    expect(redacted).toEqual(items)
  })
})
