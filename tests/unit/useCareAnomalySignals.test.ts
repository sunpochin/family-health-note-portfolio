/*
檔案用途：驗證 useCareAnomalySignals 的兩項關鍵回歸：(1) 體重 180 天視窗與服藥／暫停短視窗拆開，
        且確定性排序與分頁可完整讀取超過 1,000 列的紀錄不誤報漏服（含 max_rows 小於單頁大小與分頁失敗封閉）；
        (2) 門檻設定綁定 patientId，切換病人或進出展示模式時不殘留前一位病人的設定與窗口。
所在層：tests/unit；透過 reactHookHarness 執行真實 hook，以記憶體假 Supabase 與可控 Promise 隔離遠端服務。
主要關聯：src/features/today/hooks/useCareAnomalySignals.ts、AGENTS.md § 3.5。
*/
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import { DEFAULT_CARE_ANOMALY_ALERT_SETTINGS, type CareAnomalyAlertSettings } from '../../src/lib/careAnomalySettings'
import { GENERAL_ADULT_RESOLVER } from '../../src/lib/bpStandards'
import { DEMO_MEILING_PATIENT_ID } from '../../src/lib/demoData'
import { CARE_DAY_START_HOUR, careDayBounds } from '../../src/lib/careDay'
import { TZ } from '../../src/lib/timezone'
import type { BpRecord } from '../../src/types/database'
import type { PatientId } from '../../src/types/ids'

dayjs.extend(utc)
dayjs.extend(timezone)

installReactHookHarness()

type QueryLog = {
  table: string
  filters: Array<{ op: 'eq' | 'gte'; column: string; value: unknown }>
  orders: Array<{ column: string; ascending: boolean }>
  range: [number, number] | null
}

type TableRow = Record<string, unknown>

const queryLogs: QueryLog[] = []
const bpHookCalls: Array<{ days: number; patientId: PatientId | undefined }> = []
let tableRows: Record<string, TableRow[]> = {}
let maxRowsPerResponse = 1000
let failPageAt: { table: string; rangeFrom: number } | null = null
let bpRecordsByPatient: Record<string, BpRecord[]> = {}
let pendingSettingsReads: Array<{
  patientId: string
  resolve: (value: CareAnomalyAlertSettings) => void
  reject: (error: Error) => void
}> = []

function careDayDate(daysAgo: number): string {
  return dayjs().tz(TZ).subtract(CARE_DAY_START_HOUR, 'hour').subtract(daysAgo, 'day').format('YYYY-MM-DD')
}

function noonTaipei(date: string): string {
  return `${date}T04:00:00.000Z`
}

function createFakeQuery(table: string) {
  const entry: QueryLog = { table, filters: [], orders: [], range: null }
  const chain: Record<string, unknown> = {
    select: () => chain,
    eq: (column: string, value: unknown) => {
      entry.filters.push({ op: 'eq', column, value })
      return chain
    },
    gte: (column: string, value: unknown) => {
      entry.filters.push({ op: 'gte', column, value })
      return chain
    },
    order: (column: string, options?: { ascending?: boolean }) => {
      entry.orders.push({ column, ascending: options?.ascending ?? true })
      return chain
    },
    range: (from: number, to: number) => {
      entry.range = [from, to]
      return chain
    },
    then: (resolve: (value: { data: TableRow[] | null; error: unknown }) => unknown, reject?: (reason: unknown) => unknown) => {
      queryLogs.push(entry)
      if (failPageAt && failPageAt.table === table && entry.range?.[0] === failPageAt.rangeFrom) {
        return Promise.resolve({ data: null, error: new Error('simulated page error') }).then(resolve, reject)
      }
      let rows = [...(tableRows[table] ?? [])]
      for (const filter of entry.filters) {
        if (filter.op === 'eq') {
          rows = rows.filter(row => row[filter.column] === filter.value)
        } else {
          // ends_at 是 ISO 時間字串，須以時間戳比較才能正確處理 +08:00 與 Z 格式。
          rows = rows.filter(row => {
            const value = row[filter.column]
            if (filter.column === 'ends_at' && typeof value === 'string' && typeof filter.value === 'string') {
              return Date.parse(value) >= Date.parse(filter.value)
            }
            return String(value ?? '') >= String(filter.value ?? '')
          })
        }
      }
      for (let index = entry.orders.length - 1; index >= 0; index -= 1) {
        const order = entry.orders[index]
        rows.sort((left, right) => {
          const a = String(left[order.column] ?? '')
          const b = String(right[order.column] ?? '')
          const cmp = a.localeCompare(b)
          return order.ascending ? cmp : -cmp
        })
      }
      if (entry.range) {
        const [from, to] = entry.range
        const requestedEnd = Math.min(to + 1, from + maxRowsPerResponse)
        rows = rows.slice(from, requestedEnd)
      } else {
        rows = rows.slice(0, maxRowsPerResponse)
      }
      return Promise.resolve({ data: rows, error: null }).then(resolve, reject)
    },
  }
  return chain
}

mock.module('../../src/lib/supabase', () => ({
  supabase: {
    from: (table: string) => createFakeQuery(table),
  },
}))

mock.module('../../src/lib/careAnomalySettings', () => ({
  DEFAULT_CARE_ANOMALY_ALERT_SETTINGS,
  readCareAnomalyAlertSettings: (patientId: string) =>
    new Promise<CareAnomalyAlertSettings>((resolve, reject) => {
      pendingSettingsReads.push({ patientId, resolve, reject })
    }),
}))

mock.module('../../src/hooks/useBpRecords', () => ({
  useBpRecords: (days: number, patientId?: PatientId) => {
    bpHookCalls.push({ days, patientId })
    return {
      records: patientId ? (bpRecordsByPatient[patientId] ?? []) : [],
      loading: false,
      error: null,
      isOfflineData: false,
      cacheUpdatedAt: null,
      refetch: async () => undefined,
    }
  },
}))

mock.module('../../src/features/vitals/hooks/useBpEvaluator', () => ({
  useBpEvaluator: () => ({ resolver: GENERAL_ADULT_RESOLVER }),
}))

mock.module('../../src/lib/i18n', () => ({
  useI18n: () => ({
    locale: 'zh' as const,
    text: (value: { zh: string }) => value.zh,
  }),
}))

const { useCareAnomalySignals } = await import('../../src/features/today/hooks/useCareAnomalySignals')

const settle = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}

function makePlan(patientId: string, medicationId = 'med-1') {
  return {
    id: `plan-${patientId}-${medicationId}`,
    patient_id: patientId,
    medication_id: medicationId,
    created_at: `${careDayDate(200)}T00:00:00.000Z`,
    active: true,
    as_needed: false,
  }
}

function makeBpRecord(patientId: string, date: string, id: string): BpRecord {
  return {
    id,
    systolic: 155,
    diastolic: 88,
    pulse: 72,
    measured_at: noonTaipei(date),
    source: 'manual_web',
    recorded_by: 'caregiver@example.com',
    patient_id: patientId,
    created_at: noonTaipei(date),
  }
}

beforeEach(() => {
  queryLogs.length = 0
  bpHookCalls.length = 0
  tableRows = {}
  maxRowsPerResponse = 1000
  failPageAt = null
  bpRecordsByPatient = {}
  pendingSettingsReads = []
})

describe('useCareAnomalySignals: 查詢視窗拆開與分頁防截斷', () => {
  test('weightDropWindowDays = 180 時服藥與暫停僅查短窗，且超過 1,000 列仍完整分頁讀取不誤報漏服', async () => {
    const patientId = 'patient-a' as PatientId
    const today = careDayDate(0)
    const yesterday = careDayDate(1)
    const expectedWeightSince = careDayDate(179)
    const expectedMedicationSince = careDayDate(3) // missedMedicationThresholdDays (3) + 1 = 4 天視窗

    // 180 天 × 6 劑 = 1,080 列；若未拆窗且無分頁，會被 max_rows = 1000 截斷。
    const intakeLogs: TableRow[] = []
    for (let dayOffset = 0; dayOffset < 180; dayOffset += 1) {
      const date = careDayDate(dayOffset)
      for (let dose = 0; dose < 6; dose += 1) {
        intakeLogs.push({
          id: `dose-${String(dayOffset).padStart(3, '0')}-${dose}`,
          patient_id: patientId,
          care_date: date,
          taken_on: date,
        })
      }
    }
    // 額外在短窗最早一天塞滿 1,020 列，確保就算已拆短窗也必須跨 1,000 列分頁才讀得到昨天的紀錄。
    for (let extra = 0; extra < 1020; extra += 1) {
      intakeLogs.push({
        id: `bulk-${String(extra).padStart(4, '0')}`,
        patient_id: patientId,
        care_date: expectedMedicationSince,
        taken_on: expectedMedicationSince,
      })
    }

    // 體重放 1,050 列（最早一天 60 kg、昨天 54 kg，跌幅 10%），模擬跨 1,000 列分頁後仍正確偵測體重下降。
    const weightRows: TableRow[] = [
      { id: 'w-latest', patient_id: patientId, measured_on: yesterday, weight_kg: 54 },
      { id: 'w-earliest', patient_id: patientId, measured_on: expectedWeightSince, weight_kg: 60 },
    ]
    for (let i = 0; i < 1048; i += 1) {
      weightRows.push({
        id: `w-mid-${String(i).padStart(4, '0')}`,
        patient_id: patientId,
        measured_on: careDayDate(10),
        weight_kg: 58,
      })
    }

    tableRows = {
      medication_plans: [makePlan(patientId)],
      medication_intake_logs: intakeLogs,
      patient_weight_measurement_records: weightRows,
      medication_hold_events: [],
    }

    const hook = renderHook(() => useCareAnomalySignals(patientId))
    await settle()

    expect(pendingSettingsReads).toHaveLength(1)
    pendingSettingsReads[0].resolve({
      ...DEFAULT_CARE_ANOMALY_ALERT_SETTINGS,
      weightDropWindowDays: 180,
      weightDropThresholdPercent: 5,
      missedMedicationThresholdDays: 3,
    })
    await settle(12)

    const result = hook.rerender()
    expect(result.loading).toBe(false)
    expect(result.checkFailed).toBe(false)
    expect(result.items.some(item => item.id === 'anomaly:missed_medication')).toBe(false)
    expect(result.items.some(item => item.id === 'anomaly:weight_drop')).toBe(true)

    const weightLogs = queryLogs.filter(log => log.table === 'patient_weight_measurement_records')
    const doseLogs = queryLogs.filter(log => log.table === 'medication_intake_logs')
    const holdLogs = queryLogs.filter(log => log.table === 'medication_hold_events')

    expect(weightLogs[0].filters).toContainEqual({ op: 'gte', column: 'measured_on', value: expectedWeightSince })
    expect(weightLogs[0].orders).toEqual([
      { column: 'measured_on', ascending: false },
      { column: 'id', ascending: false },
    ])
    expect(weightLogs.length).toBe(4) // 1,050 列 ÷ 500 = 3 頁資料 + 1 空頁確認結束

    expect(doseLogs[0].filters).toContainEqual({ op: 'gte', column: 'taken_on', value: expectedMedicationSince })
    expect(doseLogs[0].orders).toEqual([
      { column: 'taken_on', ascending: false },
      { column: 'id', ascending: false },
    ])
    expect(doseLogs.length).toBe(4) // 短窗 1,044 列（24 + 1,020）÷ 500 = 3 頁資料 + 1 空頁確認結束
    expect(doseLogs.map(log => log.range)).toEqual([
      [0, 499],
      [500, 999],
      [1000, 1499],
      [1044, 1543],
    ])

    expect(holdLogs[0].filters).toContainEqual({ op: 'gte', column: 'ends_at', value: `${expectedMedicationSince}T00:00:00+08:00` })
    expect(holdLogs[0].orders).toEqual([
      { column: 'ends_at', ascending: false },
      { column: 'id', ascending: false },
    ])
    expect(today).not.toBe(expectedMedicationSince)
    hook.unmount()
  })

  test('server max_rows 小於單頁大小（200）且暫停紀錄超過 1,000 列時仍讀到空頁，完整豁免已暫停照護日', async () => {
    maxRowsPerResponse = 200
    const patientId = 'patient-hold' as PatientId
    const yesterday = careDayDate(1)
    const bounds = careDayBounds(yesterday)

    // 刻意將真正有效的整日暫停事件排在最舊的位置，前面的 1,020 列全為無效的 release 雜訊，
    // 確保只有分頁一路讀到空頁才能看到這筆 hold 而不誤報漏服。
    const holdEvents: TableRow[] = [
      {
        id: '00000-real-hold',
        patient_id: patientId,
        medication_id: 'med-1',
        medication_name: 'Med 1',
        intake_id: null,
        action: 'hold',
        rule_day: yesterday,
        starts_at: bounds.start.toISOString(),
        ends_at: bounds.end.toISOString(),
        care_date: yesterday,
        reason: 'bp low',
        related_event_id: null,
        created_at: bounds.start.toISOString(),
        actual_at: null,
        rule_snapshot: null,
        reading_snapshot: null,
      },
    ]
    for (let i = 0; i < 1020; i += 1) {
      holdEvents.push({
        id: `z-noise-${String(i).padStart(4, '0')}`,
        patient_id: patientId,
        medication_id: 'med-1',
        medication_name: 'Med 1',
        intake_id: null,
        action: 'release',
        rule_day: careDayDate(0),
        starts_at: careDayBounds(careDayDate(0)).start.toISOString(),
        ends_at: careDayBounds(careDayDate(0)).end.toISOString(),
        care_date: careDayDate(0),
        reason: 'noise',
        related_event_id: 'unrelated-hold',
        created_at: careDayBounds(careDayDate(0)).start.toISOString(),
        actual_at: null,
        rule_snapshot: null,
        reading_snapshot: null,
      })
    }

    tableRows = {
      medication_plans: [makePlan(patientId)],
      medication_intake_logs: [],
      patient_weight_measurement_records: [],
      medication_hold_events: holdEvents,
    }

    const hook = renderHook(() => useCareAnomalySignals(patientId))
    await settle()
    pendingSettingsReads[0].resolve({
      ...DEFAULT_CARE_ANOMALY_ALERT_SETTINGS,
      missedMedicationThresholdDays: 1,
    })
    await settle(16)

    const result = hook.rerender()
    expect(result.loading).toBe(false)
    expect(result.checkFailed).toBe(false)
    expect(result.items.some(item => item.id === 'anomaly:missed_medication')).toBe(false)
    const holdLogs = queryLogs.filter(log => log.table === 'medication_hold_events')
    expect(holdLogs.length).toBe(7) // 1,021 列 ÷ 200 = 6 頁資料 + 1 空頁
    hook.unmount()
  })

  test('服藥紀錄第二頁讀取失敗時失敗封閉：標記 checkFailed 且不誤報漏服', async () => {
    const patientId = 'patient-fail' as PatientId
    const yesterday = careDayDate(1)
    const logs: TableRow[] = []
    for (let i = 0; i < 600; i += 1) {
      logs.push({
        id: `dose-${String(i).padStart(4, '0')}`,
        patient_id: patientId,
        care_date: yesterday,
        taken_on: yesterday,
      })
    }
    failPageAt = { table: 'medication_intake_logs', rangeFrom: 500 }
    tableRows = {
      medication_plans: [makePlan(patientId)],
      medication_intake_logs: logs,
      patient_weight_measurement_records: [],
      medication_hold_events: [],
    }

    const hook = renderHook(() => useCareAnomalySignals(patientId))
    await settle()
    pendingSettingsReads[0].resolve({
      ...DEFAULT_CARE_ANOMALY_ALERT_SETTINGS,
      missedMedicationThresholdDays: 1,
    })
    await settle(12)

    const result = hook.rerender()
    expect(result.checkFailed).toBe(true)
    expect(result.items.some(item => item.id === 'anomaly:missed_medication')).toBe(false)
    hook.unmount()
  })
})

describe('useCareAnomalySignals: 門檻設定綁定 patientId（AGENTS.md § 3.5）', () => {
  test('從病人 A 切到病人 B 時立刻失效舊設定，待 B 設定讀完前不以 A 門檻查詢或判讀', async () => {
    let activePatient: PatientId = 'patient-a' as PatientId
    bpRecordsByPatient = {
      'patient-a': [makeBpRecord('patient-a', careDayDate(1), 'bp-a-1')],
      'patient-b': [makeBpRecord('patient-b', careDayDate(1), 'bp-b-1')],
    }
    tableRows = {
      medication_plans: [makePlan('patient-a'), makePlan('patient-b')],
      // 病人 B 在 3 天前有服藥，連續未紀錄為 2 天：低於 B 的門檻（7 天），但若殘留 A 的門檻（1 天）就會誤報。
      medication_intake_logs: [
        { id: 'dose-b-3d', patient_id: 'patient-b', care_date: careDayDate(3), taken_on: careDayDate(3) },
      ],
      patient_weight_measurement_records: [],
      medication_hold_events: [],
    }

    const hook = renderHook(() => useCareAnomalySignals(activePatient))
    // 冷啟動尚未讀完 A 設定前，不得呼叫 useBpRecords(A) 或查詢資料表。
    await settle()
    expect(queryLogs).toHaveLength(0)
    expect(bpHookCalls.some(call => call.patientId === 'patient-a')).toBe(false)

    const settingsA: CareAnomalyAlertSettings = {
      enabled: true,
      weightDropWindowDays: 180,
      weightDropThresholdPercent: 5,
      missedMedicationThresholdDays: 1,
      bpHighStreakThresholdDays: 1,
      nightLowBpWindowDays: 30,
      nightLowBpThresholdCount: 1,
    }
    pendingSettingsReads[0].resolve(settingsA)
    await settle(10)

    const afterA = hook.rerender()
    expect(afterA.loading).toBe(false)
    expect(afterA.items.some(item => item.id === 'anomaly:bp_high_streak')).toBe(true)
    expect(bpHookCalls.some(call => call.patientId === 'patient-a' && call.days === 30)).toBe(true)

    // 切換至病人 B：清空觀察紀錄以便只檢查 B 的查詢與呼叫。
    queryLogs.length = 0
    bpHookCalls.length = 0
    activePatient = 'patient-b' as PatientId
    const rightAfterSwitch = hook.rerender()
    expect(rightAfterSwitch.items).toEqual([])
    expect(rightAfterSwitch.loading).toBe(true)
    expect(rightAfterSwitch.checkFailed).toBe(false)

    await settle()
    // B 的設定尚未回來：不得以 A 的視窗對 B 發出任何資料查詢，也不得把 B 丟進 useBpRecords。
    expect(pendingSettingsReads.map(read => read.patientId)).toEqual(['patient-a', 'patient-b'])
    expect(queryLogs).toHaveLength(0)
    expect(bpHookCalls.some(call => call.patientId === 'patient-b')).toBe(false)

    // Resolve B 的設定（門檻比 A 寬鬆，1 天偏高不應觸發示警）。
    const settingsB: CareAnomalyAlertSettings = {
      enabled: true,
      weightDropWindowDays: 14,
      weightDropThresholdPercent: 10,
      missedMedicationThresholdDays: 7,
      bpHighStreakThresholdDays: 5,
      nightLowBpWindowDays: 7,
      nightLowBpThresholdCount: 5,
    }
    pendingSettingsReads[1].resolve(settingsB)
    await settle(10)

    const afterB = hook.rerender()
    expect(afterB.loading).toBe(false)
    expect(afterB.checkFailed).toBe(false)
    expect(afterB.items.some(item => item.id === 'anomaly:bp_high_streak')).toBe(false)
    expect(afterB.items.some(item => item.id === 'anomaly:missed_medication')).toBe(false)
    expect(bpHookCalls.some(call => call.patientId === 'patient-b' && call.days === 7)).toBe(true)
    expect(bpHookCalls.some(call => call.patientId === 'patient-b' && call.days === 30)).toBe(false)

    const bWeightLog = queryLogs.find(log => log.table === 'patient_weight_measurement_records')
    const bDoseLog = queryLogs.find(log => log.table === 'medication_intake_logs')
    expect(bWeightLog?.filters).toContainEqual({ op: 'gte', column: 'measured_on', value: careDayDate(13) })
    expect(bDoseLog?.filters).toContainEqual({ op: 'gte', column: 'taken_on', value: careDayDate(7) })
    hook.unmount()
  })

  test('從病人 A 切到 demo 再切回病人 B 時，demo 期間完全清空設定且不殘留 A 的門檻', async () => {
    let activePatient: PatientId = 'patient-a' as PatientId
    bpRecordsByPatient = {
      'patient-a': [makeBpRecord('patient-a', careDayDate(1), 'bp-a-1')],
      'patient-b': [makeBpRecord('patient-b', careDayDate(1), 'bp-b-1')],
    }
    tableRows = {
      medication_plans: [makePlan('patient-a'), makePlan('patient-b')],
      // 病人 B 在 3 天前有服藥，連續未紀錄為 2 天：低於 B 的門檻（7 天），但若殘留 A 的門檻（1 天）就會誤報。
      medication_intake_logs: [
        { id: 'dose-b-3d', patient_id: 'patient-b', care_date: careDayDate(3), taken_on: careDayDate(3) },
      ],
      patient_weight_measurement_records: [],
      medication_hold_events: [],
    }

    const hook = renderHook(() => useCareAnomalySignals(activePatient))
    await settle()
    pendingSettingsReads[0].resolve({
      enabled: true,
      weightDropWindowDays: 180,
      weightDropThresholdPercent: 5,
      missedMedicationThresholdDays: 1,
      bpHighStreakThresholdDays: 1,
      nightLowBpWindowDays: 30,
      nightLowBpThresholdCount: 1,
    })
    await settle(10)
    expect(hook.rerender().items.length).toBeGreaterThan(0)

    queryLogs.length = 0
    bpHookCalls.length = 0
    activePatient = DEMO_MEILING_PATIENT_ID as PatientId
    const inDemo = hook.rerender()
    expect(inDemo.items).toEqual([])
    expect(inDemo.loading).toBe(false)
    expect(inDemo.checkFailed).toBe(false)
    await settle()
    expect(pendingSettingsReads).toHaveLength(1)
    expect(queryLogs).toHaveLength(0)

    activePatient = 'patient-b' as PatientId
    const backToReal = hook.rerender()
    expect(backToReal.items).toEqual([])
    expect(backToReal.loading).toBe(true)
    await settle()
    expect(pendingSettingsReads.map(read => read.patientId)).toEqual(['patient-a', 'patient-b'])
    expect(queryLogs).toHaveLength(0)
    expect(bpHookCalls.some(call => call.patientId === 'patient-b')).toBe(false)

    // B 設定讀取失敗時必須失敗封閉並回報 checkFailed，不沿用 A 或預設門檻送出查詢。
    pendingSettingsReads[1].reject(new Error('settings down'))
    await settle(8)
    const afterFailure = hook.rerender()
    expect(afterFailure.items).toEqual([])
    expect(afterFailure.loading).toBe(false)
    expect(afterFailure.checkFailed).toBe(true)
    expect(queryLogs).toHaveLength(0)
    expect(bpHookCalls.some(call => call.patientId === 'patient-b')).toBe(false)
    hook.unmount()
  })

  test('切換病人後若病人 A 的設定回應才遲到，不得套用到病人 B', async () => {
    let activePatient: PatientId = 'patient-a' as PatientId
    bpRecordsByPatient = {
      'patient-a': [makeBpRecord('patient-a', careDayDate(1), 'bp-a-1')],
      'patient-b': [makeBpRecord('patient-b', careDayDate(1), 'bp-b-1')],
    }
    tableRows = {
      medication_plans: [makePlan('patient-a'), makePlan('patient-b')],
      medication_intake_logs: [],
      patient_weight_measurement_records: [],
      medication_hold_events: [],
    }

    const hook = renderHook(() => useCareAnomalySignals(activePatient))
    await settle()
    expect(pendingSettingsReads.map(read => read.patientId)).toEqual(['patient-a'])

    activePatient = 'patient-b' as PatientId
    hook.rerender()
    await settle()
    expect(pendingSettingsReads.map(read => read.patientId)).toEqual(['patient-a', 'patient-b'])

    // A 的回應遲到：必須被取消／忽略，不得讓 B 進入 ready 或觸發資料查詢。
    pendingSettingsReads[0].resolve({
      enabled: true,
      weightDropWindowDays: 180,
      weightDropThresholdPercent: 5,
      missedMedicationThresholdDays: 1,
      bpHighStreakThresholdDays: 1,
      nightLowBpWindowDays: 30,
      nightLowBpThresholdCount: 1,
    })
    await settle(8)
    const whileBPending = hook.rerender()
    expect(whileBPending.items).toEqual([])
    expect(whileBPending.loading).toBe(true)
    expect(whileBPending.checkFailed).toBe(false)
    expect(queryLogs).toHaveLength(0)
    expect(bpHookCalls.some(call => call.patientId === 'patient-b')).toBe(false)
    hook.unmount()
  })
})
