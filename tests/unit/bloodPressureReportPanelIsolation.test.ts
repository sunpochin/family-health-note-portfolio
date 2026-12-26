/*
檔案用途：驗證 BloodPressureReportPanel 在「病人 A 載完 → 切到有血壓快取的病人 B」的情境下，
當 preVisitSources／用藥查詢尚未回來、遲到回應、失敗（.catch），或血壓紀錄混入他人物件時，
畫面與匯出都不含病人 A 任何資料，且未對齊或失敗時不可匯出。
所在層：tests/unit 單元測試層；整合真實 BloodPressureReportPanel 與真實 usePreVisitSources，僅替身外部讀取邊界。
主要關聯：src/features/vitals/components/BloodPressureReportPanel.tsx、src/features/vitals/hooks/usePreVisitSources.ts。
*/
import { describe, expect, mock, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import { findAll, findButton, fire, textContent } from './helpers/elementTree'
import { GENERAL_ADULT_RESOLVER } from '../../src/lib/bpStandards'
import type { BpRecord, MedicationCatalog, PatientLabResult } from '../../src/types/database'
import type { CareDueReminder } from '../../src/lib/careDueReminders'
import type { PreVisitSources } from '../../src/lib/preVisitSources'
import type { MedicationPlanChangeLogView, MedicationPlanView } from '../../src/lib/medication/medications'
import type { PatientId } from '../../src/types/ids'

installReactHookHarness()

const LOCALE_CONTEXT_VALUE = { locale: 'zh' as const, setLocale: () => {} }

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
const actualMedications = await import('../../src/lib/medication/medications')

let bpState: { records: BpRecord[]; loading: boolean; error: string | null } = { records: [], loading: false, error: null }
let evaluatorState = {
  patientId: 'patient-a',
  resolver: GENERAL_ADULT_RESOLVER,
  loading: false,
  error: null as unknown,
  reload: () => {},
}
let readPreVisitMock: (patientId: string) => Promise<PreVisitSources> = async () => emptySources()
let readMedHistoryMock: (patientId: string) => Promise<MedicationPlanChangeLogView[]> = async () => []
let readMedDayMock: (patientId: string) => Promise<{ plans: MedicationPlanView[] }> = async () => ({ plans: [] })

mock.module('../../src/hooks/useBpRecords', () => ({
  useBpRecords: () => ({
    records: bpState.records,
    loading: bpState.loading,
    error: bpState.error,
    isOfflineData: false,
    cacheUpdatedAt: null,
    refetch: () => {},
  }),
}))

mock.module('../../src/features/vitals/hooks/useBpEvaluator', () => ({
  BpStandardProvider: ({ children }: { patientId: string; children: unknown }) => children,
  useBpEvaluator: () => evaluatorState,
}))

mock.module('../../src/lib/preVisitSources', () => ({
  ...actualPreVisitSources,
  readPreVisitSources: (patientId: string) => readPreVisitMock(patientId),
}))

mock.module('../../src/lib/medication/medications', () => ({
  ...actualMedications,
  readMedicationHistory: (patientId: string) => readMedHistoryMock(patientId),
  readMedicationDay: (patientId: string) => readMedDayMock(patientId),
}))

mock.module('../../src/features/vitals/hooks/useAddBriefToVisitQuestions', () => ({
  useAddBriefToVisitQuestions: () => ({ statusOf: () => 'available', add: () => {}, errorMessage: null }),
}))

// 用最小替身攔截傳給圖表、報告與匯出元件的 props，精準斷言跨病人資料是否洩漏以及 canExport 狀態。
mock.module('../../src/features/vitals/components/DashboardChart', () => ({
  DashboardChart: () => null,
}))
mock.module('../../src/features/vitals/components/DashboardStatsCards', () => ({
  DashboardStatsCards: () => null,
}))
mock.module('../../src/features/vitals/components/RecordReport', () => ({
  RecordReport: () => null,
}))
mock.module('../../src/features/vitals/components/ReportExportActions', () => ({
  ReportExportActions: () => null,
}))

const { BloodPressureReportPanel } = await import('../../src/features/vitals/components/BloodPressureReportPanel')
const { DashboardChart } = await import('../../src/features/vitals/components/DashboardChart')
const { RecordReport } = await import('../../src/features/vitals/components/RecordReport')
const { ReportExportActions } = await import('../../src/features/vitals/components/ReportExportActions')

function emptySources(): PreVisitSources {
  return {
    medicationChanges: { status: 'ok', data: [] },
    timelineEntries: { status: 'ok', data: [] },
    dueReminders: { status: 'ok', data: [] },
    labResults: { status: 'ok', data: [] },
  }
}

function bpRecord(patientId: string, id: string, systolic: number): BpRecord {
  const now = new Date().toISOString()
  return {
    id,
    systolic,
    diastolic: 80,
    pulse: 70,
    measured_at: now,
    source: 'manual',
    recorded_by: 'caregiver@example.com',
    patient_id: patientId,
    created_at: now,
  }
}

function medCatalog(id: string, brandNameZh: string): MedicationCatalog {
  return {
    id,
    drug_product_id: null,
    brand_name: brandNameZh,
    brand_name_zh: brandNameZh,
    generic_name: 'Generic',
    strength_mg: 5,
    dosage_form: 'tablet',
    specialties: [],
    verification_status: 'unverified',
    tfda_license_number: null,
    nhi_drug_code: null,
    appearance_note: null,
    appearance_color: null,
    appearance_shape: null,
    appearance_photo_url: null,
    atc_code: 'C09AA05',
  }
}

function medChange(patientId: string, id: string, label: string): MedicationPlanChangeLogView {
  const now = new Date().toISOString()
  return {
    id,
    patient_id: patientId,
    action: 'create',
    plan_id: `plan-${id}`,
    medication_id: `med-${id}`,
    schedule_slot: 'morning',
    dose_amount: 1,
    dose_count: 1,
    as_needed: false,
    reason: label,
    actor_email: 'caregiver@example.com',
    before_snapshot: {},
    after_snapshot: { dose_amount: 1, dose_count: 1, schedule_slot: 'morning', active: true },
    recorded_at: now,
    effective_at: now,
    created_at: now,
    medication: medCatalog(`med-${id}`, label),
  }
}

function currentMed(patientId: string, id: string, label: string): MedicationPlanView {
  return {
    id,
    account_email: 'caregiver@example.com',
    patient_id: patientId,
    medication_id: `med-${id}`,
    schedule_slot: 'morning',
    as_needed: false,
    dose_amount: 1,
    dose_count: 1,
    display_order: 1,
    active: true,
    created_at: new Date().toISOString(),
    medication: medCatalog(`med-${id}`, label),
    instruction: null,
  }
}

function dueReminder(patientId: string, id: string): CareDueReminder {
  const twoDaysAgoKey = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  return {
    id,
    patient_id: patientId,
    reminder_type: 'medication_refill',
    medication_plan_id: null,
    days_supply: 30,
    start_date: twoDaysAgoKey,
    due_date: twoDaysAgoKey,
    threshold_days: 7,
    status: 'active',
    completed_at: null,
    created_by_user_id: null,
    related_entry_id: null,
    related_lab_result_id: null,
    visit_department: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
}

function labResult(patientId: string, id: string): PatientLabResult {
  const now = new Date().toISOString()
  return {
    id,
    patient_id: patientId,
    item_code: 'K',
    value: 2.9,
    unit: 'mmol/L',
    reference_low: 3.5,
    reference_high: 5.1,
    sampled_at: now,
    institution: null,
    notes: null,
    source: 'manual',
    source_fingerprint: null,
    recorded_by: 'caregiver@example.com',
    created_at: now,
  }
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

function contentOf(patientId: PatientId, subjectLabel: string) {
  const outer = BloodPressureReportPanel({
    patientId,
    days: 7,
    subjectLabel,
    userEmail: 'caregiver@example.com',
  }) as { props: { children: { key: string | null; type: (props: Record<string, unknown>) => unknown; props: Record<string, unknown> } } }
  return outer.props.children
}

function findStub(tree: unknown, component: unknown) {
  return findAll(tree, element => element.type === component)[0] ?? null
}

function mountPanel(initialPatientId: PatientId, initialLabel: string) {
  let patientId = initialPatientId
  let subjectLabel = initialLabel
  const frames: unknown[] = []
  const view = renderHook(() => {
    const child = contentOf(patientId, subjectLabel)
    const rendered = child.type(child.props)
    frames.push(rendered)
    return rendered
  }, { defaultContext: LOCALE_CONTEXT_VALUE })
  return {
    view,
    frames,
    switchPatient: (nextPatientId: PatientId, nextLabel: string) => {
      patientId = nextPatientId
      subjectLabel = nextLabel
      frames.length = 0
      return view.rerender()
    },
  }
}

describe('BloodPressureReportPanel 跨病人隔離與匯出閘門', () => {
  test('外層以 patientId 作為內容子樹 key，確保切換對象時整組 hook 重建', () => {
    expect(contentOf('patient-a', '病人A').key).toBe('patient-a')
    expect(contentOf('patient-b', '病人B').key).toBe('patient-b')
  })

  test('病人 A 載完後切到命中血壓快取的病人 B：preVisitSources 或用藥未回來時只顯示載入中，不含任何 A 資料與匯出列', async () => {
    const preVisitA = deferred<PreVisitSources>()
    const medHistA = deferred<MedicationPlanChangeLogView[]>()
    const medDayA = deferred<{ plans: MedicationPlanView[] }>()
    const preVisitB = deferred<PreVisitSources>()
    const medHistB = deferred<MedicationPlanChangeLogView[]>()
    const medDayB = deferred<{ plans: MedicationPlanView[] }>()

    readPreVisitMock = (id) => (id === 'patient-a' ? preVisitA.promise : preVisitB.promise)
    readMedHistoryMock = (id) => (id === 'patient-a' ? medHistA.promise : medHistB.promise)
    readMedDayMock = (id) => (id === 'patient-a' ? medDayA.promise : medDayB.promise)

    bpState = { records: [bpRecord('patient-a', 'bp-a', 150)], loading: false, error: null }
    evaluatorState = { patientId: 'patient-a', resolver: GENERAL_ADULT_RESOLVER, loading: false, error: null, reload: () => {} }

    const panel = mountPanel('patient-a', '病人A')
    preVisitA.resolve({
      medicationChanges: { status: 'ok', data: [medChange('patient-a', 'change-a', 'A專屬藥')] },
      timelineEntries: { status: 'ok', data: [] },
      dueReminders: { status: 'ok', data: [dueReminder('patient-a', 'rem-a')] },
      labResults: { status: 'ok', data: [labResult('patient-a', 'lab-a')] },
    })
    medHistA.resolve([medChange('patient-a', 'change-a', 'A專屬藥')])
    medDayA.resolve({ plans: [currentMed('patient-a', 'plan-a', 'A專屬藥')] })
    await settle()
    const treeA = panel.view.rerender()
    expect((findStub(treeA, ReportExportActions)?.props.canExport)).toBe(true)
    expect((findStub(treeA, DashboardChart)?.props.medicationChanges as MedicationPlanChangeLogView[]).map(c => c.id)).toEqual(['change-a'])
    expect((findStub(treeA, RecordReport)?.props.currentMedications as MedicationPlanView[]).map(p => p.id)).toEqual(['plan-a'])

    // 切到已命中血壓快取（loading: false）的病人 B，但 preVisitSources 與用藥仍未回來。
    bpState = { records: [bpRecord('patient-b', 'bp-b', 118)], loading: false, error: null }
    evaluatorState = { patientId: 'patient-b', resolver: GENERAL_ADULT_RESOLVER, loading: false, error: null, reload: () => {} }

    const treeSwitching = panel.switchPatient('patient-b', '病人B')
    // effect 跑之前的第一個 frame 與 effect 跑之後，都只能是載入中，不能出現圖表、報告或匯出元件。
    for (const frame of [panel.frames[0], treeSwitching]) {
      expect(textContent(frame)).toContain('載入中')
      expect(findStub(frame, ReportExportActions)).toBeNull()
      expect(findStub(frame, DashboardChart)).toBeNull()
      expect(findStub(frame, RecordReport)).toBeNull()
    }

    // 只有 preVisitSources B 先回來、用藥 B 尚未回來時仍必須擋住。
    preVisitB.resolve({
      medicationChanges: { status: 'ok', data: [medChange('patient-b', 'change-b', 'B專屬藥')] },
      timelineEntries: { status: 'ok', data: [] },
      dueReminders: { status: 'ok', data: [dueReminder('patient-b', 'rem-b')] },
      labResults: { status: 'ok', data: [] },
    })
    await settle()
    const waitingMeds = panel.view.rerender()
    expect(textContent(waitingMeds)).toContain('載入中')
    expect(findStub(waitingMeds, ReportExportActions)).toBeNull()

    medHistB.resolve([medChange('patient-b', 'change-b', 'B專屬藥')])
    medDayB.resolve({ plans: [currentMed('patient-b', 'plan-b', 'B專屬藥')] })
    await settle()

    const treeB = panel.view.rerender()
    const exportProps = findStub(treeB, ReportExportActions)?.props
    const chartProps = findStub(treeB, DashboardChart)?.props
    const reportProps = findStub(treeB, RecordReport)?.props
    expect(exportProps?.canExport).toBe(true)
    expect((exportProps?.records as BpRecord[]).map(r => r.id)).toEqual(['bp-b'])
    expect((exportProps?.trajectoryEvents as Array<{ id: string }>).map(e => e.id)).toEqual(['rem-b', 'change-b'])
    expect((chartProps?.medicationChanges as MedicationPlanChangeLogView[]).map(c => c.id)).toEqual(['change-b'])
    expect((reportProps?.currentMedications as MedicationPlanView[]).map(p => p.id)).toEqual(['plan-b'])
    expect(JSON.stringify(exportProps)).not.toContain('change-a')
    expect(JSON.stringify(exportProps)).not.toContain('rem-a')
    expect(JSON.stringify(exportProps)).not.toContain('lab-a')
    panel.view.unmount()
  })

  test('遲到的病人 A 用藥與 preVisitSources 回應（resolve／reject）在切換至病人 B 後一律被丟棄', async () => {
    const preVisitA = deferred<PreVisitSources>()
    const medHistA = deferred<MedicationPlanChangeLogView[]>()
    const medDayA = deferred<{ plans: MedicationPlanView[] }>()
    const preVisitB = deferred<PreVisitSources>()
    const medHistB = deferred<MedicationPlanChangeLogView[]>()
    const medDayB = deferred<{ plans: MedicationPlanView[] }>()

    readPreVisitMock = (id) => (id === 'patient-a' ? preVisitA.promise : preVisitB.promise)
    readMedHistoryMock = (id) => (id === 'patient-a' ? medHistA.promise : medHistB.promise)
    readMedDayMock = (id) => (id === 'patient-a' ? medDayA.promise : medDayB.promise)

    bpState = { records: [bpRecord('patient-a', 'bp-a', 150)], loading: false, error: null }
    evaluatorState = { patientId: 'patient-a', resolver: GENERAL_ADULT_RESOLVER, loading: false, error: null, reload: () => {} }
    const panel = mountPanel('patient-a', '病人A')

    bpState = { records: [bpRecord('patient-b', 'bp-b', 118)], loading: false, error: null }
    evaluatorState = { patientId: 'patient-b', resolver: GENERAL_ADULT_RESOLVER, loading: false, error: null, reload: () => {} }
    panel.switchPatient('patient-b', '病人B')

    preVisitB.resolve(emptySources())
    medHistB.resolve([medChange('patient-b', 'change-b', 'B專屬藥')])
    medDayB.resolve({ plans: [currentMed('patient-b', 'plan-b', 'B專屬藥')] })
    await settle()

    // 讓先前尚未結束的病人 A 查詢分別遲到成功與失敗，不得覆寫病人 B 或誤觸錯誤態。
    preVisitA.resolve({
      medicationChanges: { status: 'ok', data: [medChange('patient-a', 'change-a-late', 'A遲到藥')] },
      timelineEntries: { status: 'ok', data: [] },
      dueReminders: { status: 'ok', data: [dueReminder('patient-a', 'rem-a-late')] },
      labResults: { status: 'ok', data: [] },
    })
    medHistA.resolve([medChange('patient-a', 'change-a-late', 'A遲到藥')])
    medDayA.reject(new Error('late patient A error'))
    await settle()

    const treeB = panel.view.rerender()
    expect(findStub(treeB, ReportExportActions)?.props.canExport).toBe(true)
    expect((findStub(treeB, DashboardChart)?.props.medicationChanges as MedicationPlanChangeLogView[]).map(c => c.id)).toEqual(['change-b'])
    expect((findStub(treeB, RecordReport)?.props.currentMedications as MedicationPlanView[]).map(p => p.id)).toEqual(['plan-b'])
    expect(textContent(treeB)).not.toContain('用藥資料讀取失敗')
    expect(JSON.stringify(findStub(treeB, ReportExportActions)?.props)).not.toContain('change-a-late')
    panel.view.unmount()
  })

  test('切換到病人 B 後用藥查詢失敗（.catch）：不含病人 A 資料、顯示可重試警示且停用匯出', async () => {
    let failMedsForB = true
    readPreVisitMock = async (id) => (id === 'patient-a'
      ? {
          medicationChanges: { status: 'ok', data: [medChange('patient-a', 'change-a', 'A專屬藥')] },
          timelineEntries: { status: 'ok', data: [] },
          dueReminders: { status: 'ok', data: [dueReminder('patient-a', 'rem-a')] },
          labResults: { status: 'ok', data: [] },
        }
      : emptySources())
    readMedHistoryMock = async (id) => {
      if (id === 'patient-a') return [medChange('patient-a', 'change-a', 'A專屬藥')]
      if (failMedsForB) throw new Error('med history failed')
      return [medChange('patient-b', 'change-b', 'B專屬藥')]
    }
    readMedDayMock = async (id) => {
      if (id === 'patient-a') return { plans: [currentMed('patient-a', 'plan-a', 'A專屬藥')] }
      if (failMedsForB) throw new Error('med day failed')
      return { plans: [currentMed('patient-b', 'plan-b', 'B專屬藥')] }
    }

    bpState = { records: [bpRecord('patient-a', 'bp-a', 142)], loading: false, error: null }
    evaluatorState = { patientId: 'patient-a', resolver: GENERAL_ADULT_RESOLVER, loading: false, error: null, reload: () => {} }
    const panel = mountPanel('patient-a', '病人A')
    await settle()
    expect(findStub(panel.view.rerender(), ReportExportActions)?.props.canExport).toBe(true)

    bpState = { records: [bpRecord('patient-b', 'bp-b', 120)], loading: false, error: null }
    evaluatorState = { patientId: 'patient-b', resolver: GENERAL_ADULT_RESOLVER, loading: false, error: null, reload: () => {} }
    panel.switchPatient('patient-b', '病人B')
    await settle()

    const failedTree = panel.view.rerender()
    expect(textContent(failedTree)).toContain('用藥資料讀取失敗')
    const exportProps = findStub(failedTree, ReportExportActions)?.props
    expect(exportProps?.canExport).toBe(false)
    expect((findStub(failedTree, DashboardChart)?.props.medicationChanges as MedicationPlanChangeLogView[])).toEqual([])
    expect((findStub(failedTree, RecordReport)?.props.currentMedications as MedicationPlanView[])).toEqual([])
    expect(JSON.stringify(exportProps)).not.toContain('change-a')
    expect(JSON.stringify(exportProps)).not.toContain('rem-a')

    // 重試後成功取得病人 B 用藥並恢復匯出。
    failMedsForB = false
    fire(findButton(failedTree, '重試'), 'onClick')
    await settle()
    const recoveredTree = panel.view.rerender()
    expect(findStub(recoveredTree, ReportExportActions)?.props.canExport).toBe(true)
    expect((findStub(recoveredTree, RecordReport)?.props.currentMedications as MedicationPlanView[]).map(p => p.id)).toEqual(['plan-b'])
    panel.view.unmount()
  })

  test('切換到病人 B 後 preVisitSources 整批拋錯：不含病人 A 資料、標示 unavailable 且停用匯出', async () => {
    let failPreVisitForB = true
    readPreVisitMock = async (id) => {
      if (id === 'patient-a') {
        return {
          medicationChanges: { status: 'ok', data: [medChange('patient-a', 'change-a', 'A專屬藥')] },
          timelineEntries: { status: 'ok', data: [] },
          dueReminders: { status: 'ok', data: [dueReminder('patient-a', 'rem-a')] },
          labResults: { status: 'ok', data: [] },
        }
      }
      if (failPreVisitForB) throw new Error('pre-visit failed')
      return emptySources()
    }
    readMedHistoryMock = async () => []
    readMedDayMock = async () => ({ plans: [] })

    bpState = { records: [bpRecord('patient-a', 'bp-a', 142)], loading: false, error: null }
    evaluatorState = { patientId: 'patient-a', resolver: GENERAL_ADULT_RESOLVER, loading: false, error: null, reload: () => {} }
    const panel = mountPanel('patient-a', '病人A')
    await settle()

    bpState = { records: [bpRecord('patient-b', 'bp-b', 120)], loading: false, error: null }
    evaluatorState = { patientId: 'patient-b', resolver: GENERAL_ADULT_RESOLVER, loading: false, error: null, reload: () => {} }
    panel.switchPatient('patient-b', '病人B')
    await settle()

    const failedTree = panel.view.rerender()
    expect(textContent(failedTree)).toContain('就診前資料讀取失敗')
    const exportProps = findStub(failedTree, ReportExportActions)?.props
    expect(exportProps?.canExport).toBe(false)
    expect(exportProps?.trajectoryEvents).toEqual([])
    expect(exportProps?.trajectorySourceStatus).toEqual({
      medicationChanges: 'unavailable',
      timelineEntries: 'unavailable',
      dueReminders: 'unavailable',
      labResults: 'unavailable',
    })
    expect(JSON.stringify(exportProps)).not.toContain('change-a')
    expect(JSON.stringify(exportProps)).not.toContain('rem-a')

    failPreVisitForB = false
    fire(findButton(failedTree, '重試'), 'onClick')
    await settle()
    expect(findStub(panel.view.rerender(), ReportExportActions)?.props.canExport).toBe(true)
    panel.view.unmount()
  })

  test('血壓紀錄混入其他 patient_id 時排除該筆並停用匯出', async () => {
    readPreVisitMock = async () => emptySources()
    readMedHistoryMock = async () => []
    readMedDayMock = async () => ({ plans: [] })
    bpState = {
      records: [bpRecord('patient-a', 'bp-foreign-a', 180), bpRecord('patient-b', 'bp-b', 122)],
      loading: false,
      error: null,
    }
    evaluatorState = { patientId: 'patient-b', resolver: GENERAL_ADULT_RESOLVER, loading: false, error: null, reload: () => {} }

    const panel = mountPanel('patient-b', '病人B')
    await settle()
    const tree = panel.view.rerender()
    expect(textContent(tree)).toContain('血壓紀錄對象不一致')
    const exportProps = findStub(tree, ReportExportActions)?.props
    expect(exportProps?.canExport).toBe(false)
    expect((exportProps?.records as BpRecord[]).map(r => r.id)).toEqual(['bp-b'])
    expect((findStub(tree, DashboardChart)?.props.records as BpRecord[]).map(r => r.id)).toEqual(['bp-b'])
    expect((findStub(tree, RecordReport)?.props.records as BpRecord[]).map(r => r.id)).toEqual(['bp-b'])
    panel.view.unmount()
  })
})
