/*
檔案用途：以合成資料示範用藥順序，與現有展示藥單共用同一份 localStorage。
所在層：demo adapter；只由已確認展示病人的 medicationSequenceStore 呼叫。
主要關聯：demoStorage/store、medicationSequence 與一般展示 routine／PRN 紀錄。
*/
import dayjs from 'dayjs'
import { careDateKey, calendarDateKey } from '../careDay'
import { loadState, saveState } from '../demoStorage/store'
import { nextSequenceDue, validateSequenceSteps, type MedicationSequence, type SequenceRun, type SequenceState, type SequenceUse } from './medicationSequence'

export function readDemoSequences(patientId: string): SequenceState {
  const state = loadState()
  // 使用全新合成識別；展示眼藥不能由真實照護資料匯出。
  for (const suffix of ['a', 'b']) {
    const id = `sequence-demo-${patientId}-${suffix}`
    if (!state.medications.some(m => m.id === id)) {
      state.medications.push({ id, drug_product_id: null, brand_name: `Demo ${suffix.toUpperCase()}`, brand_name_zh: null, generic_name: '', strength_mg: null,
        dosage_form: 'eye_drop', specialties: [], verification_status: 'unverified', tfda_license_number: null, nhi_drug_code: null,
        appearance_note: null, appearance_color: null, appearance_shape: null, appearance_photo_url: null, created_at: new Date().toISOString() })
      state.medicationPlans.push({ id, account_email: 'demo.visitor@example.test', patient_id: patientId, medication_id: id,
        schedule_slot: 'anytime', as_needed: false, dose_amount: 1, dose_count: 1, display_order: 100, active: true, created_at: new Date().toISOString() })
    }
  }
  const sequences = state.medicationSequences ?? []
  const runs = state.medicationSequenceRuns ?? []
  for (const run of runs.filter(r => r.patient_id === patientId)) {
    const validPlans = run.steps.every(st => {
      const p = state.medicationPlans.find(p => p.id === st.plan_id && p.patient_id === patientId)
      return p?.active && p.dose_amount === st.dose_amount && p.as_needed === st.as_needed
    })
    if (!validPlans) {
      const recipe = sequences.find(s => s.id === run.sequence_id)
      if (recipe) recipe.active = false
      if (run.status === 'active') { run.status = 'review'; run.next_due_at = null }
    }
    const validUses = run.uses.every(u => u.source_kind === 'routine'
      ? state.medicationLogs.some(log => log.id === u.source_id && log.patient_id === patientId && log.taken_at === u.taken_at)
      : state.prnMedicationEvents?.some(event => event.id === u.source_id && event.patient_id === patientId && event.status === 'active' && event.taken_at === u.taken_at))
    if (!validUses) { run.status = 'review'; run.next_due_at = null }
    // 其他展示入口記錄同一固定劑次，也會銜接同一流程，避免倒數繼續要求重複使用。
    while (run.status === 'active' && run.uses.length < run.steps.length) {
      const st = run.steps[run.uses.length]
      if (!st || st.as_needed) break
      const previous = run.uses[run.uses.length - 1]
      const log = state.medicationLogs.filter(log => log.patient_id === patientId && log.plan_id === st.plan_id && log.dose_number === st.dose_number
        && ((log.care_date ?? log.taken_on) === run.care_date || (previous && Date.parse(log.taken_at) >= Date.parse(previous.taken_at))))
        .sort((a, b) => Date.parse(a.taken_at) - Date.parse(b.taken_at) || a.id.localeCompare(b.id))[0]
      if (!log) break
      appendUse(run, { source_id: log.id, source_kind: 'routine', taken_at: log.taken_at, recorded_by: log.account_email,
        interval_not_met: !!run.next_due_at && Date.parse(log.taken_at) < Date.parse(run.next_due_at) }, runs)
    }
  }
  saveState({ ...state, medicationSequences: sequences, medicationSequenceRuns: runs })
  return { sequences: sequences.filter(s => s.patient_id === patientId && s.active), runs: runs.filter(r => r.patient_id === patientId),
    server_now: new Date().toISOString(), can_manage: true, can_record: true }
}

function appendUse(run: SequenceRun, use: SequenceUse, runs: SequenceRun[]) {
  if (runs.some(other => other.id !== run.id && other.uses.some(previous => previous.source_kind === use.source_kind && previous.source_id === use.source_id))) {
    run.status = 'review'; run.next_due_at = null; run.notification_source_changed_at = new Date().toISOString()
    return false
  }
  const lastUse = run.uses[run.uses.length - 1]
  const outOfOrder = lastUse !== undefined && Date.parse(use.taken_at) < Date.parse(lastUse.taken_at)
  run.uses.push(use)
  run.next_due_at = outOfOrder ? null : nextSequenceDue(run.steps, run.uses)
  run.status = outOfOrder ? 'review' : run.uses.length === run.steps.length ? 'completed' : 'active'
  run.notification_source_changed_at = new Date().toISOString()
  return true
}

export function saveDemoSequence(input: Omit<MedicationSequence, 'id' | 'active'>) {
  if (!validateSequenceSteps(input.steps) || !input.title.trim() || !input.instruction_note.trim()) throw new Error('sequence_invalid_config')
  const state = loadState()
  const sequences = state.medicationSequences ?? []
  if (sequences.some(s => s.active && s.patient_id === input.patient_id && s.steps.some(st => input.steps.some(next => next.plan_id === st.plan_id && next.dose_number === st.dose_number)))) throw new Error('sequence_overlapping_plan')
  const id = crypto.randomUUID()
  state.medicationSequences = [...sequences, { ...input, id, active: true }]
  saveState(state)
  return id
}

export function beginDemoSequence(patientId: string, sequenceId: string, requestId: string) {
  const state = loadState()
  const sequence = state.medicationSequences?.find(s => s.id === sequenceId && s.patient_id === patientId && s.active)
  if (!sequence) throw new Error('sequence_invalid_plan')
  const runs = state.medicationSequenceRuns ?? []
  const date = careDateKey()
  const existing = runs.find(r => r.sequence_id === sequenceId && r.care_date === date)
  if (existing) return existing.id
  state.medicationSequenceRuns = [...runs, { id: requestId, patient_id: patientId, sequence_id: sequenceId, care_date: date, title: sequence.title,
    steps: structuredClone(sequence.steps), uses: [], status: 'active', next_due_at: null, notify: false, notification_ready: false,
    created_at: new Date().toISOString(), notification_source_changed_at: new Date().toISOString() }]
  saveState(state)
  return requestId
}

export function recordDemoSequence(patientId: string, runId: string, expected: number, requestId: string, takenAt: string, reason: string) {
  const state = loadState()
  const run = state.medicationSequenceRuns?.find(r => r.id === runId && r.patient_id === patientId)
  if (!run) throw new Error('sequence_invalid_plan')
  if (run.uses.some(u => u.source_id === requestId)) return requestId
  if (run.status !== 'active' || run.uses.length !== expected) throw new Error('sequence_stale')
  const when = Date.parse(takenAt)
  if (!Number.isFinite(when) || when > Date.now() + 30_000 || when < Date.parse(run.created_at) - 86_400_000) throw new Error('sequence_invalid_time')
  const st = run.steps[expected]
  if (!st) throw new Error('sequence_stale')
  const early = !!run.next_due_at && when < Date.parse(run.next_due_at)
  if ((early || st.as_needed) && !reason.trim()) throw new Error('sequence_reason_required')
  const plan = state.medicationPlans.find(p => p.id === st.plan_id && p.patient_id === patientId && p.active)
  if (!plan) throw new Error('sequence_invalid_plan')
  const careDate = careDateKey(dayjs(takenAt))
  let use: SequenceUse
  if (st.as_needed) {
    const event = { id: requestId, patient_id: patientId, plan_id: plan.id, medication_id: plan.medication_id, taken_at: takenAt, care_date: careDate,
      dose_amount: st.dose_amount, dose_unit: st.dosage_form === 'eye_drop' ? 'drop' : 'application', reason, effect_status: 'pending' as const, notes: null,
      recorded_by_user_id: null, recorded_by_email: 'demo.visitor@example.test', status: 'active' as const, voided_at: null, voided_by_user_id: null,
      voided_by_email: null, void_reason: null, created_at: new Date().toISOString() }
    state.prnMedicationEvents = [...state.prnMedicationEvents ?? [], event]
    use = { source_id: event.id, source_kind: 'prn', taken_at: event.taken_at, recorded_by: event.recorded_by_email, interval_not_met: early, reason }
  } else {
    let log = state.medicationLogs.find(l => l.patient_id === patientId && l.plan_id === plan.id && (l.care_date ?? l.taken_on) === careDate && l.dose_number === st.dose_number)
    if (!log) {
      log = { id: requestId, patient_id: patientId, account_email: 'demo.visitor@example.test', medication_id: plan.medication_id,
        medication_name: st.medication_name, plan_id: plan.id, dose_number: st.dose_number, care_date: careDate, taken_on: calendarDateKey(dayjs(takenAt)), taken_at: takenAt, created_at: new Date().toISOString() }
      state.medicationLogs.push(log)
    }
    use = { source_id: log.id, source_kind: 'routine', taken_at: log.taken_at, recorded_by: log.account_email,
      interval_not_met: !!run.next_due_at && Date.parse(log.taken_at) < Date.parse(run.next_due_at), reason }
  }
  const attached = appendUse(run, use, state.medicationSequenceRuns ?? [])
  saveState(state)
  if (!attached) throw new Error('sequence_source_already_used')
  return use.source_id
}

export function cancelDemoSequence(patientId: string, runId: string | null, sequenceId: string | null) {
  const state = loadState()
  if (sequenceId) {
    const s = state.medicationSequences?.find(s => s.id === sequenceId && s.patient_id === patientId)
    if (s) s.active = false
  }
  for (const r of state.medicationSequenceRuns ?? []) if (r.patient_id === patientId && (r.id === runId || r.sequence_id === sequenceId) && ['active', 'review'].includes(r.status)) {
    r.status = 'cancelled'; r.next_due_at = null; r.notification_source_changed_at = new Date().toISOString()
  }
  saveState(state)
}
