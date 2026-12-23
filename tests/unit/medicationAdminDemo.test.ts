/*
檔案用途：驗證用藥管理資料層在 /demo 展示模式下改走 localStorage adapter，而非誤呼叫正式 Supabase。
所在層：tests/unit；使用真正的 demoStorage 實作（比照 demoStorage.test.ts 的模式），只 mock Supabase 讓它在被呼叫時直接失敗，藉此證明 demo 分支從未觸及正式資料庫。
主要關聯：src/lib/medication/medicationAdmin.ts 與 src/lib/demoStorage/（medication.ts）。
*/
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { DEMO_MEILING_PATIENT_ID } from '../../src/lib/demoData'

mock.module('../../src/lib/supabase', () => ({
  supabase: { from: () => { throw new Error('demo mode must not call Supabase') } },
}))

const { addExistingMedicationPlan, createMedicationPlan, readMedicationAdminData, setMedicationPlanActive } = await import('../../src/lib/medication/medicationAdmin')
const { clearPatientMedicationInstruction, readPatientMedicationInstructions, savePatientMedicationInstruction } = await import('../../src/lib/medication/medicationInstructions')
const { readDemoSequences, saveDemoSequence, beginDemoSequence, recordDemoSequence } = await import('../../src/lib/medication/medicationSequenceDemo')
const { loadState, saveState } = await import('../../src/lib/demoStorage/store')
import type { MedicationCorrectionInput } from '../../src/lib/medication/medicationAdmin'
import { careDateKey } from '../../src/lib/careDay'
import dayjs from 'dayjs'

const originalWindow = globalThis.window
const values = new Map<string, string>()

const fakeWindow = {
  location: { pathname: '/demo' },
  localStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => values.delete(key),
  },
} as unknown as Window & typeof globalThis

beforeEach(() => {
  values.clear()
  globalThis.window = fakeWindow
})

afterEach(() => {
  if (originalWindow) globalThis.window = originalWindow
  else delete (globalThis as { window?: Window & typeof globalThis }).window
})

function beginSyntheticSequence() {
  readDemoSequences(DEMO_MEILING_PATIENT_ID)
  const state = loadState()
  const steps = ['a', 'b'].map((suffix, index) => ({ plan_id: `sequence-demo-${DEMO_MEILING_PATIENT_ID}-${suffix}`,
    medication_name: `Demo ${suffix.toUpperCase()}`, dose_number: 1, site: 'eye', wait_minutes: index === 0 ? 0 : 5,
    dose_amount: 1, dosage_form: 'eye_drop', as_needed: false }))
  const sequenceId = saveDemoSequence({ patient_id: DEMO_MEILING_PATIENT_ID, title: 'Synthetic regression',
    instruction_source: 'doctor', instruction_note: 'Synthetic instructions', confirmed_on: careDateKey(), steps })
  const runId = beginDemoSequence(DEMO_MEILING_PATIENT_ID, sequenceId, crypto.randomUUID())
  return { state, steps, sequenceId, runId }
}

test.each(['brandName', 'brandNameZh', 'genericName'] as const)('demo correction of %s freezes the old sequence without losing actual use', async key => {
  const { steps, sequenceId, runId } = beginSyntheticSequence()
  const sourceId = crypto.randomUUID()
  recordDemoSequence(DEMO_MEILING_PATIENT_ID, runId, 0, sourceId, new Date(Date.now()-120_000).toISOString(), 'Synthetic actual use')
  const correction: MedicationCorrectionInput = { brandName: 'Demo B', brandNameZh: '', genericName: '', strengthMg: null,
    dosageForm: 'eye_drop', strengthLabel: '0.5%', appearanceColor: '', appearanceShape: '', appearancePhotoUrl: '' }
  // 先使原本濃度與修正值相同，確保測到的是單一名稱欄位更正。
  const before = loadState()
  before.medications.find(m => m.id === steps[1].plan_id)!.strength_label = '0.5%'
  saveState(before)
  correction[key] = 'Synthetic corrected identity'
  await addExistingMedicationPlan(steps[1].plan_id, DEMO_MEILING_PATIENT_ID, 'anytime', 1, false, 'Synthetic correction', steps[1].plan_id, correction)
  const saved = loadState()
  expect(saved.medicationSequences?.find(s => s.id === sequenceId)?.active).toBe(false)
  expect(saved.medicationSequenceRuns?.find(r => r.id === runId)).toMatchObject({ status: 'review', next_due_at: null, uses: [{ source_id: sourceId }] })
})

test('demo reload attaches ordinary doses delayed past the 04:00 care-day boundary', () => {
  const { steps, runId } = beginSyntheticSequence()
  const state = loadState()
  const first = dayjs('2026-10-20T19:50:00Z')
  const second = first.add(15, 'minute')
  const run = state.medicationSequenceRuns!.find(r => r.id === runId)!
  run.care_date = careDateKey(first); run.created_at = first.subtract(1, 'minute').toISOString()
  const ids = [crypto.randomUUID(), crypto.randomUUID()]
  for (const [index, time] of [first, second].entries()) state.medicationLogs.push({ id: ids[index], patient_id: DEMO_MEILING_PATIENT_ID,
    account_email: 'demo.visitor@example.test', medication_id: steps[index].plan_id, medication_name: steps[index].medication_name,
    plan_id: steps[index].plan_id, dose_number: 1, care_date: careDateKey(time), taken_on: time.format('YYYY-MM-DD'), taken_at: time.toISOString(), created_at: time.toISOString() })
  saveState(state)
  expect(readDemoSequences(DEMO_MEILING_PATIENT_ID).runs.find(r => r.id === runId))
    .toMatchObject({ status: 'completed', next_due_at: null, uses: [{ source_id: ids[0] }, { source_id: ids[1] }] })
  const saved = loadState()
  const old = saved.medicationSequenceRuns!.find(r => r.id === runId)!
  const newId = crypto.randomUUID()
  const nextFirst = first.add(10, 'minute')
  saved.medicationSequenceRuns!.push({ ...structuredClone(old), id: newId, care_date: careDateKey(second), created_at: nextFirst.toISOString(), uses: [], status: 'active', next_due_at: null })
  saved.medicationLogs.push({ id: crypto.randomUUID(), patient_id: DEMO_MEILING_PATIENT_ID, account_email: 'demo.visitor@example.test',
    medication_id: steps[0].plan_id, medication_name: steps[0].medication_name, plan_id: steps[0].plan_id, dose_number: 1,
    care_date: careDateKey(second), taken_on: nextFirst.format('YYYY-MM-DD'), taken_at: nextFirst.toISOString(), created_at: nextFirst.toISOString() })
  saveState(saved)
  const reconciled = readDemoSequences(DEMO_MEILING_PATIENT_ID)
  expect(reconciled.runs.find(r => r.id === newId)).toMatchObject({ status: 'review', next_due_at: null })
  expect(reconciled.runs.find(r => r.id === newId)?.uses).toHaveLength(1)
  expect(reconciled.runs.flatMap(r => r.uses).filter(u => u.source_id === ids[1])).toHaveLength(1)
})

describe('medication admin demo routing', () => {
  test('reads the demo adapter instead of Supabase for a demo patient', async () => {
    const admin = await readMedicationAdminData(DEMO_MEILING_PATIENT_ID)
    expect(admin.plans.length).toBeGreaterThan(0)
  })

  test('creates a plan through the demo adapter without touching Supabase', async () => {
    const input = {
      brandName: 'Panadol', brandNameZh: '普拿疼', genericName: 'Paracetamol', strengthMg: 500, dosageForm: 'tablet',
      scheduleSlot: 'morning', doseAmount: 1, doseCount: 1, asNeeded: false, appearanceColor: '', appearanceShape: '', appearancePhotoUrl: '',
    }
    await createMedicationPlan(input, DEMO_MEILING_PATIENT_ID, '新增')
    const admin = await readMedicationAdminData(DEMO_MEILING_PATIENT_ID)
    const created = admin.plans.find(plan => plan.schedule_slot === 'morning' && admin.medications.find(medication => medication.id === plan.medication_id)?.brand_name === 'Panadol')
    expect(created).toBeDefined()
  })

  test('adds an existing medication to the demo plan without touching Supabase', async () => {
    const before = await readMedicationAdminData(DEMO_MEILING_PATIENT_ID)
    const existingMedicationId = before.medications[0]?.id
    expect(existingMedicationId).toBeDefined()
    await addExistingMedicationPlan(existingMedicationId as string, DEMO_MEILING_PATIENT_ID, 'noon', 1, false, '調整')
    const after = await readMedicationAdminData(DEMO_MEILING_PATIENT_ID)
    expect(after.plans.some(plan => plan.medication_id === existingMedicationId && plan.schedule_slot === 'noon')).toBe(true)
  })

  test('deactivates a demo plan without touching Supabase', async () => {
    const before = await readMedicationAdminData(DEMO_MEILING_PATIENT_ID)
    const activePlan = before.plans.find(plan => plan.active)
    expect(activePlan).toBeDefined()
    await setMedicationPlanActive(activePlan!.id, false, DEMO_MEILING_PATIENT_ID, '停用')
    const after = await readMedicationAdminData(DEMO_MEILING_PATIENT_ID)
    expect(after.plans.find(plan => plan.id === activePlan!.id)?.active).toBe(false)
  })

  test('refuses to reactivate a plan without going through the prescription flow', async () => {
    await expect(setMedicationPlanActive('plan-1', true, DEMO_MEILING_PATIENT_ID)).rejects.toThrow('Reactivating a medication plan requires its prescription details')
  })

  test('corrects a medication\'s dosage form and appearance without touching Supabase', async () => {
    // 對應「粉紅色藥錠實際上是粉劑」這類登錄錯誤：調整既有醫囑時一併修正藥品本身的劑型與外觀。
    const before = await readMedicationAdminData(DEMO_MEILING_PATIENT_ID)
    const plan = before.plans.find(item => item.active)
    expect(plan).toBeDefined()
    const medication = before.medications.find(item => item.id === plan!.medication_id)
    expect(medication).toBeDefined()
    await addExistingMedicationPlan(plan!.medication_id, DEMO_MEILING_PATIENT_ID, plan!.schedule_slot, plan!.dose_amount, plan!.as_needed, '修正藥品登錄', plan!.id, {
      brandName: medication!.brand_name, brandNameZh: medication!.brand_name_zh ?? '', genericName: medication!.generic_name, strengthMg: medication!.strength_mg,
      dosageForm: 'powder', appearanceColor: '', appearanceShape: 'sachet', appearancePhotoUrl: '',
    })
    const after = await readMedicationAdminData(DEMO_MEILING_PATIENT_ID)
    const corrected = after.medications.find(item => item.id === plan!.medication_id)
    expect(corrected?.dosage_form).toBe('powder')
    expect(corrected?.appearance_shape).toBe('sachet')
    expect(corrected?.appearance_color).toBeNull()
  })
})

describe('patient medication instructions demo routing', () => {
  test('saves, reads and clears a demo patient medication instruction without touching Supabase', async () => {
    const admin = await readMedicationAdminData(DEMO_MEILING_PATIENT_ID)
    const medicationId = admin.plans[0]?.medication_id
    expect(medicationId).toBeDefined()

    const saved = await savePatientMedicationInstruction({
      patientId: DEMO_MEILING_PATIENT_ID, medicationId: medicationId as string, instructionCodes: ['crush_ok', 'mix_with_water'],
      instructionNote: '藥師交代磨粉配水', source: 'pharmacist', confirmedOn: '2026-09-01',
    })
    expect(saved.instruction_codes).toEqual(['crush_ok', 'mix_with_water'])
    expect(saved.source).toBe('pharmacist')

    const afterSave = await readPatientMedicationInstructions(DEMO_MEILING_PATIENT_ID)
    expect(afterSave.filter(item => item.medication_id === medicationId).length).toBe(1)

    // 同一顆藥再存一次要覆寫，不是疊加成第二筆——正式表主鍵就是 (patient_id, medication_id)。
    await savePatientMedicationInstruction({
      patientId: DEMO_MEILING_PATIENT_ID, medicationId: medicationId as string, instructionCodes: ['swallow_whole'],
      instructionNote: '', source: 'doctor', confirmedOn: '2026-09-02',
    })
    const afterOverwrite = await readPatientMedicationInstructions(DEMO_MEILING_PATIENT_ID)
    const overwritten = afterOverwrite.filter(item => item.medication_id === medicationId)
    expect(overwritten.length).toBe(1)
    expect(overwritten[0].instruction_codes).toEqual(['swallow_whole'])
    expect(overwritten[0].instruction_note).toBeNull()

    await clearPatientMedicationInstruction(DEMO_MEILING_PATIENT_ID, medicationId as string)
    const afterClear = await readPatientMedicationInstructions(DEMO_MEILING_PATIENT_ID)
    expect(afterClear.some(item => item.medication_id === medicationId)).toBe(false)
  })
})
