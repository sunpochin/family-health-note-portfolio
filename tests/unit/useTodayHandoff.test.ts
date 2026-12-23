/*
檔案用途：以可控制的晚回應驗證交班摘要切人、切帳號、撤權、換日與離線隔離。
所在層：Bun isolated hook tests；只使用合成資料。
主要關聯：useTodayHandoff、reactHookHarness。
*/
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import type { TodayHandoff } from '../../src/lib/todayHandoff'
installReactHookHarness()
const pending: { resolve: (value: TodayHandoff) => void; reject: (error: unknown) => void; data: TodayHandoff }[] = []
let auth: (event: string, session: { user: { id: string } } | null) => void
mock.module('../../src/lib/todayHandoff', () => ({ readTodayHandoff: (patientId: string, userId: string, careDate: string) => new Promise<TodayHandoff>((resolve, reject) => {
  const source = { status: 'ready' as const, rows: [], truncated: false }
  pending.push({ resolve, reject, data: { patientId, userId, careDate, checkedAt: new Date().toISOString(), changes: source, entries: source, help: source } })
}) }))
mock.module('../../src/lib/supabase', () => ({ supabase: { auth: { onAuthStateChange(callback: typeof auth) { auth = callback; return { data: { subscription: { unsubscribe() {} } } } } } } }))
const { useTodayHandoff } = await import('../../src/features/today/hooks/useTodayHandoff')
const originals = Object.fromEntries(['window', 'document', 'navigator'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
let browser: EventTarget
let documentStub: EventTarget & { visibilityState: string }
let online: boolean
let tick: () => void
let unmount: (() => void) | undefined
beforeEach(() => {
  setSystemTime(new Date('2026-11-16T20:00:00Z')); pending.length = 0; online = true
  browser = Object.assign(new EventTarget(), { setInterval: (callback: () => void) => { tick = callback; return 1 }, clearInterval: () => {} })
  documentStub = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  for (const [key, value] of Object.entries({ window: browser, document: documentStub, navigator: { get onLine() { return online } } })) Object.defineProperty(globalThis, key, { configurable: true, value })
})
afterEach(() => {
  unmount?.(); unmount = undefined; setSystemTime()
  for (const key of Object.keys(originals)) { const descriptor = originals[key]; if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
})
const flush = async () => { await Promise.resolve(); await Promise.resolve() }
function mount(get: () => [string, string, boolean] = () => ['patient-a', 'user-a', false]) {
  const view = renderHook(() => useTodayHandoff(...get())); unmount = view.unmount; return view
}
test('switching patient immediately hides prior content and ignores its late response', async () => {
  let patient = 'patient-a'; const view = mount(() => [patient, 'user-a', false])
  patient = 'patient-b'; view.rerender()
  pending[0].resolve(pending[0].data); await flush(); expect(view.current.data).toBeNull()
  pending[1].resolve(pending[1].data); await flush(); expect(view.current.data?.patientId).toBe('patient-b')
})
test('switching user and care day rejects the previous scope and rechecks the previous day', async () => {
  let user = 'user-a'; let previous = false; const view = mount(() => ['patient-a', user, previous])
  pending[0].resolve(pending[0].data); await flush()
  user = 'user-b'; previous = true; view.rerender(); expect(view.current.data).toBeNull()
  expect(pending[1].data.careDate).toBe('2026-11-16')
  pending[1].resolve(pending[1].data); await flush(); expect(view.current.data?.userId).toBe('user-b')
})
test('offline removes old content, preserves only check time and rejects an in-flight refresh', async () => {
  const view = mount(); pending[0].resolve(pending[0].data); await flush()
  void view.current.refresh(); online = false; browser.dispatchEvent(new Event('offline'))
  expect(view.current.status).toBe('offline'); expect(view.current.data).toBeNull(); expect(view.current.checkedAt).not.toBeNull()
  pending[1].resolve(pending[1].data); await flush(); expect(view.current.status).toBe('offline')
})
test('failure and revocation never retain a previously successful summary', async () => {
  const view = mount(); pending[0].resolve(pending[0].data); await flush()
  void view.current.refresh(); pending[1].reject({ code: '42501' }); await flush()
  expect(view.current.status).toBe('forbidden'); expect(view.current.data).toBeNull()
  void view.current.refresh(); pending[2].reject(new Error('fixture unavailable')); await flush()
  expect(view.current.status).toBe('error'); expect(view.current.data).toBeNull()
})
test('background and sign-out hide content and invalidate pending responses', async () => {
  const view = mount(); documentStub.visibilityState = 'hidden'; documentStub.dispatchEvent(new Event('visibilitychange'))
  pending[0].resolve(pending[0].data); await flush(); expect(view.current.status).toBe('hidden')
  documentStub.visibilityState = 'visible'; documentStub.dispatchEvent(new Event('visibilitychange'))
  auth('SIGNED_OUT', null); pending[1].resolve(pending[1].data); await flush()
  expect(view.current.status).toBe('forbidden'); expect(view.current.data).toBeNull()
})
test('a response crossing Taipei 04:00 is re-read under the new care day', async () => {
  setSystemTime(new Date('2026-11-16T19:59:59Z')); const view = mount()
  expect(pending[0].data.careDate).toBe('2026-11-16')
  setSystemTime(new Date('2026-11-16T20:00:00Z')); pending[0].resolve(pending[0].data); await flush()
  expect(view.current.data).toBeNull(); expect(pending[1].data.careDate).toBe('2026-11-17')
  pending[1].resolve(pending[1].data); await flush(); expect(view.current.data?.careDate).toBe('2026-11-17')
})
test('periodic refresh waits for the current read instead of starving slow responses', async () => {
  const view = mount(); tick(); tick()
  expect(pending).toHaveLength(1)
  pending[0].resolve(pending[0].data); await flush(); expect(view.current.status).toBe('ready')
  tick(); expect(pending).toHaveLength(2)
})
