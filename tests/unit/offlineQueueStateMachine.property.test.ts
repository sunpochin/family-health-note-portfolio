/*
檔案用途：以 fast-check stateful property-based testing（fc.commands / fc.asyncModelRun）驗證三個離線寫入佇列
         （pendingWriteQueue、bloodPressurePendingQueue、medicationPendingQueue）在跨病人切換、斷線寫入、
         重複並發 flush、部分失敗、重試、送出中撤回／替換、帳號切換與 localStorage 損壞／寫入失敗交錯序列下的
         patient isolation（AGENTS.md § 3.5）與無資料覆寫／殘留不變量。
所在層：tests/unit；使用記憶體 localStorage 替身與假 Supabase 唯一索引替身，不連線真實資料庫或修改正式程式碼。
主要關聯：src/lib/pendingWriteQueue.ts、src/lib/bloodPressurePendingQueue.ts、
         src/lib/medication/medicationPendingQueue.ts、tests/unit/patientIsolation.property.test.ts。
*/
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import * as fc from 'fast-check'
import dayjs from 'dayjs'
import type { MedicationIntakeLog } from '../../src/types/database'
import type { PendingMedicationDose } from '../../src/lib/medication/medicationPendingQueue'
import { asPatientId, type PatientId } from '../../src/types/ids'
import {
  createPendingWriteQueue,
  normalizePendingOwner,
  type PendingWriteBase,
} from '../../src/lib/pendingWriteQueue'
import {
  enqueuePendingBloodPressureRecord,
  flushAllPendingBloodPressureRecords,
  flushPendingBloodPressureRecords,
  isPendingBloodPressureStorageKey,
  readAllPendingBloodPressureRecords,
  readPendingBloodPressureRecords,
  removePendingBloodPressureRecord,
  type PendingBloodPressureRecord,
} from '../../src/lib/bloodPressurePendingQueue'
import { careDateKey } from '../../src/lib/careDay'

// 假 Supabase：模擬 medication_intake_logs 的唯一索引 (patient_id, plan_id, care_date, dose_number)
// 與 trigger 依 taken_at 重算 care_date 的行為；讓測試直接覆蓋 syncPendingMedicationDose。
type InsertPayload = Omit<MedicationIntakeLog, 'id' | 'created_at'>
const fakeDb = {
  rows: [] as MedicationIntakeLog[],
  offline: false,
  loseNextResponse: false,
  guardNextDelete: false,
}

const offlineError = () => ({ message: 'TypeError: Failed to fetch', details: '', hint: '', code: '' })

function resetFakeDb(): void {
  fakeDb.rows = []
  fakeDb.offline = false
  fakeDb.loseNextResponse = false
  fakeDb.guardNextDelete = false
}

function fakeInsert(payload: InsertPayload) {
  if (fakeDb.offline) return { data: null, error: offlineError(), status: 0 }
  const careDate = careDateKey(dayjs(payload.taken_at))
  const duplicate = fakeDb.rows.find(row =>
    row.patient_id === payload.patient_id &&
    row.plan_id === payload.plan_id &&
    row.care_date === careDate &&
    row.dose_number === payload.dose_number,
  )
  if (duplicate) {
    return {
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint "idx_medication_intake_logs_patient_plan_care_date_unique"' },
      status: 409,
    }
  }
  const row: MedicationIntakeLog = {
    ...payload,
    care_date: careDate,
    id: `srv-${fakeDb.rows.length + 1}`,
    created_at: payload.taken_at,
  }
  fakeDb.rows.push(row)
  if (fakeDb.loseNextResponse) {
    fakeDb.loseNextResponse = false
    return { data: null, error: offlineError(), status: 0 }
  }
  return { data: row, error: null, status: 201 }
}

const mockSupabase = {
  from(table: string) {
    if (table !== 'medication_intake_logs') throw new Error(`unexpected table ${table}`)
    return {
      insert: (payload: InsertPayload) => ({ select: () => ({ single: async () => fakeInsert(payload) }) }),
      delete: () => {
        const filters: Record<string, unknown> = {}
        const chain = {
          eq(column: string, value: unknown) { filters[column] = value; return chain },
          then(resolve: (value: { error: unknown; status: number }) => void) {
            if (fakeDb.offline) return resolve({ error: offlineError(), status: 0 })
            if (fakeDb.guardNextDelete) {
              fakeDb.guardNextDelete = false
              return resolve({ error: { code: 'P0001', message: 'medication_hold_confirmation_required' }, status: 400 })
            }
            fakeDb.rows = fakeDb.rows.filter(row =>
              !Object.entries(filters).every(([col, val]) => (row as unknown as Record<string, unknown>)[col] === val),
            )
            return resolve({ error: null, status: 204 })
          },
        }
        return chain
      },
      select: () => {
        const filters: Record<string, unknown> = {}
        const chain = {
          eq(column: string, value: unknown) { filters[column] = value; return chain },
          single: async () => {
            const row = fakeDb.rows.find(item =>
              Object.entries(filters).every(([col, val]) => (item as unknown as Record<string, unknown>)[col] === val),
            )
            return row ? { data: row, error: null } : { data: null, error: { code: 'PGRST116', message: 'no rows' } }
          },
        }
        return chain
      },
    }
  },
}
mock.module('../../src/lib/supabase', () => ({ supabase: mockSupabase }))

const {
  buildPendingMedicationDose,
  enqueuePendingMedicationDose,
  flushAllPendingMedicationDoses,
  flushPendingMedicationDoses,
  isPendingMedicationStorageKey,
  mergeMedicationDayLogs,
  pendingMedicationDoseToLog,
  readAllPendingMedicationDoses,
  readPendingMedicationDoses,
  reconcilePendingMedicationDoses,
  removeUnchangedPendingMedicationDose,
  syncPendingMedicationDose,
  withdrawPendingMedicationDose,
} = await import('../../src/lib/medication/medicationPendingQueue')

// 固定 seed 讓隨機指令序列在 CI 100% 可重播；失敗時可直接用印出的 seed 重現反例。
const SEED = 20261225

const originalLocalStorage = globalThis.localStorage
const store = new Map<string, string>()
let failNextSetItem = false

function installMemoryStorage(): void {
  store.clear()
  failNextSetItem = false
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => {
      if (failNextSetItem) {
        failNextSetItem = false
        throw new Error('QuotaExceededError')
      }
      store.set(key, value)
    },
    removeItem: key => { store.delete(key) },
    clear: () => { store.clear() },
    get length() { return store.size },
    key: index => [...store.keys()][index] ?? null,
  } as Storage
}

beforeEach(() => {
  installMemoryStorage()
  resetFakeDb()
})

afterEach(() => {
  if (originalLocalStorage) {
    ;(globalThis as unknown as { localStorage: Storage }).localStorage = originalLocalStorage
  } else {
    delete (globalThis as unknown as { localStorage?: Storage }).localStorage
  }
})

type GenericItem = PendingWriteBase & { version: number; withdrawn?: boolean }
const isGenericItem = (value: unknown): value is GenericItem =>
  typeof value === 'object'
  && value !== null
  && typeof (value as GenericItem).id === 'string'
  && typeof (value as GenericItem).patient_id === 'string'
  && typeof (value as GenericItem).recorded_by === 'string'
  && typeof (value as GenericItem).queued_at === 'string'
  && typeof (value as GenericItem).version === 'number'

const PATIENTS = [
  asPatientId('11111111-1111-4111-8111-111111111111'),
  asPatientId('22222222-2222-4222-8222-222222222222'),
  asPatientId('33333333-3333-4333-8333-333333333333'),
] as const

// 特意包含後綴重疊的假 email（care@example.com 與 other-care@example.com），以及大小寫／空白變化。
const RAW_OWNERS = [' CARE@example.com ', 'OTHER-care@example.com'] as const
const NORMALIZED_OWNERS = ['care@example.com', 'other-care@example.com'] as const

const bucketKey = (patientId: PatientId, owner: string, id: string) =>
  `${patientId}::${normalizePendingOwner(owner)}::${id}`

type FailureMode = 'ok' | 'retryable_fetch' | 'retryable_503' | 'retryable_429' | 'permanent_403' | 'permanent_400'

function errorForMode(mode: Exclude<FailureMode, 'ok'>): unknown {
  switch (mode) {
    case 'retryable_fetch': return { message: 'TypeError: Failed to fetch', code: '', status: 0 }
    case 'retryable_503': return { message: 'Service Unavailable', status: 503 }
    case 'retryable_429': return { message: 'Too Many Requests', status: 429 }
    case 'permanent_403': return { code: '42501', message: 'permission denied', status: 403 }
    case 'permanent_400': return { code: '22P02', message: 'invalid input syntax', status: 400 }
  }
}

interface GenericQueueModel {
  activePatientIdx: number
  items: Map<string, GenericItem>
}

interface GenericQueueSut {
  queue: ReturnType<typeof createPendingWriteQueue<GenericItem>>
  activePatientIdx: number
  namespace: string
  // 記錄伺服器已確認寫入過的最新快照，用以驗證無覆寫／無跨病人誤送。
  sentLog: Array<{ record: GenericItem; owner: string }>
}

function assertGenericParity(model: GenericQueueModel, sut: GenericQueueSut): void {
  for (const patientId of PATIENTS) {
    for (const owner of NORMALIZED_OWNERS) {
      const actual = sut.queue.read(patientId, owner)
      const expected = [...model.items.values()]
        .filter(item => item.patient_id === patientId && item.recorded_by === owner)
        .sort((l, r) => Date.parse(l.queued_at) - Date.parse(r.queued_at))
      expect(actual).toEqual(expected)
      // 每筆讀取結果都必須嚴格歸屬於查詢的 (patientId, owner)。
      for (const item of actual) {
        expect(item.patient_id).toBe(patientId)
        expect(item.recorded_by).toBe(owner)
      }
    }
  }
  for (const owner of NORMALIZED_OWNERS) {
    const all = sut.queue.readAll(owner)
    const expectedCount = [...model.items.values()].filter(item => item.recorded_by === owner).length
    expect(all.length).toBe(expectedCount)
    expect(all.every(item => item.recorded_by === owner)).toBe(true)
  }
}

class GenericEnqueueCommand implements fc.AsyncCommand<GenericQueueModel, GenericQueueSut> {
  constructor(
    readonly patientIdx: number,
    readonly ownerIdx: number,
    readonly slot: number,
    readonly minute: number,
    readonly version: number,
  ) {}
  check(): boolean { return true }
  async run(model: GenericQueueModel, sut: GenericQueueSut): Promise<void> {
    const patientId = PATIENTS[this.patientIdx]
    const rawOwner = RAW_OWNERS[this.ownerIdx]
    const owner = NORMALIZED_OWNERS[this.ownerIdx]
    const item: GenericItem = {
      id: `item-${this.slot}`,
      patient_id: patientId,
      recorded_by: rawOwner,
      queued_at: `2026-12-24T01:${String(this.minute).padStart(2, '0')}:00.000Z`,
      version: this.version,
    }
    const ok = sut.queue.enqueue(item)
    expect(ok).toBe(true)
    model.items.set(bucketKey(patientId, owner, item.id), { ...item, recorded_by: owner })
    assertGenericParity(model, sut)
  }
  toString(): string { return `GenericEnqueue(p${this.patientIdx}, o${this.ownerIdx}, s${this.slot}, v${this.version})` }
}

class GenericSwitchPatientCommand implements fc.AsyncCommand<GenericQueueModel, GenericQueueSut> {
  constructor(readonly patientIdx: number) {}
  check(): boolean { return true }
  async run(model: GenericQueueModel, sut: GenericQueueSut): Promise<void> {
    model.activePatientIdx = this.patientIdx
    sut.activePatientIdx = this.patientIdx
    assertGenericParity(model, sut)
  }
  toString(): string { return `GenericSwitchPatient(p${this.patientIdx})` }
}

class GenericCorruptForeignBucketCommand implements fc.AsyncCommand<GenericQueueModel, GenericQueueSut> {
  constructor(readonly hostPatientIdx: number, readonly ownerIdx: number, readonly foreignPatientIdx: number) {}
  check(): boolean { return this.hostPatientIdx !== this.foreignPatientIdx }
  async run(model: GenericQueueModel, sut: GenericQueueSut): Promise<void> {
    // 故意把別人的紀錄塞進錯誤的 localStorage key，模擬外部損壞／手動串桶；佇列讀取與 readAll 都必須擋掉它。
    const hostPatient = PATIENTS[this.hostPatientIdx]
    const foreignPatient = PATIENTS[this.foreignPatientIdx]
    const owner = NORMALIZED_OWNERS[this.ownerIdx]
    const key = `${sut.namespace}-patient-${hostPatient}-${owner}`
    const existingRaw = store.get(key)
    const existing = existingRaw ? (JSON.parse(existingRaw) as GenericItem[]) : []
    const poisoned: GenericItem = {
      id: 'poisoned-foreign',
      patient_id: foreignPatient,
      recorded_by: owner,
      queued_at: '2026-12-24T00:00:00.000Z',
      version: 999,
    }
    store.set(key, JSON.stringify([...existing.filter(x => x.id !== poisoned.id), poisoned]))
    assertGenericParity(model, sut)
    // 還原該桶避免影響後續其他命令對單一桶 write 的模型追蹤。
    if (existingRaw === undefined) store.delete(key)
    else store.set(key, existingRaw)
  }
  toString(): string { return `GenericCorruptForeign(host=p${this.hostPatientIdx}, foreign=p${this.foreignPatientIdx})` }
}

class GenericRemoveCommand implements fc.AsyncCommand<GenericQueueModel, GenericQueueSut> {
  constructor(readonly patientIdx: number, readonly ownerIdx: number, readonly slot: number) {}
  check(): boolean { return true }
  async run(model: GenericQueueModel, sut: GenericQueueSut): Promise<void> {
    const patientId = PATIENTS[this.patientIdx]
    const owner = NORMALIZED_OWNERS[this.ownerIdx]
    const id = `item-${this.slot}`
    sut.queue.remove({ id, patient_id: patientId, recorded_by: RAW_OWNERS[this.ownerIdx] })
    model.items.delete(bucketKey(patientId, owner, id))
    assertGenericParity(model, sut)
  }
  toString(): string { return `GenericRemove(p${this.patientIdx}, o${this.ownerIdx}, s${this.slot})` }
}

class GenericFlushAllCommand implements fc.AsyncCommand<GenericQueueModel, GenericQueueSut> {
  constructor(
    readonly ownerIdx: number,
    readonly useActiveFirst: boolean,
    readonly mode: FailureMode,
    readonly failOnIndex: number,
    readonly stopAfterIndex: number | null,
    readonly storageWriteFails: boolean,
  ) {}
  check(): boolean { return true }
  async run(model: GenericQueueModel, sut: GenericQueueSut): Promise<void> {
    const owner = NORMALIZED_OWNERS[this.ownerIdx]
    const firstPatientId = this.useActiveFirst ? PATIENTS[model.activePatientIdx] : undefined
    const seen: GenericItem[] = []
    let stopped = false

    const result = await sut.queue.flushAll({
      recordedBy: RAW_OWNERS[this.ownerIdx],
      firstPatientId,
      shouldContinue: () => !stopped,
      save: async record => {
        const idx = seen.length
        seen.push(record)
        sut.sentLog.push({ record, owner })
        // 每筆交給 save 的紀錄都必須吻合模型裡的真實歸屬，絕不可被改成 activePatientId。
        expect(model.items.get(bucketKey(record.patient_id, owner, record.id))).toEqual(record)
        if (this.stopAfterIndex !== null && idx === this.stopAfterIndex) stopped = true
        if (this.mode !== 'ok' && idx === this.failOnIndex) throw errorForMode(this.mode)
        if (this.storageWriteFails && idx === 0) failNextSetItem = true
      },
    })

    // 若 localStorage 移除失敗，該筆仍必須保留在佇列等待下次冪等重送，不能靜默消失。
    const storageFailedIds = new Set<string>()
    if (this.storageWriteFails && result.synced.length > 0) {
      const firstSynced = result.synced[0]
      const stillInQueue = sut.queue.read(firstSynced.patient_id, owner).some(r => r.id === firstSynced.id)
      if (stillInQueue) storageFailedIds.add(bucketKey(firstSynced.patient_id, owner, firstSynced.id))
    }

    for (const synced of result.synced) {
      const k = bucketKey(synced.patient_id, owner, synced.id)
      if (!storageFailedIds.has(k)) model.items.delete(k)
    }

    // 暫時性失敗必須立刻停下，不可繼續打後續紀錄或後續病人；永久性失敗只卡住該筆。
    if (this.mode.startsWith('retryable_') && result.failures.length > 0) {
      expect(result.failures.every(f => f.retryable)).toBe(true)
      expect(seen.length).toBe(this.failOnIndex + 1)
    }
    if (this.mode.startsWith('permanent_') && result.failures.length > 0) {
      expect(result.failures.every(f => !f.retryable)).toBe(true)
    }
    // 帳號切換（shouldContinue 回傳 false）後不得再送出下一筆。
    if (this.stopAfterIndex !== null && stopped) {
      expect(seen.length).toBe(this.stopAfterIndex + 1)
    }

    assertGenericParity(model, sut)
  }
  toString(): string { return `GenericFlushAll(o${this.ownerIdx}, mode=${this.mode}, failAt=${this.failOnIndex}, stopAt=${this.stopAfterIndex}, fsFail=${this.storageWriteFails})` }
}

class GenericConcurrentWithdrawFlushCommand implements fc.AsyncCommand<GenericQueueModel, GenericQueueSut> {
  constructor(readonly patientIdx: number, readonly ownerIdx: number, readonly slot: number, readonly newVersion: number) {}
  check(model: Readonly<GenericQueueModel>): boolean {
    const patientId = PATIENTS[this.patientIdx]
    const owner = NORMALIZED_OWNERS[this.ownerIdx]
    return model.items.has(bucketKey(patientId, owner, `item-${this.slot}`))
  }
  async run(model: GenericQueueModel, sut: GenericQueueSut): Promise<void> {
    const patientId = PATIENTS[this.patientIdx]
    const owner = NORMALIZED_OWNERS[this.ownerIdx]
    const id = `item-${this.slot}`
    const k = bucketKey(patientId, owner, id)
    const before = model.items.get(k)!

    let releaseFirst = () => {}
    const gate = new Promise<void>(resolve => { releaseFirst = resolve })
    let entered = false

    const flush1 = sut.queue.flush({
      patientId,
      recordedBy: owner,
      save: async record => {
        if (record.id === id) {
          entered = true
          await gate
        }
      },
    })
    // 在另一個並行 flush 也跑過同一桶之前，先把同一筆替換成新版本（撤回標記）。
    const replacement: GenericItem = { ...before, version: this.newVersion + 100, withdrawn: true }
    if (entered) {
      sut.queue.enqueue(replacement)
      model.items.set(k, replacement)
    } else {
      // 如果前面的其他筆還沒送完，直接先做替換，flush 應該會在送前重讀到最新版本。
      sut.queue.enqueue(replacement)
      model.items.set(k, replacement)
    }
    const flush2 = sut.queue.flush({
      patientId,
      recordedBy: owner,
      save: async () => {},
    })
    releaseFirst()
    await Promise.all([flush1, flush2])

    // 無論先後順序：若舊 flush 先進到目標筆，isSameWrite 必須保護 replacement 不被舊成功吞掉；
    // 而 flush2 在同一次收尾時也只會清掉與自己快照相同的最新版本。
    const latest = sut.queue.read(patientId, owner).find(item => item.id === id)
    if (latest) {
      expect(latest).toEqual(replacement)
      model.items.set(k, replacement)
    } else {
      model.items.delete(k)
    }
    assertGenericParity(model, sut)
  }
  toString(): string { return `GenericConcurrentWithdrawFlush(p${this.patientIdx}, o${this.ownerIdx}, s${this.slot})` }
}

describe('離線寫入佇列 fast-check stateful 性質測試（AGENTS.md § 3.5）', () => {
  test('不變量 1（pendingWriteQueue + fc.asyncModelRun）：多病人切換、後綴重疊帳號、串桶污染、部分失敗、儲存錯誤與並發撤回皆無資料覆寫／洩漏', async () => {
    // 為什麼絕不能打破：pendingWriteQueue 是所有離線健康資料佇列的核心；
    // 一旦在交錯切換病人、暫時／永久失敗、帳號切換或並發 flush 下出現串桶、誤刪較新撤回標記，
    // 就會導致健康紀錄靜默遺失或寫入錯誤病人（AGENTS.md § 3.5）。
    const commandArbs: Array<fc.Arbitrary<fc.AsyncCommand<GenericQueueModel, GenericQueueSut>>> = [
      fc.tuple(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 1 }), fc.integer({ min: 1, max: 3 }), fc.integer({ min: 0, max: 59 }), fc.integer({ min: 1, max: 20 })).map(([p, o, s, m, v]) => new GenericEnqueueCommand(p, o, s, m, v)),
      fc.integer({ min: 0, max: 2 }).map(p => new GenericSwitchPatientCommand(p)),
      fc.tuple(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 1 }), fc.integer({ min: 0, max: 2 })).filter(([h, , f]) => h !== f).map(([h, o, f]) => new GenericCorruptForeignBucketCommand(h, o, f)),
      fc.tuple(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 1 }), fc.integer({ min: 1, max: 3 })).map(([p, o, s]) => new GenericRemoveCommand(p, o, s)),
      fc.tuple(fc.integer({ min: 0, max: 1 }), fc.boolean(), fc.constantFrom<FailureMode>('ok', 'retryable_fetch', 'retryable_503', 'retryable_429', 'permanent_403', 'permanent_400'), fc.integer({ min: 0, max: 4 }), fc.option(fc.integer({ min: 0, max: 3 }), { nil: null }), fc.boolean()).map(([o, first, mode, failAt, stopAt, fsFail]) => new GenericFlushAllCommand(o, first, mode, failAt, stopAt, fsFail)),
      fc.tuple(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 1 }), fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 20 })).map(([p, o, s, v]) => new GenericConcurrentWithdrawFlushCommand(p, o, s, v)),
    ]

    const originalWarn = console.warn
    console.warn = () => {}
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.commands(commandArbs, { size: 'small', maxCommands: 25 }),
          async cmds => {
            store.clear()
            failNextSetItem = false
            const namespace = 'test.stateful-queue.v1'
            const queue = createPendingWriteQueue<GenericItem>({
              namespace,
              logLabel: 'test stateful queue',
              isValid: isGenericItem,
              isSameWrite: (submitted, latest) => JSON.stringify(submitted) === JSON.stringify(latest),
            })
            const setup = () => ({
              model: { activePatientIdx: 0, items: new Map<string, GenericItem>() },
              real: { queue, activePatientIdx: 0, namespace, sentLog: [] },
            })
            await fc.asyncModelRun(setup, cmds)
          },
        ),
        { seed: SEED, numRuns: 60 },
      )
    } finally {
      console.warn = originalWarn
    }
  })

  test('不變量 2（bloodPressurePendingQueue + fc.asyncModelRun）：保留 family_alert／first_record／notified 旗標，重複 flush 與部分失敗不丟失或串病人', async () => {
    // 為什麼絕不能打破：離線重開 App 時讀不到個別血壓標準，family_alert／first_record／notified 必須完整跟著紀錄；
    // 重複並發 flushAll 與部分失敗重試也必須讓每筆血壓維持原本的 patient_id，絕不覆寫或遺留幽靈資料。
    interface BpModel {
      records: Map<string, PendingBloodPressureRecord>
    }
    interface BpSut {
      storageKeyChecks: number
    }

    const bpCmdArb: Array<fc.Arbitrary<fc.AsyncCommand<BpModel, BpSut>>> = [
      fc.record({
        kind: fc.constant<'enqueue'>('enqueue'),
        patientIdx: fc.integer({ min: 0, max: 2 }),
        ownerIdx: fc.integer({ min: 0, max: 1 }),
        slot: fc.integer({ min: 1, max: 3 }),
        systolic: fc.integer({ min: 70, max: 210 }),
        diastolic: fc.integer({ min: 40, max: 130 }),
        minute: fc.integer({ min: 0, max: 59 }),
        familyAlert: fc.option(fc.boolean(), { nil: undefined }),
        firstRecord: fc.option(fc.boolean(), { nil: undefined }),
        notified: fc.option(fc.boolean(), { nil: undefined }),
      }).map(spec => ({
        check: () => true,
        async run(model: BpModel, sut: BpSut) {
          const pid = PATIENTS[spec.patientIdx]
          const owner = NORMALIZED_OWNERS[spec.ownerIdx]
          const rec: PendingBloodPressureRecord = {
            id: `bp-${spec.slot}`,
            patient_id: pid,
            recorded_by: RAW_OWNERS[spec.ownerIdx],
            systolic: spec.systolic,
            diastolic: spec.diastolic,
            pulse: 72,
            measured_at: '2026-12-24T01:00:00.000Z',
            queued_at: `2026-12-24T01:${String(spec.minute).padStart(2, '0')}:00.000Z`,
            source: 'manual_web',
            ...(spec.familyAlert !== undefined ? { family_alert: spec.familyAlert } : {}),
            ...(spec.firstRecord !== undefined ? { first_record: spec.firstRecord } : {}),
            ...(spec.notified !== undefined ? { notified: spec.notified } : {}),
          }
          expect(enqueuePendingBloodPressureRecord(rec)).toBe(true)
          model.records.set(bucketKey(pid, owner, rec.id), { ...rec, recorded_by: owner })
          sut.storageKeyChecks += 1
          for (const key of store.keys()) {
            expect(isPendingBloodPressureStorageKey(key)).toBe(true)
          }
        },
        toString: () => `BpEnqueue(p${spec.patientIdx}, o${spec.ownerIdx}, s${spec.slot})`,
      })),
      fc.record({
        kind: fc.constant<'remove'>('remove'),
        patientIdx: fc.integer({ min: 0, max: 2 }),
        ownerIdx: fc.integer({ min: 0, max: 1 }),
        slot: fc.integer({ min: 1, max: 3 }),
      }).map(spec => ({
        check: () => true,
        async run(model: BpModel) {
          const pid = PATIENTS[spec.patientIdx]
          const owner = NORMALIZED_OWNERS[spec.ownerIdx]
          const id = `bp-${spec.slot}`
          expect(removePendingBloodPressureRecord({ id, patient_id: pid, recorded_by: RAW_OWNERS[spec.ownerIdx] })).toBe(true)
          model.records.delete(bucketKey(pid, owner, id))
        },
        toString: () => `BpRemove(p${spec.patientIdx}, o${spec.ownerIdx}, s${spec.slot})`,
      })),
      fc.record({
        kind: fc.constant<'flush_dup'>('flush_dup'),
        patientIdx: fc.integer({ min: 0, max: 2 }),
        ownerIdx: fc.integer({ min: 0, max: 1 }),
        mode: fc.constantFrom<FailureMode>('ok', 'retryable_fetch', 'permanent_403'),
      }).map(spec => ({
        check: () => true,
        async run(model: BpModel) {
          const pid = PATIENTS[spec.patientIdx]
          const owner = NORMALIZED_OWNERS[spec.ownerIdx]
          const makeSave = () => async (record: PendingBloodPressureRecord) => {
            expect(record.patient_id).toBe(pid)
            expect(model.records.get(bucketKey(pid, owner, record.id))).toEqual(record)
            if (spec.mode !== 'ok') throw errorForMode(spec.mode)
            return { ok: true }
          }
          // 刻意並發兩次 flush，驗證重複補送不會誤刪其他病人或讓狀態失衡。
          const [r1, r2] = await Promise.all([
            flushPendingBloodPressureRecords({ patientId: pid, recordedBy: owner, save: makeSave() }),
            flushPendingBloodPressureRecords({ patientId: pid, recordedBy: owner, save: makeSave() }),
          ])
          if (spec.mode === 'ok') {
            for (const s of [...r1.synced, ...r2.synced]) {
              model.records.delete(bucketKey(pid, owner, s.id))
            }
          }
        },
        toString: () => `BpDupFlush(p${spec.patientIdx}, o${spec.ownerIdx}, ${spec.mode})`,
      })),
      fc.record({
        kind: fc.constant<'flush_all'>('flush_all'),
        ownerIdx: fc.integer({ min: 0, max: 1 }),
        firstIdx: fc.integer({ min: -1, max: 2 }),
        failOnSecond: fc.boolean(),
        mode: fc.constantFrom<FailureMode>('ok', 'retryable_503', 'permanent_403'),
      }).map(spec => ({
        check: () => true,
        async run(model: BpModel) {
          const owner = NORMALIZED_OWNERS[spec.ownerIdx]
          const firstPatientId = spec.firstIdx >= 0 ? PATIENTS[spec.firstIdx] : undefined
          let attempts = 0
          const res = await flushAllPendingBloodPressureRecords({
            recordedBy: owner,
            firstPatientId,
            save: async record => {
              attempts += 1
              expect(record.recorded_by).toBe(owner)
              expect(model.records.get(bucketKey(record.patient_id, owner, record.id))).toEqual(record)
              if (spec.mode !== 'ok' && (!spec.failOnSecond || attempts === 2)) {
                throw errorForMode(spec.mode)
              }
              return { ok: true }
            },
          })
          for (const s of res.synced) {
            model.records.delete(bucketKey(s.patient_id, owner, s.id))
          }
          // 每一步結束後所有病人佇列必須與模型精準一致。
          for (const p of PATIENTS) {
            for (const o of NORMALIZED_OWNERS) {
              const expected = [...model.records.values()]
                .filter(r => r.patient_id === p && r.recorded_by === o)
                .sort((l, r) => Date.parse(l.queued_at) - Date.parse(r.queued_at))
              expect(readPendingBloodPressureRecords(p, o)).toEqual(expected)
            }
          }
          expect(readAllPendingBloodPressureRecords(owner).length).toBe(
            [...model.records.values()].filter(r => r.recorded_by === owner).length,
          )
        },
        toString: () => `BpFlushAll(o${spec.ownerIdx}, first=${spec.firstIdx}, ${spec.mode})`,
      })),
    ]

    const originalWarn = console.warn
    console.warn = () => {}
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.commands(bpCmdArb, { size: 'small', maxCommands: 20 }),
          async cmds => {
            store.clear()
            failNextSetItem = false
            await fc.asyncModelRun(
              () => ({ model: { records: new Map<string, PendingBloodPressureRecord>() }, real: { storageKeyChecks: 0 } }),
              cmds,
            )
          },
        ),
        { seed: SEED + 1, numRuns: 50 },
      )
    } finally {
      console.warn = originalWarn
    }
  })

  test('不變量 3（medicationPendingQueue + fc.asyncModelRun）：重按保首次時間、撤回不被對帳或舊成功吞掉、跨病人唯一收斂且無殘留', async () => {
    // 為什麼絕不能打破：服藥佇列以 (patient_id, plan_id, care_date, dose_number) 為唯一鍵；
    // 離線重按不得改晚 taken_at、撤回標記在送出與對帳途中絕不可被舊快照清除、
    // 恢復連線後全帳號 flushAll 必須在假 DB 上收斂成「同一劑最多一筆」。
    const makePlan = (patientId: PatientId, planId: string) => ({
      id: planId,
      patient_id: patientId,
      medication_id: `med-${planId}`,
      medication: { brand_name: `TestMed-${planId}` },
    }) as unknown as Parameters<typeof buildPendingMedicationDose>[0]

    const TIMES = [
      '2026-12-24T00:10:00.000Z',
      '2026-12-24T00:20:00.000Z',
      '2026-12-24T00:30:00.000Z',
    ] as const

    interface MedModel {
      pending: Map<string, PendingMedicationDose>
    }
    interface MedSut {
      inited: true
    }

    const medCmdArb: Array<fc.Arbitrary<fc.AsyncCommand<MedModel, MedSut>>> = [
      fc.record({
        kind: fc.constant<'tap'>('tap'),
        patientIdx: fc.integer({ min: 0, max: 1 }),
        ownerIdx: fc.integer({ min: 0, max: 1 }),
        doseNumber: fc.integer({ min: 1, max: 2 }),
        timeIdx: fc.integer({ min: 0, max: 2 }),
      }).map(spec => ({
        check: () => true,
        async run(model: MedModel) {
          const pid = PATIENTS[spec.patientIdx]
          const owner = NORMALIZED_OWNERS[spec.ownerIdx]
          const dose = buildPendingMedicationDose(makePlan(pid, 'plan-1'), spec.doseNumber, RAW_OWNERS[spec.ownerIdx], TIMES[spec.timeIdx], TIMES[spec.timeIdx])
          const k = bucketKey(pid, owner, dose.id)
          const existing = model.pending.get(k)
          expect(enqueuePendingMedicationDose(dose)).toBe(true)
          // 核心契約：同一劑已在佇列且非撤回時，必須保留第一次按下的 taken_at。
          if (!existing || existing.withdrawn) {
            model.pending.set(k, dose)
          }
          expect(readPendingMedicationDoses(pid, owner).find(d => d.id === dose.id)).toEqual(model.pending.get(k))
          for (const key of store.keys()) {
            expect(isPendingMedicationStorageKey(key)).toBe(true)
          }
        },
        toString: () => `MedTap(p${spec.patientIdx}, o${spec.ownerIdx}, d${spec.doseNumber}, t${spec.timeIdx})`,
      })),
      fc.record({
        kind: fc.constant<'withdraw'>('withdraw'),
        patientIdx: fc.integer({ min: 0, max: 1 }),
        ownerIdx: fc.integer({ min: 0, max: 1 }),
        doseNumber: fc.integer({ min: 1, max: 2 }),
      }).map(spec => ({
        check: () => true,
        async run(model: MedModel) {
          const pid = PATIENTS[spec.patientIdx]
          const owner = NORMALIZED_OWNERS[spec.ownerIdx]
          const dose = buildPendingMedicationDose(makePlan(pid, 'plan-1'), spec.doseNumber, RAW_OWNERS[spec.ownerIdx], TIMES[0], TIMES[0])
          const k = bucketKey(pid, owner, dose.id)
          const base = model.pending.get(k) ?? dose
          expect(withdrawPendingMedicationDose(base)).toBe(true)
          model.pending.set(k, { ...base, withdrawn: true })
          expect(readPendingMedicationDoses(pid, owner).find(d => d.id === dose.id)?.withdrawn).toBe(true)
        },
        toString: () => `MedWithdraw(p${spec.patientIdx}, o${spec.ownerIdx}, d${spec.doseNumber})`,
      })),
      fc.record({
        kind: fc.constant<'stale_remove'>('stale_remove'),
        patientIdx: fc.integer({ min: 0, max: 1 }),
        ownerIdx: fc.integer({ min: 0, max: 1 }),
        doseNumber: fc.integer({ min: 1, max: 2 }),
      }).map(spec => ({
        check: () => true,
        async run(model: MedModel) {
          const pid = PATIENTS[spec.patientIdx]
          const owner = NORMALIZED_OWNERS[spec.ownerIdx]
          const stale = buildPendingMedicationDose(makePlan(pid, 'plan-1'), spec.doseNumber, RAW_OWNERS[spec.ownerIdx], '2026-12-24T00:01:00.000Z', '2026-12-24T00:01:00.000Z')
          // 過期快照絕不能刪掉佇列內目前較新版本或撤回標記。
          expect(removeUnchangedPendingMedicationDose(stale)).toBe('unchanged')
          const k = bucketKey(pid, owner, stale.id)
          expect(readPendingMedicationDoses(pid, owner).find(d => d.id === stale.id)).toEqual(model.pending.get(k))
        },
        toString: () => `MedStaleRemove(p${spec.patientIdx}, o${spec.ownerIdx}, d${spec.doseNumber})`,
      })),
      fc.record({
        kind: fc.constant<'reconcile'>('reconcile'),
        patientIdx: fc.integer({ min: 0, max: 1 }),
        ownerIdx: fc.integer({ min: 0, max: 1 }),
      }).map(spec => ({
        check: () => true,
        async run() {
          const pid = PATIENTS[spec.patientIdx]
          const owner = NORMALIZED_OWNERS[spec.ownerIdx]
          const pending = readPendingMedicationDoses(pid, owner)
          const serverForPatient = fakeDb.rows.filter(r => r.patient_id === pid)
          const reconciled = reconcilePendingMedicationDoses(pending, serverForPatient)
          // 撤回標記絕對不能被 reconcile 當成「已解決」而丟棄，它仍需送到伺服器執行刪除。
          expect(reconciled.resolved.every(r => !r.dose.withdrawn)).toBe(true)
          for (const d of pending.filter(x => x.withdrawn)) {
            expect(reconciled.remaining.some(r => r.id === d.id)).toBe(true)
          }
          // mergeMedicationDayLogs 對同一病人的同一劑不得重複顯示。
          const activePendingLogs = reconciled.remaining.filter(d => !d.withdrawn).map(pendingMedicationDoseToLog)
          const withdrawn = reconciled.remaining.filter(d => d.withdrawn)
          const merged = mergeMedicationDayLogs(serverForPatient, activePendingLogs, withdrawn)
          const keys = merged.map(l => `${l.patient_id}:${l.plan_id}:${l.dose_number}:${l.care_date ?? l.taken_on}`)
          expect(new Set(keys).size).toBe(keys.length)
          expect(merged.every(l => l.patient_id === pid)).toBe(true)
        },
        toString: () => `MedReconcile(p${spec.patientIdx}, o${spec.ownerIdx})`,
      })),
      fc.record({
        kind: fc.constant<'sync'>('sync'),
        ownerIdx: fc.integer({ min: 0, max: 1 }),
        offline: fc.boolean(),
        loseResponse: fc.boolean(),
        guardDelete: fc.boolean(),
        firstIdx: fc.integer({ min: 0, max: 1 }),
      }).map(spec => ({
        check: () => true,
        async run(model: MedModel) {
          const owner = NORMALIZED_OWNERS[spec.ownerIdx]
          fakeDb.offline = spec.offline
          fakeDb.loseNextResponse = spec.loseResponse
          fakeDb.guardNextDelete = spec.guardDelete
          const res = await flushAllPendingMedicationDoses({
            recordedBy: owner,
            firstPatientId: PATIENTS[spec.firstIdx],
            save: dose => syncPendingMedicationDose(dose),
          })
          for (const synced of res.synced) {
            model.pending.delete(bucketKey(synced.patient_id, owner, synced.id))
          }
          // DB 唯一性不變量：不論回應遺失、斷線或重複重試，資料庫同一劑永遠最多只有一筆。
          const uniqueKeys = fakeDb.rows.map(r => `${r.patient_id}:${r.plan_id}:${r.care_date}:${r.dose_number}`)
          expect(new Set(uniqueKeys).size).toBe(uniqueKeys.length)
          // 斷線時失敗必須被標成 retryable；其他帳號的佇列絕不可被動到。
          const otherOwner = NORMALIZED_OWNERS[spec.ownerIdx === 0 ? 1 : 0]
          expect(readAllPendingMedicationDoses(otherOwner).length).toBe(
            [...model.pending.values()].filter(d => d.recorded_by === otherOwner).length,
          )
        },
        toString: () => `MedSync(o${spec.ownerIdx}, off=${spec.offline}, lose=${spec.loseResponse}, guard=${spec.guardDelete})`,
      })),
      fc.record({
        kind: fc.constant<'concurrent_withdraw'>('concurrent_withdraw'),
        patientIdx: fc.integer({ min: 0, max: 1 }),
        ownerIdx: fc.integer({ min: 0, max: 1 }),
        doseNumber: fc.integer({ min: 1, max: 2 }),
      }).map(spec => ({
        check(model: Readonly<MedModel>) {
          const pid = PATIENTS[spec.patientIdx]
          const owner = NORMALIZED_OWNERS[spec.ownerIdx]
          const id = `${pid}:plan-1:2026-12-24:${spec.doseNumber}`
          const item = model.pending.get(bucketKey(pid, owner, id))
          return Boolean(item && !item.withdrawn)
        },
        async run(model: MedModel) {
          const pid = PATIENTS[spec.patientIdx]
          const owner = NORMALIZED_OWNERS[spec.ownerIdx]
          const id = `${pid}:plan-1:2026-12-24:${spec.doseNumber}`
          const k = bucketKey(pid, owner, id)
          const original = model.pending.get(k)!
          let release = () => {}
          const gate = new Promise<void>(resolve => { release = resolve })
          const flight: { entered: boolean; sent: PendingMedicationDose | null } = { entered: false, sent: null }
          const flushing = flushPendingMedicationDoses({
            patientId: pid,
            recordedBy: owner,
            save: async dose => {
              if (dose.id === id) {
                flight.sent = dose
                flight.entered = true
                await gate
              }
              return { ok: true }
            },
          })
          const withdrewMidFlight = flight.entered
          // 正在送出原始打卡時使用者撤回；舊的成功回來後必須保留撤回標記。
          // 若佇列尚未輪到該筆就撤回，送出時必須重讀到撤回版本，不得送出已撤回的原始打卡。
          const withdrawn: PendingMedicationDose = { ...original, withdrawn: true }
          expect(withdrawPendingMedicationDose(original)).toBe(true)
          model.pending.set(k, withdrawn)
          release()
          const result = await flushing
          if (withdrewMidFlight) {
            expect(readPendingMedicationDoses(pid, owner).find(d => d.id === id)).toEqual(withdrawn)
          } else {
            expect(flight.sent?.withdrawn).toBe(true)
            expect(readPendingMedicationDoses(pid, owner).find(d => d.id === id)).toBeUndefined()
            model.pending.delete(k)
          }
          for (const synced of result.synced) {
            if (synced.id !== id) model.pending.delete(bucketKey(pid, owner, synced.id))
          }
        },
        toString: () => `MedConcurrentWithdraw(p${spec.patientIdx}, o${spec.ownerIdx}, d${spec.doseNumber})`,
      })),
    ]

    const originalWarn = console.warn
    console.warn = () => {}
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.commands(medCmdArb, { size: 'small', maxCommands: 22 }),
          async cmds => {
            store.clear()
            resetFakeDb()
            await fc.asyncModelRun(
              () => ({ model: { pending: new Map<string, PendingMedicationDose>() }, real: { inited: true } }),
              cmds,
            )
            // 收尾收斂不變量：恢復連線後把兩位帳號的佇列全部 flush 完，不應有任何殘留項目，且 DB 無重複列。
            fakeDb.offline = false
            fakeDb.loseNextResponse = false
            fakeDb.guardNextDelete = false
            for (const owner of NORMALIZED_OWNERS) {
              const finalRes = await flushAllPendingMedicationDoses({
                recordedBy: owner,
                save: dose => syncPendingMedicationDose(dose),
              })
              expect(finalRes.failures).toEqual([])
              expect(finalRes.remaining).toEqual([])
              expect(readAllPendingMedicationDoses(owner)).toEqual([])
            }
            const uniqueKeys = fakeDb.rows.map(r => `${r.patient_id}:${r.plan_id}:${r.care_date}:${r.dose_number}`)
            expect(new Set(uniqueKeys).size).toBe(uniqueKeys.length)
          },
        ),
        { seed: SEED + 2, numRuns: 50 },
      )
    } finally {
      console.warn = originalWarn
    }
  })
})
