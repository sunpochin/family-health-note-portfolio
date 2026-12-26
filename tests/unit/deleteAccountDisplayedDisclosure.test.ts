/*
檔案用途：驗證刪帳對話框送出實際顯示的保存告知版本，未確認或伺服器拒絕時不得當成成功。
所在層：tests/unit；只用 React harness 與最小焦點環境，不呼叫真實刪帳服務。
主要關聯：DeleteAccountModal、legalConsent 的 ACCOUNT_DELETION_DISCLOSURE_VERSION；SQL 拒絕舊客戶端由 retention 測試覆蓋。
*/
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import { findAll, fire, textContent } from './helpers/elementTree'

installReactHookHarness()
const originals = new Map(['document', 'window', 'HTMLElement'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
beforeAll(() => {
  // 測試只需要 effect 註冊／移除焦點事件；不建立瀏覽器，也不讓刪帳成功碰真實 session。
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: { activeElement: null, addEventListener() {}, removeEventListener() {} } },
    window: { configurable: true, value: { setTimeout, clearTimeout } },
    HTMLElement: { configurable: true, value: class {} },
  })
})
afterAll(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
})
let rpcError: Error | null = null
let calls: Array<{ name: string; args?: Record<string, string> }> = []
let signOutCount = 0
mock.module('../../src/lib/supabase', () => ({ supabase: {
  rpc: async (name: string, args?: Record<string, string>) => { calls.push({ name, args }); return { error: rpcError } },
} }))
mock.module('../../src/lib/auth', () => ({ signOut: async () => { signOutCount++ } }))
const { ACCOUNT_DELETION_DISCLOSURE_VERSION } = await import('../../src/lib/legalConsent')
const { DeleteAccountModal } = await import('../../src/components/modals/DeleteAccountModal')
beforeEach(() => { calls = []; signOutCount = 0; rpcError = null })

describe.each(['zh', 'id', 'en'] as const)('displayed deletion disclosure (%s)', locale => {
  test('only confirmed deletion sends the visible version and a rejected request cannot sign out', async () => {
    const localMap = new Map<string, string>([
      ['family-health-note.bp-records-patient-p1-user-u1-7', '{"value":[]}'],
      ['family-health-note.pending-blood-pressure.v1-patient-p1-a@example.com', '[]'],
      ['family-health-note.app-lock', '{"enabled":true,"timeoutMinutes":5}'],
      ['bp-tracker.locale', locale],
    ])
    const prevLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        get length() { return localMap.size },
        key: (i: number) => [...localMap.keys()][i] ?? null,
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => { localMap.set(k, v) },
        removeItem: (k: string) => { localMap.delete(k) },
      },
    })
    try {
      const view = renderHook(() => DeleteAccountModal({ isOpen: true, onClose() {} }), { defaultContext: { locale, setLocale: () => {} } })
      expect(textContent(view.current)).toContain({
        zh: `刪除告知版本：${ACCOUNT_DELETION_DISCLOSURE_VERSION}`,
        id: `Versi pemberitahuan penghapusan: ${ACCOUNT_DELETION_DISCLOSURE_VERSION}`,
        en: `Deletion notice version: ${ACCOUNT_DELETION_DISCLOSURE_VERSION}`,
      }[locale])
      const submit = () => fire(findAll(view.current, node => node.type === 'form')[0], 'onSubmit', { preventDefault() {} })
      const input = () => findAll(view.current, node => node.type === 'input')[0]
      await submit()
      view.act(() => fire(input(), 'onChange', { target: { value: 'not-confirmed' } }))
      await submit()
      expect(calls).toHaveLength(0)
      view.act(() => fire(input(), 'onChange', { target: { value: 'DELETE' } }))
      rpcError = new Error('account_deletion_disclosure_required')
      await submit()
      expect(calls).toEqual([{ name: 'delete_user_account', args: { p_displayed_disclosure_version: ACCOUNT_DELETION_DISCLOSURE_VERSION } }])
      expect(signOutCount).toBe(0)
      expect(localMap.has('family-health-note.bp-records-patient-p1-user-u1-7')).toBe(true)
      expect(findAll(view.current, node => node.props.role === 'alert')).toHaveLength(1)
      rpcError = null
      await submit()
      expect(signOutCount).toBe(1)
      expect(calls.at(-1)?.args).toEqual({ p_displayed_disclosure_version: ACCOUNT_DELETION_DISCLOSURE_VERSION })
      expect(localMap.has('family-health-note.bp-records-patient-p1-user-u1-7')).toBe(false)
      expect(localMap.has('family-health-note.pending-blood-pressure.v1-patient-p1-a@example.com')).toBe(false)
      expect(localMap.get('family-health-note.app-lock')).toBe('{"enabled":true,"timeoutMinutes":5}')
      expect(localMap.get('bp-tracker.locale')).toBe(locale)
      view.unmount()
    } finally {
      if (prevLocal) Object.defineProperty(globalThis, 'localStorage', prevLocal)
      else Reflect.deleteProperty(globalThis, 'localStorage')
    }
  })
})
