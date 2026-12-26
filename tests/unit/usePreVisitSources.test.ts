/*
檔案用途：驗證 usePreVisitSources 在切換 patientId／selectedDays、基線血壓載入中或混入他人物件、
遲到舊回應與整批讀取例外時，能同步隔離並回傳正確的來源歸屬與錯誤狀態。
所在層：tests/unit 單元測試層。
主要關聯：src/features/vitals/hooks/usePreVisitSources.ts、src/lib/preVisitSources.ts。
*/
import { describe, expect, mock, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import type { BpRecord, PatientLabResult } from '../../src/types/database'
import type { CareDueReminder } from '../../src/lib/careDueReminders'
import type { PreVisitSources } from '../../src/lib/preVisitSources'
import type { UsePreVisitSourcesResult } from '../../src/features/vitals/hooks/usePreVisitSources'
import type { PatientId } from '../../src/types/ids'

installReactHookHarness()

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const actualPreVisitSources = await import('../../src/lib/preVisitSources')

let readPreVisitMock: (patientId: string, sinceIso: string, untilIso: string) => Promise<PreVisitSources> = async () => emptySources()
let bpMockState: { records: BpRecord[]; loading: boolean; error: string | null } = { records: [], loading: false, error: null }

mock.module('../../src/lib/preVisitSources', () => ({
  ...actualPreVisitSources,
  readPreVisitSources: (patientId: string, sinceIso: string, untilIso: string) => readPreVisitMock(patientId, sinceIso, untilIso),
}))

mock.module('../../src/hooks/useBpRecords', () => ({
  useBpRecords: () => ({
    records: bpMockState.records,
    loading: bpMockState.loading,
    error: bpMockState.error,
    isOfflineData: false,
    cacheUpdatedAt: null,
    refetch: () => {},
  }),
}))

const { usePreVisitSources } = await import('../../src/features/vitals/hooks/usePreVisitSources')

function emptySources(): PreVisitSources {
  return {
    medicationChanges: { status: 'ok', data: [] },
    timelineEntries: { status: 'ok', data: [] },
    dueReminders: { status: 'ok', data: [] },
    labResults: { status: 'ok', data: [] },
  }
}

function bpRecord(patientId: string, id: string): BpRecord {
  return {
    id,
    systolic: 128,
    diastolic: 80,
    pulse: 68,
    measured_at: new Date().toISOString(),
    source: 'manual',
    recorded_by: 'caregiver@example.com',
    patient_id: patientId,
    created_at: new Date().toISOString(),
  }
}

function dueReminder(patientId: string, id: string): CareDueReminder {
  return {
    id,
    patient_id: patientId,
    reminder_type: 'medication_refill',
    medication_plan_id: null,
    days_supply: 30,
    start_date: '2026-11-01',
    due_date: '2026-12-01',
    threshold_days: 7,
    status: 'active',
    completed_at: null,
    created_by_user_id: null,
    related_entry_id: null,
    related_lab_result_id: null,
    visit_department: null,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-01T00:00:00.000Z',
  }
}

function labResult(patientId: string, id: string): PatientLabResult {
  return {
    id,
    patient_id: patientId,
    item_code: 'K',
    value: 3.1,
    unit: 'mmol/L',
    reference_low: 3.5,
    reference_high: 5.1,
    sampled_at: new Date().toISOString(),
    institution: null,
    notes: null,
    source: 'manual',
    source_fingerprint: null,
    recorded_by: 'caregiver@example.com',
    created_at: new Date().toISOString(),
  }
}

async function settle() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

describe('usePreVisitSources 跨病人隔離', () => {
  test('切換 patientId 的第一個 render frame（effect 執行前）即同步回傳空資料與 loading: true', async () => {
    const reqA = deferred<PreVisitSources>()
    const reqB = deferred<PreVisitSources>()
    readPreVisitMock = (patientId) => (patientId === 'patient-a' ? reqA.promise : reqB.promise)
    bpMockState = { records: [bpRecord('patient-a', 'bp-a')], loading: false, error: null }

    let patientId: PatientId = 'patient-a'
    const frames: UsePreVisitSourcesResult[] = []
    const view = renderHook(() => {
      const result = usePreVisitSources(patientId, 7)
      frames.push(result)
      return result
    })

    reqA.resolve({
      medicationChanges: { status: 'unavailable', data: [] },
      timelineEntries: { status: 'ok', data: [] },
      dueReminders: { status: 'ok', data: [dueReminder('patient-a', 'rem-a')] },
      labResults: { status: 'ok', data: [labResult('patient-a', 'lab-a')] },
    })
    await settle()
    const loadedA = view.rerender()
    expect(loadedA.loading).toBe(false)
    expect(loadedA.patientId).toBe('patient-a')
    expect(loadedA.dueReminders.map(r => r.id)).toEqual(['rem-a'])
    expect(loadedA.labResults.map(r => r.id)).toEqual(['lab-a'])
    expect(loadedA.sourceStatus.medicationChanges).toBe('unavailable')
    expect(loadedA.window.start).not.toBe('')

    // 切到已命中本地血壓快取（loading: false）的病人 B；preVisitSources B 尚未回來。
    patientId = 'patient-b'
    bpMockState = { records: [bpRecord('patient-b', 'bp-b')], loading: false, error: null }
    frames.length = 0
    const afterSwitch = view.rerender()

    // frames[0] 是在 useEffect 尚未跑之前的第一個 render frame，絕不能出現病人 A 任何狀態。
    for (const frame of [frames[0], afterSwitch]) {
      expect(frame.loading).toBe(true)
      expect(frame.patientId).toBeNull()
      expect(frame.events).toEqual([])
      expect(frame.dueReminders).toEqual([])
      expect(frame.labResults).toEqual([])
      expect(frame.baselineRecords).toEqual([])
      expect(frame.window).toEqual({ start: '', end: '' })
      expect(frame.sourceStatus.medicationChanges).toBe('ok')
      expect(frame.error).toBeNull()
    }

    reqB.resolve({
      medicationChanges: { status: 'ok', data: [] },
      timelineEntries: { status: 'ok', data: [] },
      dueReminders: { status: 'ok', data: [dueReminder('patient-b', 'rem-b')] },
      labResults: { status: 'ok', data: [labResult('patient-b', 'lab-b')] },
    })
    await settle()
    const loadedB = view.rerender()
    expect(loadedB.loading).toBe(false)
    expect(loadedB.patientId).toBe('patient-b')
    expect(loadedB.dueReminders.map(r => r.id)).toEqual(['rem-b'])
    expect(loadedB.labResults.map(r => r.id)).toEqual(['lab-b'])
    expect(loadedB.baselineRecords.map(r => r.id)).toEqual(['bp-b'])
    view.unmount()
  })

  test('切換天數也會立即重置舊視窗資料，且遲到的舊病人回應不會覆蓋新病人', async () => {
    const reqA = deferred<PreVisitSources>()
    const reqB = deferred<PreVisitSources>()
    const reqB30 = deferred<PreVisitSources>()
    readPreVisitMock = (patientId, sinceIso, untilIso) => {
      if (patientId === 'patient-a') return reqA.promise
      const spanDays = (Date.parse(untilIso) - Date.parse(sinceIso)) / (24 * 60 * 60 * 1000)
      return spanDays > 10 ? reqB30.promise : reqB.promise
    }
    bpMockState = { records: [bpRecord('patient-b', 'bp-b')], loading: false, error: null }

    let patientId: PatientId = 'patient-a'
    let days = 7
    const view = renderHook(() => usePreVisitSources(patientId, days))

    // 在 A 尚未回來時就切去 B，並讓 B 先回來、A 晚回來。
    patientId = 'patient-b'
    view.rerender()
    reqB.resolve({
      medicationChanges: { status: 'ok', data: [] },
      timelineEntries: { status: 'ok', data: [] },
      dueReminders: { status: 'ok', data: [dueReminder('patient-b', 'rem-b')] },
      labResults: { status: 'ok', data: [] },
    })
    await settle()
    reqA.resolve({
      medicationChanges: { status: 'ok', data: [] },
      timelineEntries: { status: 'ok', data: [] },
      dueReminders: { status: 'ok', data: [dueReminder('patient-a', 'rem-a-late')] },
      labResults: { status: 'ok', data: [] },
    })
    await settle()
    const loadedB = view.rerender()
    expect(loadedB.patientId).toBe('patient-b')
    expect(loadedB.dueReminders.map(r => r.id)).toEqual(['rem-b'])

    // 切換天數必須同步清空 7 天舊資料並進入 loading。
    days = 30
    const switchingDays = view.rerender()
    expect(switchingDays.loading).toBe(true)
    expect(switchingDays.patientId).toBeNull()
    expect(switchingDays.dueReminders).toEqual([])
    expect(switchingDays.window).toEqual({ start: '', end: '' })
    view.unmount()
  })

  test('baselineRecords 載入中會維持 loading，且混入其他 patient_id 的紀錄會被過濾掉', async () => {
    readPreVisitMock = async () => emptySources()
    bpMockState = { records: [bpRecord('patient-a', 'bp-a')], loading: true, error: null }

    const view = renderHook(() => usePreVisitSources('patient-b', 7))
    await settle()
    const stillWaitingBaseline = view.rerender()
    expect(stillWaitingBaseline.loading).toBe(true)
    expect(stillWaitingBaseline.patientId).toBeNull()
    expect(stillWaitingBaseline.baselineRecords).toEqual([])

    bpMockState = {
      records: [bpRecord('patient-a', 'bp-a-stale'), bpRecord('patient-b', 'bp-b-ok')],
      loading: false,
      error: null,
    }
    const ready = view.rerender()
    expect(ready.loading).toBe(false)
    expect(ready.patientId).toBe('patient-b')
    expect(ready.baselineRecords.map(r => r.id)).toEqual(['bp-b-ok'])
    view.unmount()
  })

  test('readPreVisitSources 拋錯時不卡 loading，回報 unavailable 與 error 並支援 reload 恢復', async () => {
    let shouldFail = true
    readPreVisitMock = async () => {
      if (shouldFail) throw new Error('network exploded')
      return {
        ...emptySources(),
        dueReminders: { status: 'ok', data: [dueReminder('patient-b', 'rem-b-ok')] },
      }
    }
    bpMockState = { records: [bpRecord('patient-b', 'bp-b')], loading: false, error: null }

    const view = renderHook(() => usePreVisitSources('patient-b', 7))
    await settle()
    const failed = view.rerender()
    expect(failed.loading).toBe(false)
    expect(failed.patientId).toBe('patient-b')
    expect(failed.error).not.toBeNull()
    expect(failed.events).toEqual([])
    expect(failed.dueReminders).toEqual([])
    expect(failed.labResults).toEqual([])
    expect(failed.sourceStatus).toEqual({
      medicationChanges: 'unavailable',
      timelineEntries: 'unavailable',
      dueReminders: 'unavailable',
      labResults: 'unavailable',
    })

    shouldFail = false
    view.act(() => failed.reload())
    await settle()
    const recovered = view.rerender()
    expect(recovered.loading).toBe(false)
    expect(recovered.error).toBeNull()
    expect(recovered.dueReminders.map(r => r.id)).toEqual(['rem-b-ok'])
    view.unmount()
  })
})
