/*
檔案用途：定義用藥順序、實際使用來源與倒數的共用契約。
所在層：用藥領域純函式；不持有登入者、資料庫或計時器。
主要關聯：MedicationSequenceSection、medicationSequenceStore 與對應 SQL RPC。
*/
export type SequenceStep = {
  plan_id: string
  dose_number: number
  site: string
  wait_minutes: number
  medication_name: string
  dose_amount: number
  dosage_form: string
  as_needed: boolean
  strength_mg?: number | null
  strength_label?: string | null
}

export type MedicationSequence = {
  id: string
  patient_id: string
  title: string
  instruction_source: 'doctor' | 'pharmacist' | 'package_insert'
  instruction_note: string
  confirmed_on: string
  steps: SequenceStep[]
  active: boolean
}

export type SequenceUse = {
  source_id: string
  source_kind: 'routine' | 'prn'
  taken_at: string
  recorded_by: string
  interval_not_met: boolean
  reason?: string
}

export type SequenceRun = {
  pending?: boolean
  holdConfirmationRequired?: boolean
  id: string
  patient_id: string
  sequence_id: string
  care_date: string
  title: string
  steps: SequenceStep[]
  uses: SequenceUse[]
  status: 'active' | 'completed' | 'cancelled' | 'review'
  next_due_at: string | null
  notify: boolean
  notification_ready: boolean
  notification_source_changed_at: string
  created_at: string
}

export type SequenceState = {
  sequences: MedicationSequence[]
  runs: SequenceRun[]
  server_now: string
  can_record: boolean
  can_manage: boolean
}

export function validateSequenceSteps(steps: readonly Pick<SequenceStep, 'plan_id' | 'site' | 'dose_number' | 'wait_minutes'>[]): boolean {
  return steps.length >= 2 && steps.length <= 3
    && new Set(steps.map(step => `${step.plan_id}:${step.dose_number}`)).size === steps.length
    && steps.every((step, i) => step.plan_id.length > 0 && step.site.trim().length > 0 && step.site.length <= 200
      && Number.isInteger(step.dose_number) && step.dose_number >= 1 && step.dose_number <= 9
      && Number.isInteger(step.wait_minutes) && (i === 0 ? step.wait_minutes === 0 : step.wait_minutes >= 1 && step.wait_minutes <= 1440))
}

export function sequenceCountdown(run: SequenceRun, nowMs: number) {
  if (run.status !== 'active') return { state: run.status, remainingSeconds: 0 } as const
  if (!Number.isFinite(nowMs)) return { state: 'unverified', remainingSeconds: 0 } as const
  if (run.uses.length === 0) return { state: 'ready', remainingSeconds: 0 } as const
  const due = Date.parse(run.next_due_at ?? '')
  if (!Number.isFinite(due) || !Number.isFinite(nowMs)) return { state: 'unverified', remainingSeconds: 0 } as const
  const remainingSeconds = Math.max(0, Math.ceil((due - nowMs) / 1000))
  return { state: remainingSeconds > 0 ? 'waiting' : 'ready', remainingSeconds } as const
}

export function formatSequenceCountdown(seconds: number): string {
  const value = Math.max(0, Math.ceil(seconds))
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`
}

// 保存真實時間，不能把重新載入／連線時間當成新的用藥時間。
export function nextSequenceDue(steps: SequenceStep[], uses: SequenceUse[]): string | null {
  const lastUse = uses[uses.length - 1]
  const nextStep = steps[uses.length]
  if (!lastUse || !nextStep) return null
  if (uses.some((use, i) => {
    const previousUse = uses[i - 1]
    return previousUse !== undefined && Date.parse(use.taken_at) < Date.parse(previousUse.taken_at)
  })) return null
  const last = Date.parse(lastUse.taken_at)
  if (!Number.isFinite(last)) throw new Error('sequence_invalid_time')
  return new Date(last + nextStep.wait_minutes * 60_000).toISOString()
}
