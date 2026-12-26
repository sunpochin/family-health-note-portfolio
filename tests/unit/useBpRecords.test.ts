/*
檔案用途：驗證 useBpRecords 的帳號隔離快取鍵、權限／認證錯誤不得回落舊快取（含 401／403／42501／PGRST301）、
  伺服器回傳空陣列時同步清除快取，以及登出／刪帳 teardown 立即清空畫面並使過期查詢失效。
所在層：tests/unit；透過注入的 supabase mock 與 React hook harness 執行，不連網。
主要關聯：src/hooks/useBpRecords.ts、src/lib/localCache.ts、src/lib/sessionPhiCleanup.ts。
*/
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import { clearSessionPhiStorage } from '../../src/lib/sessionPhiCleanup'
import { patientScopedCacheKey, writeLocalCache } from '../../src/lib/localCache'
import { asPatientId } from '../../src/types/ids'

installReactHookHarness()

type QueryResponse = { data: unknown; error: unknown; status?: number }
let currentSession: { user: { id: string } } | null = { user: { id: 'user-a' } }
let sessionError: unknown = null
let queryHandler: () => Promise<QueryResponse> = async () => ({ data: [], error: null, status: 200 })

const mockSupabase = {
  auth: {
    getSession: async () => ({ data: { session: currentSession }, error: sessionError }),
  },
  from: () => {
    const chain = {
      select: () => chain,
      gte: () => chain,
      lt: () => chain,
      order: () => chain,
      eq: () => queryHandler(),
    }
    return chain
  },
}

mock.module('../../src/lib/supabase', () => ({ supabase: mockSupabase }))
const actualI18n = await import('../../src/lib/i18n')
const stableI18n = {
  text: (item: { zh: string }) => item.zh,
  locale: 'zh' as const,
  setLocale: () => {},
}
mock.module('../../src/lib/i18n', () => ({
  ...actualI18n,
  useI18n: () => stableI18n,
}))
const actualDemoStorage = await import('../../src/lib/demoStorage')
mock.module('../../src/lib/demoStorage', () => ({
  ...actualDemoStorage,
  isDemoMode: () => false,
}))

const { useBpRecords } = await import('../../src/hooks/useBpRecords')

const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const stored = new Map<string, string>()

function installStorage() {
  stored.clear()
  const storage = {
    get length() { return stored.size },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value) },
    removeItem: (key: string) => { stored.delete(key) },
    clear: () => { stored.clear() },
  } as Storage
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: storage })
}

const PATIENT_A = asPatientId('11111111-1111-4111-8111-111111111111')
const recordInWindow = (id: string, systolic = 128) => ({
  id,
  systolic,
  diastolic: 80,
  pulse: 70,
  measured_at: new Date(Date.now() - 60_000).toISOString(),
  source: 'manual_web',
  patient_id: PATIENT_A,
  recorded_by: 'care@example.com',
  created_at: new Date(Date.now() - 60_000).toISOString(),
})

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise(resolve => setTimeout(resolve, 0))
}

beforeEach(() => {
  installStorage()
  currentSession = { user: { id: 'user-a' } }
  sessionError = null
  queryHandler = async () => ({ data: [], error: null, status: 200 })
})

afterEach(() => {
  if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  else Reflect.deleteProperty(globalThis, 'localStorage')
})

afterAll(() => {
  mock.restore()
})

describe('useBpRecords', () => {
  test('scopes cache by authenticated user id and ignores both another user cache and legacy unscoped cache', async () => {
    const userAKey = patientScopedCacheKey('family-health-note.bp-records', PATIENT_A, 'user', 'user-a', 7)
    const userBKey = patientScopedCacheKey('family-health-note.bp-records', PATIENT_A, 'user', 'user-b', 7)
    const legacyKey = patientScopedCacheKey('bp-records', PATIENT_A, 7)
    writeLocalCache(userAKey, [recordInWindow('from-a', 142)])
    writeLocalCache(legacyKey, [recordInWindow('from-legacy', 190)])

    currentSession = { user: { id: 'user-b' } }
    queryHandler = async () => ({ data: null, error: new TypeError('Failed to fetch'), status: 0 })

    const view = renderHook(() => useBpRecords(7, PATIENT_A))
    await flush()

    expect(view.current.records).toEqual([])
    expect(view.current.isOfflineData).toBe(false)
    expect(view.current.error).not.toBeNull()
    expect(stored.has(userBKey)).toBe(false)
    view.unmount()
  })

  test('still falls back to the same user cache on genuine network error', async () => {
    const userAKey = patientScopedCacheKey('family-health-note.bp-records', PATIENT_A, 'user', 'user-a', 7)
    writeLocalCache(userAKey, [recordInWindow('cached-a', 136)])
    queryHandler = async () => ({ data: null, error: new TypeError('Failed to fetch'), status: 0 })

    const view = renderHook(() => useBpRecords(7, PATIENT_A))
    await flush()

    expect(view.current.records.map(r => r.id)).toEqual(['cached-a'])
    expect(view.current.isOfflineData).toBe(true)
    expect(view.current.error).toBeNull()
    view.unmount()
  })

  test.each([
    { label: 'PostgREST top-level HTTP 401', response: { data: null, error: { message: 'JWT expired', code: '' }, status: 401 } },
    { label: 'PostgREST top-level HTTP 403', response: { data: null, error: { message: 'Forbidden', code: '' }, status: 403 } },
    { label: 'RLS 42501', response: { data: null, error: { message: 'permission denied', code: '42501' }, status: 403 } },
    { label: 'PostgREST PGRST301', response: { data: null, error: { message: 'JWT expired', code: 'PGRST301' }, status: 0 } },
  ])('does not fall back to stale cache and clears screen + cache on $label', async ({ response }) => {
    const userAKey = patientScopedCacheKey('family-health-note.bp-records', PATIENT_A, 'user', 'user-a', 7)
    writeLocalCache(userAKey, [recordInWindow('secret-cached', 155)])
    queryHandler = async () => response

    const view = renderHook(() => useBpRecords(7, PATIENT_A))
    await flush()

    expect(view.current.records).toEqual([])
    expect(view.current.isOfflineData).toBe(false)
    expect(view.current.cacheUpdatedAt).toBeNull()
    expect(view.current.error).toBe('登入已過期或沒有寫入權限，請重新登入')
    expect(stored.has(userAKey)).toBe(false)
    view.unmount()
  })

  test('clears screen and cache when an auth error is thrown as an exception', async () => {
    const userAKey = patientScopedCacheKey('family-health-note.bp-records', PATIENT_A, 'user', 'user-a', 7)
    writeLocalCache(userAKey, [recordInWindow('secret-cached', 155)])
    queryHandler = async () => { throw { code: 'PGRST301', message: 'JWT invalid' } }

    const view = renderHook(() => useBpRecords(7, PATIENT_A))
    await flush()

    expect(view.current.records).toEqual([])
    expect(view.current.isOfflineData).toBe(false)
    expect(view.current.cacheUpdatedAt).toBeNull()
    expect(view.current.error).toBe('登入已過期或沒有寫入權限，請重新登入')
    expect(stored.has(userAKey)).toBe(false)
    view.unmount()
  })

  test('clears cached records when the server returns an empty array so deleted records do not resurrect offline', async () => {
    const userAKey = patientScopedCacheKey('family-health-note.bp-records', PATIENT_A, 'user', 'user-a', 7)
    writeLocalCache(userAKey, [recordInWindow('deleted-record', 170)])
    queryHandler = async () => ({ data: [], error: null, status: 200 })

    const view = renderHook(() => useBpRecords(7, PATIENT_A))
    await flush()

    expect(view.current.records).toEqual([])
    expect(view.current.cacheUpdatedAt).toBeNull()
    expect(view.current.isOfflineData).toBe(false)
    expect(stored.has(userAKey)).toBe(false)

    // 模擬後續離線重新載入：已刪除紀錄不可復活。
    queryHandler = async () => ({ data: null, error: new TypeError('Failed to fetch'), status: 0 })
    await view.current.refetch()
    await flush()
    expect(view.current.records).toEqual([])
    expect(view.current.isOfflineData).toBe(false)
    view.unmount()
  })

  test('clears in-memory state and ignores an in-flight response when clearSessionPhiStorage fires', async () => {
    let releaseQuery!: (value: QueryResponse) => void
    queryHandler = () => new Promise<QueryResponse>(resolve => { releaseQuery = resolve })
    const userAKey = patientScopedCacheKey('family-health-note.bp-records', PATIENT_A, 'user', 'user-a', 7)
    writeLocalCache(userAKey, [recordInWindow('cached-before-logout', 148)])

    const view = renderHook(() => useBpRecords(7, PATIENT_A))
    await flush()
    expect(view.current.records.map(r => r.id)).toEqual(['cached-before-logout'])

    clearSessionPhiStorage()
    await flush()
    expect(view.current.records).toEqual([])
    expect(view.current.cacheUpdatedAt).toBeNull()
    expect(stored.has(userAKey)).toBe(false)

    releaseQuery({ data: [recordInWindow('late-response', 162)], error: null, status: 200 })
    await flush()
    expect(view.current.records).toEqual([])
    expect(stored.has(userAKey)).toBe(false)
    view.unmount()
  })

  test('retains same-account offline cache across transient AuthRetryableFetchError but fails closed after sign-out teardown', async () => {
    const userAKey = patientScopedCacheKey('family-health-note.bp-records', PATIENT_A, 'user', 'user-a', 7)
    queryHandler = async () => ({ data: [recordInWindow('verified-row', 130)], error: null, status: 200 })
    const initial = renderHook(() => useBpRecords(7, PATIENT_A))
    await flush()
    expect(initial.current.records.map(r => r.id)).toEqual(['verified-row'])

    // 模擬離線導致 token refresh 失敗（session: null + AuthRetryableFetchError）：同帳號仍可看快取。
    currentSession = null
    sessionError = Object.assign(new Error('TypeError: Failed to fetch'), { name: 'AuthRetryableFetchError', status: 0 })
    await initial.current.refetch()
    await flush()
    expect(initial.current.records.map(r => r.id)).toEqual(['verified-row'])
    expect(initial.current.isOfflineData).toBe(true)
    expect(initial.current.error).toBeNull()

    // 登出清理後必須清空受信任帳號身分與快取，後續 refresh 失敗不得再讀回快取。
    clearSessionPhiStorage()
    writeLocalCache(userAKey, [recordInWindow('stale-after-signout', 166)])
    await initial.current.refetch()
    await flush()
    expect(initial.current.records).toEqual([])
    expect(initial.current.isOfflineData).toBe(false)
    expect(initial.current.error).not.toBeNull()
    initial.unmount()
  })
})
