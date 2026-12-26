/*
檔案用途：驗證 AI 藥袋草稿卡片（issue #664）的病人綁定三道防線、三語文案、低信心與 null 欄位視覺區別，
以及套用草稿只呼叫 onApplyDraft、不觸發任何 Supabase 寫入。病人綁定是本批最高優先的健康安全要求，
覆蓋：發出請求後切換病人使遲到回應不套用、草稿顯示中切換病人會清空草稿、回應 patientId 不符會整份丟棄。
所在層：tests/unit；以最小 hook 執行環境呼叫元件函式，不啟動瀏覽器；mock supabase.functions.invoke，
並比照 careEventPhotos.test.ts 的既有做法，用假的全域 document.createElement／createImageBitmap
讓真正的 prepareSingleCompressedImage 可以在 bun test 環境完整跑完——不 mock lib/careEventPhotos
整個模組，因為 bun 的 mock.module 是整個測試程序共用的，會讓同程序內其他直接測試該模組真實實作的
測試檔（例如 careEventPhotos.test.ts）被互相污染。
主要關聯：src/features/medication/components/MedicationAiDraftSection.tsx、src/lib/medication/medicationAiDraft.ts。
*/
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import { fire, findAll, findButton, textContent } from './helpers/elementTree'
import { Icon } from '../../src/components/ui/Icon'

installReactHookHarness()

type InvokeResult = { data?: unknown; error?: unknown }
let invokeImpl: (patientId: string, signal?: AbortSignal) => Promise<InvokeResult> = async patientId => ({ data: { patientId, items: [] }, error: null })
const invokeCalls: string[] = []
const invokeSignals: Array<AbortSignal | undefined> = []

mock.module('../../src/lib/supabase', () => ({
  supabase: {
    functions: {
      invoke: (name: string, options: { headers?: Record<string, string>; signal?: AbortSignal }) => {
        invokeCalls.push(name)
        invokeSignals.push(options.signal)
        return invokeImpl(options.headers?.['x-patient-id'] ?? '', options.signal)
      },
    },
  },
}))

// 同理保留 demoStorage 的其餘原始匯出：這個模組被許多測試檔（例如 *PagesRender.test.ts）直接測試
// 真實的 demo adapter 實作，只覆寫這裡真正需要控制的 isDemoMode。
let demoMode = false
const actualDemoStorage = await import('../../src/lib/demoStorage')
mock.module('../../src/lib/demoStorage', () => ({
  ...actualDemoStorage,
  isDemoMode: () => demoMode,
}))

const { MedicationAiDraftSection, DEMO_SCRIPTED_DRAFT_DELAY_MS, DRAFT_PHOTO_MAX_DIMENSION } = await import('../../src/features/medication/components/MedicationAiDraftSection')

const LOCALE_CONTEXT_VALUE = { locale: 'zh' as const, setLocale: () => {} }
const fakeFile = new File(['abc'], 'bag.jpg', { type: 'image/jpeg' })
const flush = () => new Promise(resolve => setTimeout(resolve, 0))
// 展示模式的劇本結果會晚一小段固定延遲才出現（見元件內的 DEMO_SCRIPTED_DRAFT_DELAY_MS 註解），
// 測試要真的等過這段延遲，不能只 flush 一個 macrotask，否則永遠斷言在「辨識中」畫面。
const flushDemoScriptDelay = () => new Promise(resolve => setTimeout(resolve, DEMO_SCRIPTED_DRAFT_DELAY_MS + 20))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

function fileInput(tree: unknown) {
  const inputs = findAll(tree, el => el.type === 'input' && el.props.type === 'file')
  if (!inputs[0]) throw new Error('file input not found')
  return inputs[0]
}

// 選擇照片（相簿）按鈕對應的第二個 file input：跟拍照那個唯一的差別是沒有 capture 屬性。
function libraryFileInput(tree: unknown) {
  const inputs = findAll(tree, el => el.type === 'input' && el.props.type === 'file')
  if (!inputs[1]) throw new Error('library file input not found')
  return inputs[1]
}

// 照抄 tests/unit/careEventPhotos.test.ts 的假瀏覽器 Canvas／Image API 寫法，讓真正的
// prepareSingleCompressedImage（含 decodeImage、renderCompressedImage）能在 bun test 環境完整跑完，
// 而不必 mock 掉整個模組。
const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
const previousCreateImageBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap')

beforeEach(() => {
  invokeCalls.length = 0
  invokeSignals.length = 0
  demoMode = false
  invokeImpl = async patientId => ({ data: { patientId, items: [] }, error: null })
  Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: async () => ({ width: 900, height: 600, close() {} }) })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => {
        const canvas = {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage() {} }),
          toBlob: (callback: (blob: Blob | null) => void, type: string) => callback(new Blob([new Uint8Array(Math.max(1, canvas.width * canvas.height))], { type })),
        }
        return canvas
      },
    },
  })
})

afterEach(() => {
  if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument)
  else Reflect.deleteProperty(globalThis, 'document')
  if (previousCreateImageBitmap) Object.defineProperty(globalThis, 'createImageBitmap', previousCreateImageBitmap)
  else Reflect.deleteProperty(globalThis, 'createImageBitmap')
})

describe('demo mode（展示模式：固定劇本，不呼叫真正的 Function）', () => {
  test('選照片後顯示固定的示範草稿，完全不呼叫 Supabase Function', async () => {
    demoMode = true
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flushDemoScriptDelay()
    const rendered = textContent(view.current)
    expect(rendered).toContain('Concor')
    expect(rendered).toContain('Exforge')
    expect(rendered).toContain('低信心辨識，請格外仔細核對')
    // 展示模式選了任何照片都完全不打網路請求——不只是「這次剛好沒打」，是整條路徑都不會呼叫 invoke。
    expect(invokeCalls).toEqual([])
    view.unmount()
  })

  test('常駐顯示「示範結果」標籤，不是只在有草稿時才出現，因為訪客可能跳過導覽直接點進這張卡', async () => {
    demoMode = true
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    // 還沒選照片、草稿是空的，標籤也該已經在畫面上。
    expect(textContent(view.current)).toContain('示範結果，未實際呼叫 AI')
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flushDemoScriptDelay()
    expect(textContent(view.current)).toContain('示範結果，未實際呼叫 AI')
    view.unmount()
  })

  test('非展示模式完全不顯示示範結果標籤', () => {
    demoMode = false
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    expect(textContent(view.current)).not.toContain('示範結果，未實際呼叫 AI')
    view.unmount()
  })

  test('展示模式的草稿一樣可以套用到表單，只呼叫 onApplyDraft，不寫入任何地方', async () => {
    demoMode = true
    const applied: unknown[] = []
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: item => applied.push(item) }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flushDemoScriptDelay()
    view.act(() => fire(findButton(view.current, '套用到新增用藥表單'), 'onClick'))
    expect(applied).toHaveLength(1)
    expect((applied[0] as { brandName: string }).brandName).toBe('Concor')
    view.unmount()
  })

  test('展示模式切換病人時，還沒顯示的劇本結果不會套到新病人畫面上', async () => {
    demoMode = true
    let patientId = 'patient-1'
    const view = renderHook(() => MedicationAiDraftSection({ patientId, onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    patientId = 'patient-2'
    view.rerender()
    await flushDemoScriptDelay()
    expect(textContent(view.current)).not.toContain('Concor')
    view.unmount()
  })
})

describe('三語文案', () => {
  test.each([
    ['zh', 'AI 拍藥袋辨識'],
    ['id', 'Pindai resep dengan AI'],
    ['en', 'Scan prescription with AI'],
  ])('%s locale 的拍照按鈕文案完整', (locale, label) => {
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: { locale, setLocale: () => {} } })
    expect(findButton(view.current, label)).toBeDefined()
    view.unmount()
  })

  // 按鈕上的 📷／🖼️ 改成 <Icon>（issue #1150）：文字比對看不到 SVG，所以另外鎖住圖示真的還在，避免被悄悄拿掉。
  test('拍照與選照片按鈕各自帶 camera／image 圖示，且文字裡沒有 emoji', () => {
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    const iconNames = (label: string) => findAll(findButton(view.current, label), el => el.type === Icon).map(el => el.props.name)
    expect(iconNames('AI 拍藥袋辨識')).toEqual(['camera'])
    expect(iconNames('選擇照片')).toEqual(['image'])
    expect(textContent(view.current)).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u)
    view.unmount()
  })
})

describe('拍照或選擇既有照片', () => {
  test('提供拍照與選擇照片兩個各自獨立的 file input，只有拍照那個帶 capture=environment', () => {
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    const inputs = findAll(view.current, el => el.type === 'input' && el.props.type === 'file')
    expect(inputs).toHaveLength(2)
    expect(inputs[0].props.capture).toBe('environment')
    expect(inputs[1].props.capture).toBeUndefined()
    expect(findButton(view.current, '選擇照片')).toBeDefined()
    view.unmount()
  })

  test('從相簿選擇的照片走同一套辨識流程', async () => {
    invokeImpl = async patientId => ({ data: { patientId, items: [{ brandName: 'FromLibrary', genericName: null, strengthLabel: null, dosageForm: null, doseAmount: null, timesPerDay: null, timingHint: null, confidence: 'high' }] }, error: null })
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(libraryFileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(textContent(view.current)).toContain('FromLibrary')
    expect(invokeCalls).toEqual(['medication-ai-draft'])
    view.unmount()
  })

  test('辨識進行中顯示兩階段進度提示與取消鈕（三語），點取消立刻中止請求、提示可能計入額度並丟棄遲到結果', async () => {
    let resolveInvoke!: (value: InvokeResult) => void
    invokeImpl = () => new Promise<InvokeResult>(resolve => { resolveInvoke = resolve })

    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(textContent(view.current)).toContain('AI 辨識藥袋中')
    expect(textContent(view.current)).toContain('仍可能計入今日 AI 辨識次數')
    expect(textContent(view.current)).toContain('取消')
    expect(invokeSignals).toHaveLength(1)
    expect(invokeSignals[0]?.aborted).toBe(false)

    view.act(() => fire(findButton(view.current, '取消'), 'onClick'))
    expect(invokeSignals[0]?.aborted).toBe(true)
    expect(textContent(view.current)).not.toContain('AI 辨識藥袋中')
    expect(textContent(view.current)).toContain('已取消辨識。若請求已送出，仍可能計入今日 AI 辨識次數。')
    expect(findButton(view.current, 'AI 拍藥袋辨識').props.disabled).toBe(false)

    resolveInvoke({ data: { patientId: 'patient-1', items: [{ brandName: 'CancelledDrug', genericName: null, strengthLabel: null, dosageForm: null, doseAmount: null, timesPerDay: null, timingHint: null, confidence: 'high' }] }, error: null })
    await flush()
    expect(textContent(view.current)).not.toContain('CancelledDrug')
    view.unmount()
  })

  test('照片壓縮（preparing）階段按取消時不發出網路請求，也不誤顯示額度可能已扣提示', async () => {
    const pendingBitmap = deferred<{ width: number; height: number; close(): void }>()
    Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: () => pendingBitmap.promise })

    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    expect(textContent(view.current)).toContain('正在處理照片…')
    expect(textContent(view.current)).not.toContain('仍可能計入今日 AI 辨識次數')

    view.act(() => fire(findButton(view.current, '取消'), 'onClick'))
    expect(textContent(view.current)).not.toContain('正在處理照片…')
    expect(textContent(view.current)).not.toContain('仍可能計入今日 AI 辨識次數')

    pendingBitmap.resolve({ width: 900, height: 600, close() {} })
    await flush()
    expect(invokeCalls).toEqual([])
    view.unmount()
  })

  test('辨識進行中切換病人或卸載元件會中止進行中的請求，且切換病人會清除先前的取消提示', async () => {
    invokeImpl = () => new Promise<InvokeResult>(() => {})
    let patientId = 'patient-1'
    const view = renderHook(() => MedicationAiDraftSection({ patientId, onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(invokeSignals[0]?.aborted).toBe(false)

    // 先取消一次確認提示出現，再開始第二次請求後切換病人
    view.act(() => fire(findButton(view.current, '取消'), 'onClick'))
    expect(textContent(view.current)).toContain('已取消辨識')

    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(textContent(view.current)).not.toContain('已取消辨識')
    expect(invokeSignals[1]?.aborted).toBe(false)

    patientId = 'patient-2'
    view.rerender()
    expect(invokeSignals[1]?.aborted).toBe(true)
    expect(textContent(view.current)).not.toContain('已取消辨識')

    // 新病人再送一次請求，直接卸載元件也必須中止
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(invokeSignals[2]?.aborted).toBe(false)
    view.unmount()
    expect(invokeSignals[2]?.aborted).toBe(true)
  })

  test('展示模式辨識進行中與按取消都不顯示額度提示（因為沒有實際呼叫 AI）', async () => {
    demoMode = true
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    expect(textContent(view.current)).toContain('AI 辨識藥袋中')
    expect(textContent(view.current)).not.toContain('仍可能計入今日 AI 辨識次數')

    view.act(() => fire(findButton(view.current, '取消'), 'onClick'))
    expect(textContent(view.current)).not.toContain('仍可能計入今日 AI 辨識次數')
    view.unmount()
  })

  test.each([
    {
      locale: 'zh' as const,
      stage: 'AI 辨識藥袋中',
      cancel: '取消',
      hint: '仍可能計入今日 AI 辨識次數',
      cancelled: '已取消辨識。若請求已送出，仍可能計入今日 AI 辨識次數。',
    },
    {
      locale: 'id' as const,
      stage: 'AI sedang membaca kemasan',
      cancel: 'Batal',
      hint: 'tetap dihitung ke kuota AI hari ini',
      cancelled: 'Pemindaian dibatalkan. Jika permintaan sempat terkirim, pemindaian ini mungkin tetap dihitung ke kuota AI hari ini.',
    },
    {
      locale: 'en' as const,
      stage: 'AI is reading the package',
      cancel: 'Cancel',
      hint: "count toward today's AI scan quota",
      cancelled: "Scan cancelled. If the request was already sent, it may still count toward today's AI scan quota.",
    },
  ])('處理中進度提示、取消鈕與取消額度提醒在 $locale 語系完整翻譯', async ({ locale, stage, cancel, hint, cancelled }) => {
    invokeImpl = () => new Promise<InvokeResult>(() => {})
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: { locale, setLocale: () => {} } })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    const content = textContent(view.current)
    expect(content).toContain(stage)
    expect(content).toContain(cancel)
    expect(content).toContain(hint)

    view.act(() => fire(findButton(view.current, cancel), 'onClick'))
    expect(textContent(view.current)).toContain(cancelled)
    view.unmount()
  })

  test('取消後若 invoke 回傳 context 為 DOMException 的 AbortError，不會記錄錯誤也不覆蓋取消提示（#1474）', async () => {
    const pending = deferred<InvokeResult>()
    invokeImpl = () => pending.promise
    const originalConsoleError = console.error
    const loggedErrors: unknown[][] = []
    console.error = (...args: unknown[]) => { loggedErrors.push(args) }

    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    try {
      view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
      await flush()

      view.act(() => fire(findButton(view.current, '取消'), 'onClick'))
      pending.resolve({
        data: null,
        error: Object.assign(new Error('Failed to send a request to the Edge Function'), {
          context: new DOMException('The operation was aborted.', 'AbortError'),
        }),
      })
      await flush()

      expect(loggedErrors).toEqual([])
      expect(textContent(view.current)).not.toContain('辨識失敗')
      expect(textContent(view.current)).toContain('已取消辨識。若請求已送出，仍可能計入今日 AI 辨識次數。')
    } finally {
      console.error = originalConsoleError
      view.unmount()
    }
  })

  test('未取消時若 invoke 回傳 context 為 DOMException（無 json 方法），安全退回辨識失敗訊息而不擲出 TypeError（#1474）', async () => {
    invokeImpl = async () => ({
      data: null,
      error: Object.assign(new Error('Failed to send a request to the Edge Function'), {
        context: new DOMException('The operation was aborted.', 'AbortError'),
      }),
    })
    const originalConsoleError = console.error
    const loggedErrors: unknown[][] = []
    console.error = (...args: unknown[]) => { loggedErrors.push(args) }

    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    try {
      view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
      await flush()

      expect(textContent(view.current)).toContain('AI 藥單辨識失敗，請改用下方手動輸入。')
      expect(findButton(view.current, 'AI 拍藥袋辨識').props.disabled).toBe(false)
      expect(loggedErrors).toHaveLength(1)
      const loggedCause = loggedErrors[0]?.[1]
      expect(loggedCause).toBeInstanceOf(Error)
      expect(loggedCause).not.toBeInstanceOf(TypeError)
      expect((loggedCause as Error).message).toBe('medication_ai_draft_unavailable')
    } finally {
      console.error = originalConsoleError
      view.unmount()
    }
  })

  test('上傳前將過大照片依 DRAFT_PHOTO_MAX_DIMENSION（1024px）等比例縮小以減少行動流量（#1513、#1532）', async () => {
    expect(DRAFT_PHOTO_MAX_DIMENSION).toBe(1024)

    const encodedDimensions: Array<{ width: number; height: number }> = []
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: async () => ({ width: 2048, height: 1024, close() {} }),
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement: () => {
          const canvas = {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage() {} }),
            toBlob: (callback: (blob: Blob | null) => void, type: string) => {
              // 略過 detectWebpEncodeSupport() 的 1×1 探針畫布，只記錄實際壓縮輸出的畫布尺寸。
              if (canvas.width > 1 && canvas.height > 1) {
                encodedDimensions.push({ width: canvas.width, height: canvas.height })
              }
              callback(new Blob([new Uint8Array(1024)], { type }))
            },
          }
          return canvas
        },
      },
    })

    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()

    expect(encodedDimensions).toEqual([{ width: 1024, height: 512 }])
    expect(invokeCalls).toEqual(['medication-ai-draft'])
    view.unmount()
  })
})

describe('額度用完（issue #683 推廣策略 + 後續放大文案／灰階按鈕）', () => {
  test('免費帳號（tier=none）用完顯示放大的升級 Premium 提示，帶出實際生效的次數，不是寫死的數字，且拍照／選照片按鈕變成灰階停用（不隱藏，維持升級誘因）', async () => {
    invokeImpl = async () => ({ data: null, error: Object.assign(new Error('invoke failed'), { context: { json: async () => ({ error: 'daily_medication_ai_draft_limit', tier: 'none', freeDailyLimit: 5 }) } }) })
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    const rendered = textContent(view.current)
    expect(rendered).toContain('今天的免費體驗已經用完囉')
    expect(rendered).toContain('今天已經用了 5 次免費 AI 藥袋辨識')
    // #1047：升級提示改成「付費升級後次數提升」，不再叫使用者去找沒有開通權限的家庭照護管理者。
    expect(rendered).toContain('付費升級 Premium 後，每日可用次數會大幅提升')
    expect(rendered).not.toContain('管理者')
    // Repository Privacy Boundary：畫面上不得出現任何真實 email 或聯絡窗口。
    expect(rendered).not.toContain('@')
    // 額度用完當天不可能再拍出結果，但按鈕仍要看得到、只是停用：disabled 屬性本身會阻止點擊，
    // 留著才能持續提醒免費用戶「這功能值得升級」。
    expect(findButton(view.current, 'AI 拍藥袋辨識')?.props.disabled).toBe(true)
    expect(findButton(view.current, '選擇照片')?.props.disabled).toBe(true)
    view.unmount()
  })

  // #1047 完成條件：三種語言的升級提示都不能再叫使用者找管理者，印尼文是看護實際會看到的版本，不能只驗中文。
  test.each([
    { locale: 'zh' as const, usedPhrase: '今天已經用了 7 次免費 AI 藥袋辨識', mentionsPaidUpgrade: '付費升級 Premium 後', adminWords: ['管理者', '開通'] },
    { locale: 'id' as const, usedPhrase: 'Anda sudah memakai 7 kali pemindaian AI gratis', mentionsPaidUpgrade: 'upgrade berbayar ke Premium', adminWords: ['pengelola', 'mengaktifkan', 'admin'] },
    { locale: 'en' as const, usedPhrase: "You've used today's 7 free AI scans", mentionsPaidUpgrade: 'paid upgrade to Premium', adminWords: ['administrator', 'enable', 'admin'] },
  ])('免費額度用完的升級提示（$locale）只說付費升級後次數提升，不叫人去找管理者開通，並仍引用實際生效的免費次數', async ({ locale, usedPhrase, mentionsPaidUpgrade, adminWords }) => {
    invokeImpl = async () => ({ data: null, error: Object.assign(new Error('invoke failed'), { context: { json: async () => ({ error: 'daily_medication_ai_draft_limit', tier: 'none', freeDailyLimit: 7 }) } }) })
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: { locale, setLocale: () => {} } })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    const rendered = textContent(view.current)
    expect(rendered).toContain(mentionsPaidUpgrade)
    // 免費次數照舊引用 freeDailyLimit（這裡刻意用 7，不是預設的 3）；付費後的次數不寫死，所以不會出現資料庫預設的 20。
    expect(rendered).toContain(usedPhrase)
    expect(rendered).not.toMatch(/\b20\b/)
    for (const word of adminWords) expect(rendered.toLowerCase()).not.toContain(word.toLowerCase())
    // 不放任何聯絡窗口或價格（Repository Privacy Boundary；付費方式仍在 #1037 規劃）。
    expect(rendered).not.toContain('@')
    expect(rendered).not.toMatch(/NT\$|US\$|Rp\s?\d/)
    view.unmount()
  })

  test('付費帳號（tier=ai）用完只顯示放大的單純訊息，不顯示升級提示，按鈕同樣灰階停用', async () => {
    invokeImpl = async () => ({ data: null, error: Object.assign(new Error('invoke failed'), { context: { json: async () => ({ error: 'daily_medication_ai_draft_limit', tier: 'ai', freeDailyLimit: 3 }) } }) })
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    const rendered = textContent(view.current)
    expect(rendered).toContain('今天的 AI 藥袋辨識次數已經用完了')
    expect(rendered).not.toContain('升級')
    expect(findButton(view.current, 'AI 拍藥袋辨識')?.props.disabled).toBe(true)
    expect(findButton(view.current, '選擇照片')?.props.disabled).toBe(true)
    view.unmount()
  })

  // #1177：kill switch 掛起時 Function 回 tier='none'＋suspended=true。付費家庭此時升級也拿不回次數，
  // 所以三種語言都要說「暫停提供」、引用免費次數，且不得出現升級推銷。
  test.each([
    { locale: 'zh' as const, suspendedPhrase: 'Premium 的 AI 加值次數目前暫停提供', usedPhrase: '今天的 3 次免費次數已經用完', upgradeWords: ['升級'] },
    { locale: 'id' as const, suspendedPhrase: 'sedang dihentikan sementara', usedPhrase: '3 kali pemindaian gratis hari ini sudah habis', upgradeWords: ['upgrade'] },
    { locale: 'en' as const, suspendedPhrase: 'temporarily unavailable', usedPhrase: "today's 3 free scans have been used up", upgradeWords: ['upgrade'] },
  ])('付費加值被暫停時用完（$locale）顯示「暫停提供」而不是升級提示，按鈕同樣停用', async ({ locale, suspendedPhrase, usedPhrase, upgradeWords }) => {
    invokeImpl = async () => ({ data: null, error: Object.assign(new Error('invoke failed'), { context: { json: async () => ({ error: 'daily_medication_ai_draft_limit', tier: 'none', freeDailyLimit: 3, suspended: true }) } }) })
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: { locale, setLocale: () => {} } })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    const rendered = textContent(view.current)
    expect(rendered).toContain(suspendedPhrase)
    expect(rendered).toContain(usedPhrase)
    for (const word of upgradeWords) expect(rendered.toLowerCase()).not.toContain(word.toLowerCase())
    expect(findButton(view.current, locale === 'zh' ? 'AI 拍藥袋辨識' : locale === 'id' ? 'Pindai resep dengan AI' : 'Scan prescription with AI')?.props.disabled).toBe(true)
    view.unmount()
  })
})

describe('拍照辨識結果', () => {
  test('顯示低信心警示與 null 欄位的「沒讀到」提示，不會顯示假值', async () => {
    invokeImpl = async patientId => ({
      data: {
        patientId,
        items: [{ brandName: null, genericName: 'Paracetamol', strengthLabel: null, dosageForm: null, doseAmount: null, timesPerDay: null, timingHint: null, confidence: 'low' }],
      },
      error: null,
    })
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    const rendered = textContent(view.current)
    expect(rendered).toContain('低信心辨識，請格外仔細核對')
    expect(rendered).toContain('藥袋上沒讀到，請自行填寫。')
    expect(rendered).toContain('Paracetamol')
    view.unmount()
  })

  test('AI 沒有辨識出任何藥品時顯示空結果訊息', async () => {
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(textContent(view.current)).toContain('AI 沒有從這張照片辨識出任何藥品，請改用下方手動輸入。')
    view.unmount()
  })

  test('未開通帳號看到引導聯絡管理者的三語錯誤，不是泛用錯誤', async () => {
    invokeImpl = async () => ({ data: null, error: Object.assign(new Error('invoke failed'), { context: { json: async () => ({ error: 'medication_ai_draft_not_entitled' }) } }) })
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(textContent(view.current)).toContain('此帳號尚未開通 AI 藥單辨識，請聯絡帳號管理者開通')
    view.unmount()
  })
})

describe('🔴 病人綁定（健康安全，必測項）', () => {
  test('回應的 patientId 與請求時不同（Function 異常）就整份丟棄，不顯示', async () => {
    invokeImpl = async () => ({ data: { patientId: 'someone-else', items: [{ brandName: 'X', genericName: null, strengthLabel: null, dosageForm: null, doseAmount: null, timesPerDay: null, timingHint: null, confidence: 'high' }] }, error: null })
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(textContent(view.current)).not.toContain('X')
    expect(findAll(view.current, el => el.props.role === 'alert')).toHaveLength(0)
    view.unmount()
  })

  test('發出請求後切換病人，遲到的回應不會套用到新病人的畫面', async () => {
    const pending = deferred<InvokeResult>()
    invokeImpl = () => pending.promise
    let patientId = 'patient-1'
    const view = renderHook(() => MedicationAiDraftSection({ patientId, onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(textContent(view.current)).toContain('辨識中…')

    patientId = 'patient-2'
    view.rerender()
    expect(textContent(view.current)).not.toContain('辨識中…')

    pending.resolve({ data: { patientId: 'patient-1', items: [{ brandName: 'DelayedDrug', genericName: null, strengthLabel: null, dosageForm: null, doseAmount: null, timesPerDay: null, timingHint: null, confidence: 'high' }] }, error: null })
    await flush()
    expect(textContent(view.current)).not.toContain('DelayedDrug')
    view.unmount()
  })

  test('草稿顯示中切換病人，草稿立刻被清空', async () => {
    let patientId = 'patient-1'
    invokeImpl = async id => ({ data: { patientId: id, items: [{ brandName: 'VisibleDrug', genericName: null, strengthLabel: null, dosageForm: null, doseAmount: null, timesPerDay: null, timingHint: null, confidence: 'high' }] }, error: null })
    const view = renderHook(() => MedicationAiDraftSection({ patientId, onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(textContent(view.current)).toContain('VisibleDrug')

    patientId = 'patient-2'
    view.rerender()
    expect(textContent(view.current)).not.toContain('VisibleDrug')
    view.unmount()
  })

  test('套用只呼叫 onApplyDraft，改變表單狀態，沒有任何 Supabase 寫入呼叫', async () => {
    invokeImpl = async id => ({ data: { patientId: id, items: [{ brandName: 'ApplyMe', genericName: null, strengthLabel: null, dosageForm: null, doseAmount: null, timesPerDay: null, timingHint: null, confidence: 'high' }] }, error: null })
    const applied: unknown[] = []
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: item => applied.push(item) }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    view.act(() => fire(findButton(view.current, '套用到新增用藥表單'), 'onClick'))
    expect(applied).toHaveLength(1)
    expect((applied[0] as { brandName: string }).brandName).toBe('ApplyMe')
    // 唯一一次 invoke 呼叫是拍照辨識本身；套用動作完全沒有再呼叫 Supabase（沒有寫入呼叫）。
    expect(invokeCalls).toEqual(['medication-ai-draft'])
    view.unmount()
  })
})

describe('Demo 模式一鍵 AI 安全防線沙盒', () => {
  test('正式登入模式（demoMode=false）不顯示一鍵 Demo 安全防線沙盒按鈕', () => {
    demoMode = false
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    const content = textContent(view.current)
    expect(content).not.toContain('一鍵體驗 AI 安全防線')
    expect(content).not.toContain('安全防呆測試')
    expect(content).not.toContain('跨病人攔截測試')
    view.unmount()
  })

  test('點擊三個 Demo 沙盒情境可驗證標準草稿、越界劑量與姓名防呆，以及跨病人攔截，且切換病人會清空狀態', () => {
    demoMode = true
    let patientId = 'patient-1'
    const view = renderHook(() => MedicationAiDraftSection({ patientId, onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })

    // 1. 標準雙藥示範
    view.act(() => fire(findButton(view.current, '標準雙藥示範'), 'onClick'))
    expect(textContent(view.current)).toContain('Concor')
    expect(textContent(view.current)).toContain('Exforge')
    expect(invokeCalls).toEqual([])

    // 2. 安全防呆測試：顯示越界劑量退回空白與姓名去識別化摘要
    view.act(() => fire(findButton(view.current, '安全防呆測試'), 'onClick'))
    const guardrailContent = textContent(view.current)
    expect(guardrailContent).toContain('1 筆越界劑量已退回空白（拒絕夾值）')
    expect(guardrailContent).toContain('1 欄病人姓名已去識別化')
    expect(guardrailContent).toContain('Gentamicin Cream')
    expect(guardrailContent).not.toContain('王美玲')

    // 3. 跨病人攔截測試：必須丟棄不符的草稿並顯示攔截通知
    view.act(() => fire(findButton(view.current, '跨病人攔截測試'), 'onClick'))
    const mismatchContent = textContent(view.current)
    expect(mismatchContent).toContain('已攔截並丟棄屬於其他病人的遲到 AI 草稿')
    expect(mismatchContent).not.toContain('Glucophage')
    expect(mismatchContent).not.toContain('安全攔截摘要')

    // 切換病人時清除沙盒提示，不殘留上一位病人的狀態
    patientId = 'patient-2'
    view.rerender()
    expect(textContent(view.current)).not.toContain('已攔截並丟棄屬於其他病人的遲到 AI 草稿')
    expect(invokeCalls).toEqual([])
    view.unmount()
  })
})

describe('本機照片品質預檢（防糊／防暗廢扣額度）', () => {
  function mockCanvasWithPixels(pixelAt: (index: number) => [number, number, number]) {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement: () => {
          const canvas = {
            width: 0,
            height: 0,
            getContext: () => ({
              drawImage() {},
              getImageData: (_sx: number, _sy: number, sw: number, sh: number) => {
                const data = new Uint8ClampedArray(sw * sh * 4)
                for (let i = 0; i < sw * sh; i++) {
                  const [r, g, b] = pixelAt(i)
                  const offset = i * 4
                  data[offset] = r
                  data[offset + 1] = g
                  data[offset + 2] = b
                  data[offset + 3] = 255
                }
                return { data }
              },
            }),
            toBlob: (callback: (blob: Blob | null) => void, type: string) =>
              callback(new Blob([new Uint8Array(Math.max(1, canvas.width * canvas.height))], { type })),
          }
          return canvas
        },
      },
    })
  }

  test('拍到過暗且模糊照片時，不呼叫 Edge Function 且顯示三語警示卡與逃生門', async () => {
    mockCanvasWithPixels(() => [18, 18, 18])
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()

    expect(invokeCalls).toEqual([])
    const content = textContent(view.current)
    expect(content).toContain('照片可能不夠清楚，建議重拍以節省 AI 次數')
    expect(content).toContain('尚未送出辨識，也尚未扣除今日 AI 辨識次數')
    expect(content).toContain('光線偏暗，建議開燈或移至明亮處再拍')
    expect(content).toContain('畫面偏模糊或失焦')
    expect(findButton(view.current, '重新拍照')).toBeDefined()
    expect(findButton(view.current, '重選照片')).toBeDefined()
    expect(findButton(view.current, '仍然送出辨識')).toBeDefined()
    view.unmount()
  })

  test('點擊「仍然送出辨識」後才呼叫 medication-ai-draft 並正常渲染草稿', async () => {
    mockCanvasWithPixels(() => [18, 18, 18])
    invokeImpl = async id => ({
      data: {
        patientId: id,
        items: [{ brandName: 'ProceedDrug', genericName: null, strengthLabel: null, dosageForm: null, doseAmount: null, timesPerDay: null, timingHint: null, confidence: 'high' }],
      },
      error: null,
    })
    const view = renderHook(() => MedicationAiDraftSection({ patientId: 'patient-1', onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(invokeCalls).toEqual([])

    view.act(() => fire(findButton(view.current, '仍然送出辨識'), 'onClick'))
    await flush()
    expect(invokeCalls).toEqual(['medication-ai-draft'])
    expect(textContent(view.current)).toContain('ProceedDrug')
    expect(textContent(view.current)).not.toContain('照片可能不夠清楚')
    view.unmount()
  })

  test('警示卡顯示中切換病人，會立刻清空警示與暫存照片，不殘留給另一位病人', async () => {
    mockCanvasWithPixels(() => [18, 18, 18])
    let patientId = 'patient-1'
    const view = renderHook(() => MedicationAiDraftSection({ patientId, onApplyDraft: () => {} }), { defaultContext: LOCALE_CONTEXT_VALUE })
    view.act(() => fire(fileInput(view.current), 'onChange', { target: { files: [fakeFile], value: '' } }))
    await flush()
    expect(textContent(view.current)).toContain('照片可能不夠清楚')

    patientId = 'patient-2'
    view.rerender()
    expect(textContent(view.current)).not.toContain('照片可能不夠清楚')
    expect(invokeCalls).toEqual([])
    view.unmount()
  })
})
