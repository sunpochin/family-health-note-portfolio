/*
檔案用途：以 fast-check 性質測試驗證多病人本機快取（localCache）與離線待寫入佇列（pendingWriteQueue／
         bloodPressurePendingQueue）的隔離不變量，守護 AGENTS.md § 3.5 的照護對象資料分區邊界。
所在層：tests/unit；使用記憶體 localStorage 替身跑純本機邏輯，不修改正式程式碼或碰真實儲存。
主要關聯：src/lib/localCache.ts、src/lib/pendingWriteQueue.ts、src/lib/bloodPressurePendingQueue.ts、
         tests/unit/localCache.test.ts、tests/unit/pendingWriteQueue.test.ts。
*/
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import {
  clearLocalCache,
  patientScopedCacheKey,
  readLocalCache,
  reviveCachedList,
  writeLocalCache,
  type CacheEnvelope,
} from '../../src/lib/localCache'
import {
  createPendingWriteQueue,
  normalizePendingOwner,
  type PendingWriteBase,
} from '../../src/lib/pendingWriteQueue'
import {
  enqueuePendingBloodPressureRecord,
  flushAllPendingBloodPressureRecords,
  flushPendingBloodPressureRecords,
  readAllPendingBloodPressureRecords,
  readPendingBloodPressureRecords,
  removePendingBloodPressureRecord,
  type PendingBloodPressureRecord,
} from '../../src/lib/bloodPressurePendingQueue'

// 固定 seed 讓隨機序列測試在 CI 100% 可重播，避免偶發 flake。
const SEED = 20260420

interface TestCacheItem {
  id: string
  patientTag: string
  systolic: number
}

const isTestCacheItem = (value: unknown): value is TestCacheItem =>
  typeof value === 'object'
  && value !== null
  && typeof (value as TestCacheItem).id === 'string'
  && typeof (value as TestCacheItem).patientTag === 'string'
  && typeof (value as TestCacheItem).systolic === 'number'

type TestQueueItem = PendingWriteBase & { systolic: number }

const isTestQueueItem = (value: unknown): value is TestQueueItem =>
  typeof value === 'object'
  && value !== null
  && typeof (value as TestQueueItem).id === 'string'
  && typeof (value as TestQueueItem).patient_id === 'string'
  && typeof (value as TestQueueItem).recorded_by === 'string'
  && typeof (value as TestQueueItem).queued_at === 'string'
  && typeof (value as TestQueueItem).systolic === 'number'

const originalLocalStorage = globalThis.localStorage
const store = new Map<string, string>()

function installMemoryStorage(): void {
  store.clear()
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value)
    },
    removeItem: key => {
      store.delete(key)
    },
    clear: () => {
      store.clear()
    },
    get length() {
      return store.size
    },
    key: index => [...store.keys()][index] ?? null,
  } as Storage
}

beforeEach(() => {
  installMemoryStorage()
})

afterEach(() => {
  if (originalLocalStorage) {
    ;(globalThis as unknown as { localStorage: Storage }).localStorage = originalLocalStorage
  } else {
    delete (globalThis as unknown as { localStorage?: Storage }).localStorage
  }
})

// 產生兩組保證相異的病人識別（包含含 '-' 與特殊字元的非空字串），用來驗證單一照護者下任意 ID 皆不碰撞。
const distinctNonEmptyIdsArb = fc
  .tuple(fc.string({ minLength: 1, maxLength: 36 }), fc.string({ minLength: 1, maxLength: 36 }))
  .filter(([a, b]) => a !== b)

// 產生兩組保證相異的 UUID 病人識別，對應 Supabase 正式 schema，用來測試多帳號（含後綴重疊假 email）交錯場景。
const distinctPatientUuidsArb = fc
  .tuple(fc.uuid(), fc.uuid())
  .filter(([a, b]) => a !== b)

const CAREGIVERS = ['care@example.com', 'other-care@example.com'] as const

describe('多病人本機快取與待寫入佇列 fast-check 隔離測試', () => {
  test('不變量 1（快取 Key 單射性）：相異 patientId（含 undefined）在同 namespace／parts 下絕不產生相同 key', () => {
    // 為什麼絕不能打破：快取隔離的第一道防線在 key 命名；一旦不同病人或「未選定病人（undefined）」
    // 映射到同一把 key，後寫入者的血壓／體溫快取就會靜默覆蓋前一位病人的資料（AGENTS.md § 3.5）。
    const namespaceArb = fc.stringMatching(/^[a-z0-9.-]{1,20}$/)
    const partsArb = fc.array(
      fc.oneof(fc.stringMatching(/^[a-z0-9_]{1,12}$/), fc.integer({ min: 1, max: 365 })),
      { maxLength: 3 },
    )
    const scopeArb = fc.oneof(fc.constant(undefined), fc.string({ minLength: 1, maxLength: 40 }))

    fc.assert(
      fc.property(
        namespaceArb,
        partsArb,
        scopeArb,
        scopeArb,
        (namespace, parts, patientA, patientB) => {
          fc.pre(patientA !== patientB)
          const keyA = patientScopedCacheKey(namespace, patientA, ...parts)
          const keyB = patientScopedCacheKey(namespace, patientB, ...parts)
          expect(keyA).not.toBe(keyB)
        },
      ),
      { seed: SEED, numRuns: 200 },
    )
  })

  test('不變量 2（localCache 隨機交錯操作隔離）：對 patientA 寫入或清除絕不影響 patientB 讀取，且不洩漏跨病人項目', () => {
    // 為什麼絕不能打破：照護者切換病人卡片時會交錯觸發寫入、讀取與清除快取；
    // 若發生串桶，畫面上看得到「前一位病人的離線紀錄」，會誤導臨床判斷與就診報告。
    const opArb = fc.record({
      target: fc.constantFrom<'A' | 'B' | 'MISSING'>('A', 'B', 'MISSING'),
      action: fc.constantFrom<'write' | 'clear' | 'read'>('write', 'clear', 'read'),
      items: fc.array(fc.integer({ min: 60, max: 220 }), { minLength: 0, maxLength: 4 }),
      savedAtSuffix: fc.integer({ min: 10, max: 59 }),
    })

    fc.assert(
      fc.property(
        distinctNonEmptyIdsArb,
        fc.array(opArb, { minLength: 1, maxLength: 30 }),
        ([patientA, patientB], ops) => {
          store.clear()

          const resolveId = (target: 'A' | 'B' | 'MISSING'): string | undefined =>
            target === 'A' ? patientA : target === 'B' ? patientB : undefined
          const keyOf = (target: 'A' | 'B' | 'MISSING'): string =>
            patientScopedCacheKey('bp-records', resolveId(target), 7)
          const readFor = (target: 'A' | 'B' | 'MISSING'): CacheEnvelope<TestCacheItem[]> | null =>
            readLocalCache(keyOf(target), parsed => reviveCachedList(parsed, isTestCacheItem))

          // 抽象參考模型：每個對象各自的快取狀態完全獨立。
          const model = new Map<'A' | 'B' | 'MISSING', CacheEnvelope<TestCacheItem[]> | null>([
            ['A', null],
            ['B', null],
            ['MISSING', null],
          ])

          for (let step = 0; step < ops.length; step += 1) {
            const op = ops[step]
            const otherTargets = (['A', 'B', 'MISSING'] as const).filter(t => t !== op.target)
            const beforeOthers = otherTargets.map(t => [t, readFor(t)] as const)

            if (op.action === 'write') {
              const payload: TestCacheItem[] = op.items.map((systolic, idx) => ({
                id: `${op.target}-${step}-${idx}`,
                patientTag: op.target,
                systolic,
              }))
              const savedAt = `2026-10-06T01:${op.savedAtSuffix}:00.000Z`
              writeLocalCache(keyOf(op.target), payload, savedAt)
              model.set(op.target, { value: payload, savedAt })
            } else if (op.action === 'clear') {
              clearLocalCache(keyOf(op.target))
              model.set(op.target, null)
            }

            // 1) 任何非目標對象的快取快照必須與操作前完全一致（不互相覆蓋、不連坐清除）。
            for (const [other, snapshot] of beforeOthers) {
              expect(readFor(other)).toEqual(snapshot)
            }

            // 2) 每個對象讀到的資料必須完全吻合參考模型，且絕不含其他對象的標籤。
            for (const target of ['A', 'B', 'MISSING'] as const) {
              const actual = readFor(target)
              expect(actual).toEqual(model.get(target) ?? null)
              if (actual) {
                expect(actual.value.every(item => item.patientTag === target)).toBe(true)
              }
            }
          }
        },
      ),
      { seed: SEED + 1, numRuns: 120 },
    )
  })

  test('不變量 3（pendingWriteQueue 同步操作序列隔離）：多病人與多帳號（含後綴重疊 email）交錯入列與移除互不干擾', () => {
    // 為什麼絕不能打破：pendingWriteQueue 在單一 localStorage 裡依「病人 × 帳號」分桶；
    // 若移除 A 或過濾帳號時漏比對欄位（例如 email 後綴相同），會誤刪 B 的待寫入紀錄或把 A 的待送資料讀進 B 的佇列。
    const queue = createPendingWriteQueue<TestQueueItem>({
      namespace: 'test.isolation-queue.v1',
      logLabel: 'test isolation queue',
      isValid: isTestQueueItem,
    })

    const opArb = fc.record({
      target: fc.constantFrom<'A' | 'B'>('A', 'B'),
      caregiverIdx: fc.constantFrom<0 | 1>(0, 1),
      action: fc.constantFrom<'enqueue' | 'remove'>('enqueue', 'remove'),
      recordSlot: fc.integer({ min: 1, max: 4 }),
      systolic: fc.integer({ min: 70, max: 210 }),
      minute: fc.integer({ min: 0, max: 59 }),
    })

    // A) 單一照護帳號下，任意非空字串 patientId（含連字號／Unicode）完全隔離。
    fc.assert(
      fc.property(
        distinctNonEmptyIdsArb,
        fc.array(opArb, { minLength: 1, maxLength: 30 }),
        ([patientA, patientB], ops) => {
          store.clear()
          const caregiver = CAREGIVERS[0]
          const patientOf = (t: 'A' | 'B') => (t === 'A' ? patientA : patientB)

          for (const op of ops) {
            const targetPatient = patientOf(op.target)
            const otherPatient = patientOf(op.target === 'A' ? 'B' : 'A')
            const otherSnapshot = queue.read(otherPatient, caregiver)

            const id = `rec-${op.recordSlot}`
            if (op.action === 'enqueue') {
              const queuedAt = `2026-10-06T01:${String(op.minute).padStart(2, '0')}:00.000Z`
              queue.enqueue({
                id,
                patient_id: targetPatient,
                recorded_by: caregiver,
                queued_at: queuedAt,
                systolic: op.systolic,
              })
            } else {
              queue.remove({ id, patient_id: targetPatient, recorded_by: caregiver })
            }

            // 操作 targetPatient 後，otherPatient 的讀取結果不可有任何變動。
            expect(queue.read(otherPatient, caregiver)).toEqual(otherSnapshot)
            // readAll 內所有項目的 patient_id 只能屬於各自寫入的病人。
            for (const item of queue.read(targetPatient, caregiver)) {
              expect(item.patient_id).toBe(targetPatient)
              expect(item.recorded_by).toBe(normalizePendingOwner(caregiver))
            }
          }
        },
      ),
      { seed: SEED + 2, numRuns: 100 },
    )

    // B) 多帳號交錯（care@example.com 與 other-care@example.com 後綴重疊）搭配真實 UUID 病人識別完全隔離。
    fc.assert(
      fc.property(
        distinctPatientUuidsArb,
        fc.array(opArb, { minLength: 1, maxLength: 30 }),
        ([patientA, patientB], ops) => {
          store.clear()
          const patientOf = (t: 'A' | 'B') => (t === 'A' ? patientA : patientB)
          const model = new Map<string, TestQueueItem>()
          const bucketKey = (patientId: string, owner: string, id: string) =>
            `${patientId}::${normalizePendingOwner(owner)}::${id}`

          for (const op of ops) {
            const targetPatient = patientOf(op.target)
            const targetOwner = CAREGIVERS[op.caregiverIdx]
            const otherPatient = patientOf(op.target === 'A' ? 'B' : 'A')
            const otherOwner = CAREGIVERS[op.caregiverIdx === 0 ? 1 : 0]

            // 記錄另外三個 (patient, caregiver) 組合的快照。
            const snapshotOtherPatientSameOwner = queue.read(otherPatient, targetOwner)
            const snapshotSamePatientOtherOwner = queue.read(targetPatient, otherOwner)
            const snapshotOtherAll = queue.readAll(otherOwner)

            const id = `rec-${op.recordSlot}`
            if (op.action === 'enqueue') {
              // 故意混入大小寫與空白，驗證 normalizePendingOwner 後仍嚴格歸屬同一桶。
              const rawOwner = op.caregiverIdx === 0 ? ' CARE@example.com ' : 'OTHER-care@example.com'
              const item: TestQueueItem = {
                id,
                patient_id: targetPatient,
                recorded_by: rawOwner,
                queued_at: `2026-10-06T01:${String(op.minute).padStart(2, '0')}:00.000Z`,
                systolic: op.systolic,
              }
              queue.enqueue(item)
              model.set(bucketKey(targetPatient, targetOwner, id), {
                ...item,
                recorded_by: normalizePendingOwner(targetOwner),
              })
            } else {
              queue.remove({ id, patient_id: targetPatient, recorded_by: targetOwner })
              model.delete(bucketKey(targetPatient, targetOwner, id))
            }

            expect(queue.read(otherPatient, targetOwner)).toEqual(snapshotOtherPatientSameOwner)
            expect(queue.read(targetPatient, otherOwner)).toEqual(snapshotSamePatientOtherOwner)
            expect(queue.readAll(otherOwner)).toEqual(snapshotOtherAll)

            const expectedTarget = [...model.values()]
              .filter(r => r.patient_id === targetPatient && r.recorded_by === normalizePendingOwner(targetOwner))
              .sort((l, r) => Date.parse(l.queued_at) - Date.parse(r.queued_at))
            expect(queue.read(targetPatient, targetOwner)).toEqual(expectedTarget)
          }
        },
      ),
      { seed: SEED + 3, numRuns: 100 },
    )
  })

  test('不變量 4（bloodPressurePendingQueue 非同步補送隔離）：flush(A) 不碰 B；flushAll 遇暫時性錯誤不破壞未送出病人佇列', async () => {
    // 為什麼絕不能打破：恢復連線後常駐補送器會執行 flush 或 flushAll；
    // 若 flush(patientA) 誤清或誤送 patientB，或 flushAll 斷線停下時弄丟剩餘病人的離線血壓紀錄，
    // 會導致照護紀錄在無聲無息中消失或寫進錯誤病人的病歷。
    const opArb = fc.oneof(
      fc.record({
        kind: fc.constant<'enqueue'>('enqueue'),
        target: fc.constantFrom<'A' | 'B'>('A', 'B'),
        slot: fc.integer({ min: 1, max: 4 }),
        systolic: fc.integer({ min: 80, max: 200 }),
        diastolic: fc.integer({ min: 45, max: 120 }),
        minute: fc.integer({ min: 0, max: 59 }),
      }),
      fc.record({
        kind: fc.constant<'remove'>('remove'),
        target: fc.constantFrom<'A' | 'B'>('A', 'B'),
        slot: fc.integer({ min: 1, max: 4 }),
      }),
      fc.record({
        kind: fc.constant<'flush'>('flush'),
        target: fc.constantFrom<'A' | 'B'>('A', 'B'),
        outcome: fc.constantFrom<'ok' | 'retryable' | 'partial-retryable' | 'permanent'>(
          'ok',
          'retryable',
          'partial-retryable',
          'permanent',
        ),
      }),
      fc.record({
        kind: fc.constant<'flushAll'>('flushAll'),
        first: fc.constantFrom<'A' | 'B' | 'NONE'>('A', 'B', 'NONE'),
        outcome: fc.constantFrom<'ok' | 'retryable'>('ok', 'retryable'),
      }),
    )

    const originalWarn = console.warn
    // 模擬斷線與權限拒絕路徑會觸發預期的 console.warn，暫時靜音避免洗版驗證輸出。
    console.warn = () => {}
    try {
      await fc.assert(
        fc.asyncProperty(
          distinctPatientUuidsArb,
          fc.array(opArb, { minLength: 1, maxLength: 20 }),
          async ([patientA, patientB], ops) => {
            store.clear()
            const caregiver = CAREGIVERS[0]
            const patientOf = (t: 'A' | 'B') => (t === 'A' ? patientA : patientB)
            const model = new Map<string, PendingBloodPressureRecord>()
            const makeKey = (patientId: string, id: string) => `${patientId}::${id}`

            for (const op of ops) {
              if (op.kind === 'enqueue') {
                const pid = patientOf(op.target)
                const id = `bp-${op.slot}`
                const rec: PendingBloodPressureRecord = {
                  id,
                  patient_id: pid,
                  recorded_by: caregiver,
                  systolic: op.systolic,
                  diastolic: op.diastolic,
                  pulse: 72,
                  measured_at: '2026-10-06T01:00:00.000Z',
                  queued_at: `2026-10-06T01:${String(op.minute).padStart(2, '0')}:00.000Z`,
                  source: 'manual_web',
                }
                const otherPid = patientOf(op.target === 'A' ? 'B' : 'A')
                const otherBefore = readPendingBloodPressureRecords(otherPid, caregiver)

                enqueuePendingBloodPressureRecord(rec)
                model.set(makeKey(pid, id), rec)

                expect(readPendingBloodPressureRecords(otherPid, caregiver)).toEqual(otherBefore)
              } else if (op.kind === 'remove') {
                const pid = patientOf(op.target)
                const id = `bp-${op.slot}`
                const otherPid = patientOf(op.target === 'A' ? 'B' : 'A')
                const otherBefore = readPendingBloodPressureRecords(otherPid, caregiver)

                removePendingBloodPressureRecord({ id, patient_id: pid, recorded_by: caregiver })
                model.delete(makeKey(pid, id))

                expect(readPendingBloodPressureRecords(otherPid, caregiver)).toEqual(otherBefore)
              } else if (op.kind === 'flush') {
                const pid = patientOf(op.target)
                const otherPid = patientOf(op.target === 'A' ? 'B' : 'A')
                const otherBefore = readPendingBloodPressureRecords(otherPid, caregiver)
                const sentIds: Array<{ id: string; patient_id: string }> = []

                const result = await flushPendingBloodPressureRecords({
                  patientId: pid,
                  recordedBy: caregiver,
                  save: async record => {
                    sentIds.push({ id: record.id, patient_id: record.patient_id })
                    if (op.outcome === 'retryable') throw new TypeError('Failed to fetch')
                    if (op.outcome === 'partial-retryable' && sentIds.length >= 2) {
                      throw new TypeError('Failed to fetch')
                    }
                    if (op.outcome === 'permanent') throw { code: '42501', message: 'permission denied', status: 403 }
                    return { ok: true }
                  },
                })

                // flush(target) 絕對不能送出或異動另一位病人的任何待送紀錄。
                expect(sentIds.every(item => item.patient_id === pid)).toBe(true)
                expect(readPendingBloodPressureRecords(otherPid, caregiver)).toEqual(otherBefore)

                if (op.outcome === 'ok' || op.outcome === 'partial-retryable') {
                  for (const synced of result.synced) {
                    model.delete(makeKey(pid, synced.id))
                  }
                } else {
                  expect(result.synced).toEqual([])
                }
              } else {
                const firstPatientId = op.first === 'NONE' ? undefined : patientOf(op.first)
                const sentRecords: PendingBloodPressureRecord[] = []

                const result = await flushAllPendingBloodPressureRecords({
                  recordedBy: caregiver,
                  firstPatientId,
                  save: async record => {
                    sentRecords.push(record)
                    if (op.outcome === 'retryable') throw new TypeError('Failed to fetch')
                    return { ok: true }
                  },
                })

                // 每筆交給 save 的紀錄都必須維持自己的 patient_id 與正確 model 對應，不能被覆蓋成 firstPatientId。
                for (const sent of sentRecords) {
                  expect(model.get(makeKey(sent.patient_id, sent.id))).toEqual(sent)
                }

                if (op.outcome === 'ok') {
                  for (const synced of result.synced) {
                    model.delete(makeKey(synced.patient_id, synced.id))
                  }
                } else if (firstPatientId && readPendingBloodPressureRecords(firstPatientId, caregiver).length > 0) {
                  // 若優先病人有待送資料且第一筆即遭遇可重試斷線錯誤，必須立即停下，不可繼續打第二位病人。
                  expect(sentRecords.every(r => r.patient_id === firstPatientId)).toBe(true)
                }
              }

              // 每一步結束後，各自讀取與 readAll 都必須與模型完全一致且不混雜。
              const expectedA = [...model.values()]
                .filter(r => r.patient_id === patientA)
                .sort((l, r) => Date.parse(l.queued_at) - Date.parse(r.queued_at))
              const expectedB = [...model.values()]
                .filter(r => r.patient_id === patientB)
                .sort((l, r) => Date.parse(l.queued_at) - Date.parse(r.queued_at))
              expect(readPendingBloodPressureRecords(patientA, caregiver)).toEqual(expectedA)
              expect(readPendingBloodPressureRecords(patientB, caregiver)).toEqual(expectedB)
              expect(readAllPendingBloodPressureRecords(caregiver).length).toBe(
                expectedA.length + expectedB.length,
              )
            }
          },
        ),
        { seed: SEED + 4, numRuns: 80 },
      )
    } finally {
      console.warn = originalWarn
    }
  })
})
