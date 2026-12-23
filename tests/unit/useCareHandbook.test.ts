/*
檔案用途：驗證交接手冊 hook 在慢速載入跨過 30 秒輪詢週期時不會重疊發動並作廢在途請求。
所在層：Bun isolated hook tests；只使用合成快照與受控計時器。
主要關聯：useCareHandbook、careHandbookSnapshot、reactHookHarness。
*/
import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import type { HandbookSnapshot } from '../../src/lib/careHandbookSnapshot'

installReactHookHarness()

type DeferredSnapshot = {
  resolve: (value: HandbookSnapshot) => void
  reject: (error: unknown) => void
  data: HandbookSnapshot
}

const pendingReads: DeferredSnapshot[] = []
const pendingSaves: Array<{ resolve: () => void; reject: (error: unknown) => void }> = []

function makeSnapshot(patientId: string, userId: string): HandbookSnapshot {
  return {
    preferences: {
      patient_id: patientId,
      user_id: userId,
      patient_name: 'Synthetic person',
      can_record: true,
      read_at: '2026-10-26T04:00:00Z',
      preferences: [],
    },
    careDate: '2026-10-26',
    medication: { status: 'unavailable' },
    events: { status: 'ready', data: [] },
    reminders: { status: 'ready', data: [] },
    reassessments: { status: 'ready', data: [] },
    help: { status: 'ready', data: { patient_id: patientId, user_id: userId, can_record: true, requests: [] } },
  }
}

mock.module('../../src/lib/careHandbookSnapshot', () => ({
  loadCareHandbook: (patientId: string, userId: string) => new Promise<HandbookSnapshot>((resolve, reject) => {
    pendingReads.push({ resolve, reject, data: makeSnapshot(patientId, userId) })
  }),
}))

mock.module('../../src/lib/careHandbook', () => ({
  saveCarePreference: () => new Promise<void>((resolve, reject) => {
    pendingSaves.push({ resolve, reject })
  }),
}))

const { useCareHandbook } = await import('../../src/features/care-family/hooks/useCareHandbook')

const originals = Object.fromEntries(
  ['window', 'document', 'navigator', 'setInterval', 'clearInterval'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
)

let browser: EventTarget
let documentStub: EventTarget & { visibilityState: string }
let online: boolean
let tick: () => void
let unmount: (() => void) | undefined

beforeEach(() => {
  pendingReads.length = 0
  pendingSaves.length = 0
  online = true
  browser = Object.assign(new EventTarget(), {})
  documentStub = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const setIntervalStub = (callback: () => void) => {
    tick = callback
    return 1 as unknown as ReturnType<typeof setInterval>
  }
  const clearIntervalStub = () => {}
  for (const [key, value] of Object.entries({
    window: browser,
    document: documentStub,
    navigator: { get onLine() { return online } },
    setInterval: setIntervalStub,
    clearInterval: clearIntervalStub,
  })) {
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
})

afterEach(() => {
  unmount?.()
  unmount = undefined
  for (const key of Object.keys(originals)) {
    const descriptor = originals[key]
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  }
})

const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
}

function mount() {
  const view = renderHook(() => useCareHandbook('patient-a', 'user-a'), {
    defaultContext: { locale: 'zh', setLocale: () => {}, text: (entry: { zh: string }) => entry.zh },
  })
  unmount = view.unmount
  return view
}

test('periodic polling skips while a handbook load is in flight so slow responses are not invalidated', async () => {
  const view = mount()
  expect(pendingReads).toHaveLength(1)
  expect(view.current.loading).toBe(true)

  tick()
  tick()
  expect(pendingReads).toHaveLength(1)

  pendingReads[0].resolve(pendingReads[0].data)
  await flush()

  expect(view.current.loading).toBe(false)
  expect(view.current.snapshot?.preferences.patient_id).toBe('patient-a')

  tick()
  expect(pendingReads).toHaveLength(2)
})

test('offline invalidation resets in-flight tracking so reconnecting and polling recover normally', async () => {
  const view = mount()
  expect(pendingReads).toHaveLength(1)

  online = false
  browser.dispatchEvent(new Event('offline'))
  expect(view.current.loading).toBe(false)
  expect(view.current.snapshot).toBeNull()

  // 離線狀態下輪詢不應發送請求，也不會卡住恢復連線後的輪詢。
  tick()
  expect(pendingReads).toHaveLength(1)

  online = true
  tick()
  expect(pendingReads).toHaveLength(2)

  pendingReads[0].resolve(pendingReads[0].data)
  await flush()
  expect(view.current.snapshot).toBeNull()

  pendingReads[1].resolve(pendingReads[1].data)
  await flush()
  expect(view.current.snapshot?.preferences.patient_id).toBe('patient-a')
})

test('periodic polling also skips while a preference save is in flight', async () => {
  const view = mount()
  pendingReads[0].resolve(pendingReads[0].data)
  await flush()

  const savePromise = view.current.submit({
    id: 'pref-1',
    revision: null,
    category: 'tip',
    content: 'Synthetic note',
    source: 'self',
    source_note: '',
  })
  expect(pendingSaves).toHaveLength(1)

  tick()
  expect(pendingReads).toHaveLength(1)

  pendingSaves[0].resolve()
  await flush()
  expect(pendingReads).toHaveLength(2)
  pendingReads[1].resolve(pendingReads[1].data)
  await flush()
  expect(await savePromise).toBe(true)
})
