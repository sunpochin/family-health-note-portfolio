/*
檔案用途：驗證登出／刪帳集中式 PHI 清理模組（sessionPhiCleanup）會徹底清除新舊前綴的健康快取、
  離線寫入佇列、通知提示與血壓倒數暫存，同時保留裝置級非 PHI 設定與邀請接續 token。
所在層：tests/unit 安全與資料隔離測試層。
主要關聯：src/lib/sessionPhiCleanup.ts、src/lib/auth.ts、src/components/modals/DeleteAccountModal.tsx。
*/
import { afterEach, describe, expect, test } from 'bun:test'
import {
  clearSessionPhiStorage,
  getSessionTeardownGeneration,
  subscribeSessionTeardown,
} from '../../src/lib/sessionPhiCleanup'

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial))
  const storage = {
    get length() { return map.size },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value) },
    removeItem: (key: string) => { map.delete(key) },
    clear: () => { map.clear() },
  } as Storage
  return { map, storage }
}

const originalLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const originalSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')

afterEach(() => {
  if (originalLocal) Object.defineProperty(globalThis, 'localStorage', originalLocal)
  else Reflect.deleteProperty(globalThis, 'localStorage')
  if (originalSession) Object.defineProperty(globalThis, 'sessionStorage', originalSession)
  else Reflect.deleteProperty(globalThis, 'sessionStorage')
})

describe('clearSessionPhiStorage', () => {
  test('wipes all current and legacy #1554 PHI keys across localStorage and sessionStorage while keeping device preferences and invitation tokens', () => {
    const phiLocalEntries: Record<string, string> = {
      'family-health-note.bp-records-patient-p1-user-u1-7': '{"value":[{"id":"1"}],"savedAt":"2026-12-24T00:00:00Z"}',
      'bp-records-patient-p1-7': '{"value":[{"id":"legacy"}],"savedAt":"2026-12-24T00:00:00Z"}',
      'bp-records-missing-patient-7': '[]',
      'family-health-note.pending-blood-pressure.v1-patient-p1-a@example.com': '[{"id":"bp-1"}]',
      'jia-jian.pending-blood-pressure.v1-patient-p1-a@example.com': '[{"id":"bp-old"}]',
      'family-health-note.pending-medication-dose.v1-patient-p1-a@example.com': '[{"id":"med-1"}]',
      'jia-jian.pending-medication-dose.v1-patient-p1-a@example.com': '[{"id":"med-old"}]',
      'family-health-note.sequence-pending.v1:a%40example.com:p1:req-1': '{"request_id":"req-1"}',
      'jia-jian-log.sequence-pending.v1:a%40example.com:p1:req-old': '{"request_id":"req-old"}',
      'family-health-note.pending-blood-pressure.rejected-saves.v1-a@example.com-record-r1': '{"recordId":"r1"}',
      'jia-jian.pending-blood-pressure.rejected-saves.v1-a@example.com-record-r-old': '{"recordId":"r-old"}',
      'family-health-note.pending-blood-pressure.notify-problems.v2-a@example.com-patient-p1': '1',
      'jia-jian.pending-blood-pressure.notify-problems.v2-a@example.com-patient-p2': '1',
      'family-health-note.medication-queue-signal.v1:sig-1': '{"owner":"a@example.com","patientId":"p1","type":"superseded"}',
    }
    const preservedLocalEntries: Record<string, string> = {
      'family-health-note.app-lock': '{"enabled":true,"timeoutMinutes":5}',
      'jiajianlog.app-lock': '{"enabled":true,"timeoutMinutes":1}',
      'family-health-note.app-lock.last-background-at': '1700000000000',
      'jiajianlog.app-lock.last-background-at': '1700000000000',
      'bp-tracker.locale': 'id',
      'family-health-note.reading-scale': 'xlarge',
      'jiajianlog.reading-scale': 'large',
      'family-health-note.caregiver-density-mode': 'true',
      'family-health-note.pwa-install-dismissed-at': '1700000000000',
      'family-health-note.demo-state.v3': '{"version":3}',
    }
    const local = createMemoryStorage({ ...phiLocalEntries, ...preservedLocalEntries })

    const session = createMemoryStorage({
      'family-health-note.blood-pressure-measurement-session': '{"patientId":"p1","firstRecord":{"systolic":150,"diastolic":95,"pulse":80}}',
      'jia-jian-log-blood-pressure-measurement-session': '{"patientId":"p1","firstRecord":{"systolic":140,"diastolic":90,"pulse":70}}',
      'family-health-note.pending-caregiver-invitation': 'care-token',
      'jia-jian-log.pending-caregiver-invitation': 'legacy-care-token',
      'family-health-note.pending-patient-invitation': 'patient-token',
      'jia-jian-log.pending-patient-invitation': 'legacy-patient-token',
    })

    const beforeGeneration = getSessionTeardownGeneration()
    let notified = 0
    const unsubscribe = subscribeSessionTeardown(() => { notified += 1 })

    try {
      clearSessionPhiStorage({ localStorage: local.storage, sessionStorage: session.storage })
    } finally {
      unsubscribe()
    }

    expect(getSessionTeardownGeneration()).toBe(beforeGeneration + 1)
    expect(notified).toBe(1)

    for (const key of Object.keys(phiLocalEntries)) {
      expect(local.map.has(key)).toBe(false)
    }
    expect(Object.fromEntries(local.map.entries())).toEqual(preservedLocalEntries)

    expect(session.map.has('family-health-note.blood-pressure-measurement-session')).toBe(false)
    expect(session.map.has('jia-jian-log-blood-pressure-measurement-session')).toBe(false)
    expect(session.map.get('family-health-note.pending-caregiver-invitation')).toBe('care-token')
    expect(session.map.get('jia-jian-log.pending-caregiver-invitation')).toBe('legacy-care-token')
    expect(session.map.get('family-health-note.pending-patient-invitation')).toBe('patient-token')
    expect(session.map.get('jia-jian-log.pending-patient-invitation')).toBe('legacy-patient-token')
  })

  test('never throws when storage getters or methods fail and still invokes teardown listeners', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() { throw new Error('SecurityError') },
    })
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get() { throw new Error('SecurityError') },
    })
    let listenerCalls = 0
    const unsubscribe = subscribeSessionTeardown(() => { listenerCalls += 1 })
    const unsubscribeFailing = subscribeSessionTeardown(() => { throw new Error('listener boom') })
    try {
      expect(() => clearSessionPhiStorage()).not.toThrow()
      expect(listenerCalls).toBe(1)
    } finally {
      unsubscribe()
      unsubscribeFailing()
    }
  })
})
