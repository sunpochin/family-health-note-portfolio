/*
檔案用途：驗證瀏覽器本機儲存鍵名由舊名 jia-jian*／jiajianlog* 遷移至 family-health-note.* 的相容性、
  新鍵優先順序、寫入失敗保留舊鍵不刪，以及用藥順序待補送損毀舊資料 fail-closed 行為。
所在層：tests/unit；使用記憶體偽 Storage，不依賴瀏覽器或網路。
主要關聯：src/lib/storageKeyMigration.ts、src/lib/pendingWriteQueue.ts、
  src/features/vitals/lib/shellNoticeStore.ts、src/lib/medication/medicationSequencePending.ts。
*/
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readMigratedStorageValue, removeMigratedStorageKey, writeMigratedStorageValue } from '../../src/lib/storageKeyMigration'
import { readReadingScale } from '../../src/lib/readingScale'
import { readAppLockPreference } from '../../src/lib/preferences/appLockPreference'
import { readDailyCarePreference } from '../../src/lib/preferences/dailyCarePreferences'
import { readTrendExpanded, readTrendPeriod } from '../../src/lib/preferences/trendPreference'
import { hasCompletedOnboardingWizard } from '../../src/lib/onboardingWizard'
import { readPwaInstallDismissedAt } from '../../src/lib/pwaInstall'
import { readDemoModuleHandoff } from '../../src/lib/demoHandoff'
import { readBloodPressureMeasurementSession } from '../../src/lib/bloodPressureMeasurementSession'
import { readStoredCaregiverInvitationToken } from '../../src/lib/caregiverInvitations'
import { createPendingWriteQueue, type PendingWriteBase } from '../../src/lib/pendingWriteQueue'
import { createNotifyProblemsStore, createRejectedSavesStore } from '../../src/features/vitals/lib/bloodPressureShellNoticeStores'
import { clearPendingSequenceUse, markSequenceUseForReview, resolveSequenceUse, sequenceUseEvidence, type PendingSequenceUse } from '../../src/lib/medication/medicationSequencePending'
import { asPatientId } from '../../src/types/ids'

function createMemoryStorage(initial: Record<string, string> = {}, options: { throwOnSet?: boolean } = {}): Storage {
  const entries = new Map<string, string>(Object.entries(initial))
  return {
    get length() { return entries.size },
    key(index: number) { return [...entries.keys()][index] ?? null },
    getItem(k: string) { return entries.get(k) ?? null },
    setItem(k: string, v: string) {
      if (options.throwOnSet) throw new Error('QuotaExceededError')
      entries.set(k, v)
    },
    removeItem(k: string) { entries.delete(k) },
    clear() { entries.clear() },
  }
}

const originalLocalStorage = globalThis.localStorage
const originalWindow = globalThis.window

describe('storageKeyMigration helpers and layer adapters', () => {
  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: originalLocalStorage, configurable: true })
    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, 'window')
    } else {
      Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true })
    }
  })

  test('migrates legacy value to new key and removes legacy key on write success', () => {
    const store = createMemoryStorage({ 'legacy.key': 'abc' })
    expect(readMigratedStorageValue(store, 'new.key', 'legacy.key')).toBe('abc')
    expect(store.getItem('new.key')).toBe('abc')
    expect(store.getItem('legacy.key')).toBeNull()
  })

  test('prefers new key over stale legacy key without overwriting new key', () => {
    const store = createMemoryStorage({ 'new.key': 'fresh', 'legacy.key': 'stale' })
    expect(readMigratedStorageValue(store, 'new.key', 'legacy.key')).toBe('fresh')
    expect(store.getItem('new.key')).toBe('fresh')
  })

  test('preserves legacy key and returns its value when setItem throws during migration', () => {
    const store = createMemoryStorage({ 'legacy.key': 'keep-me' }, { throwOnSet: true })
    expect(readMigratedStorageValue(store, 'new.key', 'legacy.key')).toBe('keep-me')
    expect(store.getItem('legacy.key')).toBe('keep-me')
    expect(store.getItem('new.key')).toBeNull()
  })

  test('writeMigratedStorageValue and removeMigratedStorageKey clean up legacy keys', () => {
    const store = createMemoryStorage({ 'legacy.key': 'old' })
    writeMigratedStorageValue(store, 'new.key', 'legacy.key', 'next')
    expect(store.getItem('new.key')).toBe('next')
    expect(store.getItem('legacy.key')).toBeNull()
    store.setItem('legacy.key', 'stale')
    expect(removeMigratedStorageKey(store, 'new.key', 'legacy.key')).toBe(true)
    expect(store.length).toBe(0)
  })

  test('preferences and single-key adapters transparently migrate from legacy keys', () => {
    const patientId = '00000000-0000-4000-8000-000000000001'
    const local = createMemoryStorage({
      'jiajianlog.reading-scale': 'large',
      'jiajianlog.app-lock': JSON.stringify({ enabled: true, timeoutMinutes: 15 }),
      'jiajianlog.daily-care-visibility': JSON.stringify({ [patientId]: { bloodPressure: true, useCustomTemplate: true } }),
      'jiajianlog.trend-period': '28',
      'jiajianlog.trend-expanded': JSON.stringify({ bloodPressure: true }),
      'jiajianlog.onboarding-wizard-completed': JSON.stringify([patientId]),
      'jia-jian-log.pwa-install-dismissed-at': '1700000000000',
      'jiajianlog.demo-handoff.v1': JSON.stringify({ moduleIds: ['bloodPressure'], useCustomTemplate: false, capturedAt: '2026-10-01T00:00:00Z' }),
    })
    const session = createMemoryStorage({
      'jia-jian-log-blood-pressure-measurement-session': JSON.stringify({
        patientId,
        sessionKey: 'k1',
        deadline: 12345,
        firstRecord: { systolic: 120, diastolic: 80, pulse: 70 },
      }),
      'jia-jian-log.pending-caregiver-invitation': 'a'.repeat(64),
    })
    Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true })
    Object.defineProperty(globalThis, 'window', { value: { sessionStorage: session }, configurable: true })

    expect(readReadingScale()).toBe('large')
    expect(local.getItem('family-health-note.reading-scale')).toBe('large')
    expect(local.getItem('jiajianlog.reading-scale')).toBeNull()

    expect(readAppLockPreference()).toEqual({ enabled: true, timeoutMinutes: 15 })
    expect(local.getItem('family-health-note.app-lock')).not.toBeNull()

    expect(readDailyCarePreference(patientId).useCustomTemplate).toBe(true)
    expect(local.getItem('family-health-note.daily-care-visibility')).not.toBeNull()

    expect(readTrendPeriod()).toBe(28)
    expect(readTrendExpanded('bloodPressure')).toBe(true)
    expect(hasCompletedOnboardingWizard(patientId)).toBe(true)
    expect(readPwaInstallDismissedAt(local)).toBe(1700000000000)
    expect(readDemoModuleHandoff()?.moduleIds).toEqual(['bloodPressure'])

    expect(readBloodPressureMeasurementSession()?.patientId).toBe(patientId)
    expect(session.getItem('family-health-note.blood-pressure-measurement-session')).not.toBeNull()
    expect(session.getItem('jia-jian-log-blood-pressure-measurement-session')).toBeNull()

    expect(readStoredCaregiverInvitationToken()).toBe('a'.repeat(64))
    expect(session.getItem('family-health-note.pending-caregiver-invitation')).toBe('a'.repeat(64))
  })
})

describe('pendingWriteQueue legacy namespace migration', () => {
  type TestRecord = PendingWriteBase & { value: number }
  const patientId = asPatientId('00000000-0000-4000-8000-000000000001')
  const owner = 'caregiver@example.test'

  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: createMemoryStorage(), configurable: true })
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: originalLocalStorage, configurable: true })
  })

  function makeQueue() {
    return createPendingWriteQueue<TestRecord>({
      namespace: 'family-health-note.pending-test.v1',
      legacyNamespace: 'jia-jian.pending-test.v1',
      logLabel: 'test pending queue',
      isValid: (v): v is TestRecord => typeof v === 'object' && v !== null && typeof (v as TestRecord).id === 'string',
    })
  }

  test('read and readAll merge legacy and new buckets in memory without mutating storage', () => {
    const legacyKey = `jia-jian.pending-test.v1-patient-${patientId}-${owner}`
    const newKey = `family-health-note.pending-test.v1-patient-${patientId}-${owner}`
    const legacyPayload = JSON.stringify([
      { id: 'r1', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:00:00Z', value: 1 },
      { id: 'r2', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:01:00Z', value: 2 },
    ])
    const newPayload = JSON.stringify([
      { id: 'r2', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:01:00Z', value: 20 },
    ])
    const store = createMemoryStorage({
      [legacyKey]: legacyPayload,
      [newKey]: newPayload,
    })
    Object.defineProperty(globalThis, 'localStorage', { value: store, configurable: true })
    const queue = makeQueue()
    expect(queue.isStorageKey(legacyKey)).toBe(true)
    expect(queue.isStorageKey(newKey)).toBe(true)

    const items = queue.readAll(owner)
    expect(items.map(i => [i.id, i.value])).toEqual([['r1', 1], ['r2', 20]])
    expect(store.getItem(legacyKey)).toBe(legacyPayload)
    expect(store.getItem(newKey)).toBe(newPayload)
  })

  test('does not let an uncoordinated readAll erase a record enqueued concurrently by another tab', () => {
    const legacyKey = `jia-jian.pending-test.v1-patient-${patientId}-${owner}`
    const newKey = `family-health-note.pending-test.v1-patient-${patientId}-${owner}`
    const store = createMemoryStorage({
      [legacyKey]: JSON.stringify([
        { id: 'r1', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:00:00Z', value: 1 },
      ]),
    })
    Object.defineProperty(globalThis, 'localStorage', { value: store, configurable: true })
    const tabAQueue = makeQueue()
    const tabBQueue = makeQueue()

    // 模擬 Tab A 初始化時無鎖讀取舊佇列、同時 Tab B 寫入新紀錄完成遷移。
    expect(tabAQueue.readAll(owner).map(i => i.id)).toEqual(['r1'])
    expect(tabBQueue.enqueue({ id: 'r2', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:02:00Z', value: 2 })).toBe(true)
    expect(tabAQueue.readAll(owner).map(i => i.id)).toEqual(['r1', 'r2'])

    expect(store.getItem(legacyKey)).toBeNull()
    expect(JSON.parse(store.getItem(newKey) ?? '[]').map((i: TestRecord) => i.id)).toEqual(['r1', 'r2'])
  })

  test('enqueue, remove, and flush migrate merged records to new key and remove legacy key', async () => {
    const legacyKey = `jia-jian.pending-test.v1-patient-${patientId}-${owner}`
    const newKey = `family-health-note.pending-test.v1-patient-${patientId}-${owner}`

    // 1. enqueue 合併舊鍵與新鍵（同 id 以新鍵為準）並清除舊鍵。
    const storeEnqueue = createMemoryStorage({
      [legacyKey]: JSON.stringify([
        { id: 'r1', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:00:00Z', value: 1 },
        { id: 'r2', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:01:00Z', value: 2 },
      ]),
      [newKey]: JSON.stringify([
        { id: 'r2', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:01:00Z', value: 20 },
      ]),
    })
    Object.defineProperty(globalThis, 'localStorage', { value: storeEnqueue, configurable: true })
    const queue = makeQueue()
    expect(queue.enqueue({ id: 'r3', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:02:00Z', value: 3 })).toBe(true)
    expect(storeEnqueue.getItem(legacyKey)).toBeNull()
    expect(JSON.parse(storeEnqueue.getItem(newKey) ?? '[]').map((i: TestRecord) => [i.id, i.value])).toEqual([
      ['r1', 1],
      ['r2', 20],
      ['r3', 3],
    ])

    // 2. remove 在遷移時保留其餘舊紀錄並清除舊鍵。
    const storeRemove = createMemoryStorage({
      [legacyKey]: JSON.stringify([
        { id: 'r1', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:00:00Z', value: 1 },
        { id: 'r2', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:01:00Z', value: 2 },
      ]),
    })
    Object.defineProperty(globalThis, 'localStorage', { value: storeRemove, configurable: true })
    expect(queue.remove({ id: 'r1', patient_id: patientId, recorded_by: owner })).toBe(true)
    expect(storeRemove.getItem(legacyKey)).toBeNull()
    expect(JSON.parse(storeRemove.getItem(newKey) ?? '[]').map((i: TestRecord) => i.id)).toEqual(['r2'])

    // 3. flush 成功寫回並清除舊鍵。
    const storeFlush = createMemoryStorage({
      [legacyKey]: JSON.stringify([
        { id: 'r1', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:00:00Z', value: 1 },
      ]),
    })
    Object.defineProperty(globalThis, 'localStorage', { value: storeFlush, configurable: true })
    const sent: string[] = []
    const flushResult = await queue.flush({
      patientId,
      recordedBy: owner,
      save: async record => { sent.push(record.id) },
    })
    expect(sent).toEqual(['r1'])
    expect(flushResult.remaining).toEqual([])
    expect(storeFlush.getItem(legacyKey)).toBeNull()
  })

  test('keeps legacy bucket intact when setItem throws during enqueue or remove migration', () => {
    const legacyKey = `jia-jian.pending-test.v1-patient-${patientId}-${owner}`
    const payload = JSON.stringify([
      { id: 'r1', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:00:00Z', value: 1 },
    ])
    const store = createMemoryStorage({ [legacyKey]: payload }, { throwOnSet: true })
    Object.defineProperty(globalThis, 'localStorage', { value: store, configurable: true })
    const queue = makeQueue()
    expect(queue.enqueue({ id: 'r2', patient_id: patientId, recorded_by: owner, queued_at: '2026-10-01T00:01:00Z', value: 2 })).toBe(false)
    expect(queue.remove({ id: 'r1', patient_id: patientId, recorded_by: owner })).toBe(false)
    expect(store.getItem(legacyKey)).toBe(payload)
    expect(queue.read(patientId, owner)).toHaveLength(1)
  })
})

describe('shellNoticeStore and sequencePending legacy migration', () => {
  const owner = 'owner@example.test'

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: originalLocalStorage, configurable: true })
  })

  test('migrates legacy rejected-saves and notify-problems keys without duplication', () => {
    const legacyRejected = `jia-jian.pending-blood-pressure.rejected-saves.v1-${owner}-record-rec-1`
    const legacyNotify = `jia-jian.pending-blood-pressure.notify-problems.v2-${owner}-patient-pat-1`
    const store = createMemoryStorage({
      [legacyRejected]: JSON.stringify({
        recordId: 'rec-1',
        patientId: 'pat-1',
        error: { message: 'denied' },
        limitBlockedReading: null,
        at: 100,
      }),
      [legacyNotify]: '1',
    })
    Object.defineProperty(globalThis, 'localStorage', { value: store, configurable: true })

    const rejected = createRejectedSavesStore(owner)
    expect(rejected.readAll()?.map(r => r.recordId)).toEqual(['rec-1'])
    expect(store.getItem(legacyRejected)).toBeNull()
    expect(store.getItem(`family-health-note.pending-blood-pressure.rejected-saves.v1-${owner}-record-rec-1`)).not.toBeNull()

    const notify = createNotifyProblemsStore(owner)
    expect(notify.readAll()).toEqual(['pat-1'])
    expect(store.getItem(legacyNotify)).toBeNull()
    expect(store.getItem(`family-health-note.pending-blood-pressure.notify-problems.v2-${owner}-patient-pat-1`)).toBe('1')
  })

  test('migrates valid legacy sequence-pending entry and still fails closed on corrupt legacy entry', () => {
    const item: PendingSequenceUse = {
      owner,
      patient_id: 'pat-1',
      run_id: 'run-1',
      step: 0,
      request_id: 'req-1',
      taken_at: '2026-10-22T00:00:00Z',
      reason: 'Synthetic',
    }
    const legacyKey = `jia-jian-log.sequence-pending.v1:${encodeURIComponent(owner)}:pat-1:req-1`
    const newKey = `family-health-note.sequence-pending.v1:${encodeURIComponent(owner)}:pat-1:req-1`

    const validStore = createMemoryStorage({ [legacyKey]: JSON.stringify(item) })
    expect(sequenceUseEvidence(owner, 'pat-1', validStore)).toEqual([item])
    expect(validStore.getItem(newKey)).not.toBeNull()
    expect(validStore.getItem(legacyKey)).toBeNull()

    // 若搬遷前就呼叫 CAS（寫入失敗情境），仍能操作舊鍵並轉存至新鍵。
    const fallbackStore = createMemoryStorage({ [legacyKey]: JSON.stringify(item) })
    markSequenceUseForReview(item, 'rpc_failed', fallbackStore)
    expect(fallbackStore.getItem(legacyKey)).toBeNull()
    const marked = sequenceUseEvidence(owner, 'pat-1', fallbackStore)[0]!
    expect(marked.status).toBe('review')
    resolveSequenceUse(marked, 'verified', fallbackStore)
    const resolved = sequenceUseEvidence(owner, 'pat-1', fallbackStore)[0]!
    expect(resolved.status).toBe('resolved')
    clearPendingSequenceUse(resolved, fallbackStore)
    expect(fallbackStore.length).toBe(0)

    const corruptStore = createMemoryStorage({ [legacyKey]: '{corrupt-json' })
    expect(() => sequenceUseEvidence(owner, 'pat-1', corruptStore)).toThrow('sequence_pending_storage_invalid')
  })

  test('rejects stale CAS operations against legacy key when new key already exists with a newer snapshot', () => {
    const baseItem: PendingSequenceUse = {
      owner,
      patient_id: 'pat-1',
      run_id: 'run-1',
      step: 0,
      request_id: 'req-1',
      taken_at: '2026-10-22T00:00:00Z',
      reason: 'Synthetic',
    }
    const oldReview: PendingSequenceUse = { ...baseItem, status: 'review', failure_code: 'OLD_CODE' }
    const newReview: PendingSequenceUse = { ...baseItem, status: 'review', failure_code: 'NEW_CODE' }
    const legacyKey = `jia-jian-log.sequence-pending.v1:${encodeURIComponent(owner)}:pat-1:req-1`
    const newKey = `family-health-note.sequence-pending.v1:${encodeURIComponent(owner)}:pat-1:req-1`
    const newPayload = JSON.stringify(newReview)
    const store = createMemoryStorage({
      [legacyKey]: JSON.stringify(oldReview),
      [newKey]: newPayload,
    })

    expect(() => resolveSequenceUse(oldReview, 'attempt resolve', store)).toThrow('sequence_review_changed')
    expect(store.getItem(newKey)).toBe(newPayload)

    markSequenceUseForReview(oldReview, 'OTHER', store)
    expect(store.getItem(newKey)).toBe(newPayload)

    clearPendingSequenceUse(oldReview, store)
    expect(store.getItem(newKey)).toBe(newPayload)
  })
})
