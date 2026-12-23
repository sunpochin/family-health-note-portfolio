/*
檔案用途：驗證更新元件的原生殼守門、過期提示、接管、重開與錯誤復原。
所在層：tests/unit；worker 與瀏覽器事件是合成輸入，不代表 iOS 真機驗收。
主要關聯：src/components/system/PwaUpdatePrompt.tsx、src/lib/pwaUpdate.ts。
*/
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'

installReactHookHarness()

let nativeApp = false
let useRegisterSWCalls = 0
let swOptions: { onNeedReload?: () => void; onRegisteredSW?: (url: string, registration: ServiceWorkerRegistration) => void }
let registration: ServiceWorkerRegistration
let reloads = 0
let initialNeedRefresh = false
let view: ReturnType<typeof renderHook> | undefined
let locale = 'zh'
const guard = { hasUnsavedInput: false, registerGlobalOverlay: () => {} }
const originalGlobals = Object.fromEntries(['window', 'document', 'navigator'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))

mock.module('../../src/lib/platform', () => ({
  isNativeApp: () => nativeApp,
  isStandalonePwa: (displayModeMatches: boolean, navigatorStandalone = false) => displayModeMatches || navigatorStandalone,
  readIsStandalonePwa: () => false,
  getNativePlatform: () => 'web',
}))
// 原生殼分支不會執行到這個 hook；如果真的被呼叫，代表守門失效，測試要能抓到。
mock.module('virtual:pwa-register/react', () => ({
  useRegisterSW: (options: typeof swOptions) => {
    useRegisterSWCalls += 1
    swOptions = options
    const [needRefresh, setNeedRefresh] = useState(initialNeedRefresh)
    const setter = useRef(setNeedRefresh)
    const initialOptions = useRef(options)
    useEffect(() => { initialOptions.current.onRegisteredSW?.('/sw.js', registration) }, [])
    return { needRefresh: [needRefresh, setter.current], updateServiceWorker: async () => undefined }
  },
}))
mock.module('../../src/lib/i18n', () => ({
  useI18n: () => ({ locale }),
  localized: (text: Record<string, string>, key: string) => text[key],
}))
mock.module('../../src/lib/pwaUpdateGuard', () => ({ usePwaUpdateGuard: () => guard }))

const { PwaUpdatePrompt } = await import('../../src/components/system/PwaUpdatePrompt')

function makeWorker(state: ServiceWorkerState) {
  return Object.assign(new EventTarget(), { state, postMessage: (_message: unknown) => {} }) as unknown as ServiceWorker
}

function mountWeb() {
  view = renderHook(() => {
    const element = PwaUpdatePrompt() as ReactElement
    return (element.type as () => ReactElement | null)()
  })
  return view
}

function elements(node: unknown): ReactElement<{ children?: unknown; onClick?: () => void; disabled?: boolean }>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as ReactElement<{ children?: unknown; onClick?: () => void; disabled?: boolean }>
  return [element, ...elements(element.props.children)]
}

function button(index: number) {
  return elements(view?.current).filter(element => element.type === 'button')[index].props
}

async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

beforeEach(() => {
  nativeApp = false
  initialNeedRefresh = true
  guard.hasUnsavedInput = false
  locale = 'zh'
  reloads = 0
  registration = { waiting: null, update: async () => registration } as unknown as ServiceWorkerRegistration
  const container = Object.assign(new EventTarget(), { controller: makeWorker('activated') })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { serviceWorker: container, onLine: true } })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: Object.assign(new EventTarget(), { visibilityState: 'visible' }) })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), {
    location: { reload: () => { reloads += 1 } }, setInterval: () => 1, clearInterval: () => {},
  }) })
})

afterEach(() => {
  view?.unmount()
  view = undefined
  mock.restore()
  for (const [key, descriptor] of Object.entries(originalGlobals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

describe('PwaUpdatePrompt update lifecycle', () => {
  test('pageshow clears a restored stale prompt when there is no pending update', async () => {
    const current = mountWeb()
    window.dispatchEvent(new Event('pageshow'))
    await flush()
    expect(current.current).toBeNull()
    expect(reloads).toBe(0)
  })

  test('another tab activating never reloads an unsaved form; confirmation later reloads once', async () => {
    const current = mountWeb()
    await flush()
    guard.hasUnsavedInput = true
    current.rerender()
    Object.assign(navigator.serviceWorker, { controller: makeWorker('activated') })
    navigator.serviceWorker.dispatchEvent(new Event('controllerchange'))
    // 模擬套件的 controlling callback；沒有接管此 callback 時，套件會自行 reload。
    if (swOptions.onNeedReload) swOptions.onNeedReload()
    else window.location.reload()
    expect(reloads).toBe(0)
    expect(button(1).disabled).toBe(true)
    guard.hasUnsavedInput = false
    current.rerender()
    const apply = button(1).onClick!
    apply()
    apply()
    await flush()
    expect(reloads).toBe(1)
  })

  test('only reloads after activation and keeps a newly dirty form safe during handover', async () => {
    const next = makeWorker('installed')
    Object.assign(registration, { waiting: next })
    const current = mountWeb()
    await flush()
    button(1).onClick!()
    expect(reloads).toBe(0)
    guard.hasUnsavedInput = true
    current.rerender()
    Object.assign(registration, { waiting: null })
    Object.assign(next, { state: 'activated' })
    Object.assign(navigator.serviceWorker, { controller: next })
    navigator.serviceWorker.dispatchEvent(new Event('controllerchange'))
    await flush()
    expect(reloads).toBe(0)
    expect(button(1).disabled).toBe(true)
    guard.hasUnsavedInput = false
    current.rerender()
    button(1).onClick!()
    await flush()
    expect(reloads).toBe(1)
  })

  test('a failed activation returns to usable controls in all three languages', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    const next = makeWorker('installed')
    next.postMessage = () => { throw new Error('synthetic handover failure') }
    Object.assign(registration, { waiting: next })
    const current = mountWeb()
    await flush()
    button(1).onClick!()
    await flush()
    expect(reloads).toBe(0)
    expect(errors).toHaveBeenCalledTimes(1)
    for (const [key, message] of [
      ['zh', '更新尚未完成，請重試，或選擇稍後繼續使用。'],
      ['id', 'Pembaruan belum selesai. Coba lagi atau pilih Nanti untuk melanjutkan.'],
      ['en', 'The update has not finished. Try again or choose Later to continue.'],
    ]) {
      locale = key
      current.rerender()
      expect(JSON.stringify(current.current)).toContain(message)
      expect(button(1).disabled).toBe(false)
    }
    button(0).onClick!()
    expect(current.current).toBeNull()
  })
})

describe('PwaUpdatePrompt native shell gating', () => {
  beforeEach(() => {
    nativeApp = false
    useRegisterSWCalls = 0
  })

  test('renders nothing and never registers or polls the service worker inside the native shell', () => {
    nativeApp = true
    const view = renderHook(() => PwaUpdatePrompt())
    expect(view.current).toBeNull()
    expect(useRegisterSWCalls).toBe(0)
    view.unmount()
  })
})
