/*
檔案用途：驗證血壓 pending queue 的病人／帳號隔離、重試保留與本機去重契約。
所在層：tests/unit；保護離線時健康數值不因一次網路錯誤消失，也不會送到另一位病人。
主要關聯：src/lib/bloodPressurePendingQueue.ts、InputPage 與 DailyBloodPressureRecords。
*/
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  enqueuePendingBloodPressureRecord,
  flushAllPendingBloodPressureRecords,
  flushPendingBloodPressureRecords,
  pendingBloodPressureRecordToView,
  readPendingBloodPressureRecords,
} from '../../src/lib/bloodPressurePendingQueue'

const originalLocalStorage = globalThis.localStorage
const values = new Map<string, string>()
let storageReadFails = false
let storageWriteFails = false

function installStorage() {
  values.clear()
  storageReadFails = false
  storageWriteFails = false
  ;(globalThis as typeof globalThis & { localStorage: Storage }).localStorage = {
    get length() { return values.size },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => {
      if (storageReadFails) throw new Error('storage read blocked')
      return values.get(key) ?? null
    },
    setItem: (key, value) => {
      if (storageWriteFails) throw new Error('storage write blocked')
      values.set(key, value)
    },
    removeItem: key => { values.delete(key) },
  } as Storage
}

const pendingRecord = (overrides: Partial<Parameters<typeof enqueuePendingBloodPressureRecord>[0]> = {}) => ({
  id: 'record-1',
  systolic: 132,
  diastolic: 78,
  pulse: 72,
  measured_at: '2026-08-22T03:00:00.000Z',
  source: 'manual_web',
  patient_id: 'patient-a',
  recorded_by: 'care@example.com',
  queued_at: '2026-08-22T03:01:00.000Z',
  ...overrides,
})

beforeEach(installStorage)
afterEach(() => {
  if (originalLocalStorage) {
    ;(globalThis as typeof globalThis & { localStorage: Storage }).localStorage = originalLocalStorage
  } else {
    delete (globalThis as typeof globalThis & { localStorage?: Storage }).localStorage
  }
})

describe('blood pressure pending queue', () => {
  test('keeps patient and account scopes separate and exposes an explicit pending view id', () => {
    expect(enqueuePendingBloodPressureRecord(pendingRecord())).toBe(true)
    expect(enqueuePendingBloodPressureRecord(pendingRecord({ id: 'record-2', patient_id: 'patient-b' }))).toBe(true)
    expect(enqueuePendingBloodPressureRecord(pendingRecord({ id: 'record-3', recorded_by: 'other@example.com' }))).toBe(true)

    expect(readPendingBloodPressureRecords('patient-a', 'CARE@example.com')).toHaveLength(1)
    expect(readPendingBloodPressureRecords('patient-b', 'care@example.com')).toHaveLength(1)
    expect(readPendingBloodPressureRecords('patient-a', 'other@example.com')).toHaveLength(1)
    expect(pendingBloodPressureRecordToView(pendingRecord()).id).toBe('pending-bp-record-1')
  })

  test('upserts the same client id instead of duplicating a retried measurement', () => {
    expect(enqueuePendingBloodPressureRecord(pendingRecord())).toBe(true)
    expect(enqueuePendingBloodPressureRecord(pendingRecord({ systolic: 135 }))).toBe(true)
    expect(readPendingBloodPressureRecords('patient-a', 'care@example.com')).toEqual([pendingRecord({ systolic: 135 })])
  })

  test('treats unavailable localStorage as an empty queue and reports failed writes', () => {
    // 私密瀏覽或儲存配額不足時，離線佇列不能假裝保存成功，也不能讓量測頁直接崩潰。
    storageReadFails = true
    expect(readPendingBloodPressureRecords('patient-a', 'care@example.com')).toEqual([])
    storageReadFails = false
    storageWriteFails = true
    expect(enqueuePendingBloodPressureRecord(pendingRecord())).toBe(false)
  })

  test('flushes in order and removes only records confirmed by the saver', async () => {
    enqueuePendingBloodPressureRecord(pendingRecord())
    enqueuePendingBloodPressureRecord(pendingRecord({ id: 'record-2', queued_at: '2026-08-22T03:02:00.000Z' }))
    const saved: string[] = []
    const result = await flushPendingBloodPressureRecords({
      patientId: 'patient-a',
      recordedBy: 'care@example.com',
      save: async record => { saved.push(record.id) },
    })

    expect(saved).toEqual(['record-1', 'record-2'])
    expect(result.blocked).toBe(false)
    expect(result.synced.map(record => record.id)).toEqual(saved)
    expect(result.remaining).toEqual([])
  })

  test('keeps the failed record and later records in order for a future retry', async () => {
    enqueuePendingBloodPressureRecord(pendingRecord())
    enqueuePendingBloodPressureRecord(pendingRecord({ id: 'record-2', queued_at: '2026-08-22T03:02:00.000Z' }))
    const result = await flushPendingBloodPressureRecords({
      patientId: 'patient-a',
      recordedBy: 'care@example.com',
      save: async () => { throw new TypeError('Failed to fetch') },
    })

    expect(result.blocked).toBe(true)
    expect(result.synced).toEqual([])
    expect(result.remaining.map(record => record.id)).toEqual(['record-1', 'record-2'])
  })

  test('treats the supabase-js offline error as temporary and stops before later records (issue #1116)', async () => {
    enqueuePendingBloodPressureRecord(pendingRecord())
    enqueuePendingBloodPressureRecord(pendingRecord({ id: 'record-2', queued_at: '2026-08-22T03:02:00.000Z' }))
    const attempted: string[] = []
    const result = await flushPendingBloodPressureRecords({
      patientId: 'patient-a',
      recordedBy: 'care@example.com',
      save: async record => {
        attempted.push(record.id)
        // insertBloodPressureRecord 斷線時丟出的就是這個形狀（postgrest-js 吞掉 TypeError、status 0）。
        throw { message: 'TypeError: Failed to fetch', details: '', hint: '', code: '', status: 0 }
      },
    })

    // 斷線時後面幾筆也一定失敗；先停下來保留順序，不要一次把整個佇列都打一遍。
    expect(attempted).toEqual(['record-1'])
    expect(result.blocked).toBe(true)
    expect(result.remaining.map(record => record.id)).toEqual(['record-1', 'record-2'])
  })

  test('skips a permanently failing record so later measurements still sync', async () => {
    enqueuePendingBloodPressureRecord(pendingRecord())
    enqueuePendingBloodPressureRecord(pendingRecord({ id: 'record-2', queued_at: '2026-08-22T03:02:00.000Z' }))
    const saved: string[] = []
    const result = await flushPendingBloodPressureRecords({
      patientId: 'patient-a',
      recordedBy: 'care@example.com',
      save: async record => {
        if (record.id === 'record-1') throw { code: '42501', message: 'permission denied' }
        saved.push(record.id)
      },
    })

    expect(saved).toEqual(['record-2'])
    expect(result.blocked).toBe(true)
    expect(result.synced.map(record => record.id)).toEqual(['record-2'])
    expect(result.remaining.map(record => record.id)).toEqual(['record-1'])
  })

  test('stops flush and flushAll immediately when shouldContinue returns false', async () => {
    enqueuePendingBloodPressureRecord(pendingRecord({ id: 'record-1', patient_id: 'patient-a' }))
    enqueuePendingBloodPressureRecord(pendingRecord({ id: 'record-2', patient_id: 'patient-a', queued_at: '2026-08-22T03:02:00.000Z' }))
    enqueuePendingBloodPressureRecord(pendingRecord({ id: 'record-3', patient_id: 'patient-b', queued_at: '2026-08-22T03:03:00.000Z' }))

    let allowContinue = true
    const savedSingle: string[] = []
    const singleResult = await flushPendingBloodPressureRecords({
      patientId: 'patient-a',
      recordedBy: 'care@example.com',
      shouldContinue: () => allowContinue,
      save: async record => {
        savedSingle.push(record.id)
        allowContinue = false
      },
    })
    expect(savedSingle).toEqual(['record-1'])
    expect(singleResult.synced.map(record => record.id)).toEqual(['record-1'])
    expect(singleResult.remaining.map(record => record.id)).toEqual(['record-2'])

    allowContinue = true
    const savedAll: string[] = []
    const allResult = await flushAllPendingBloodPressureRecords({
      recordedBy: 'care@example.com',
      firstPatientId: 'patient-a',
      shouldContinue: () => allowContinue,
      save: async record => {
        savedAll.push(record.id)
        allowContinue = false
      },
    })
    expect(savedAll).toEqual(['record-2'])
    expect(allResult.synced.map(record => record.id)).toEqual(['record-2'])
    expect(allResult.remaining.map(record => record.id)).toEqual(['record-3'])
  })
})
