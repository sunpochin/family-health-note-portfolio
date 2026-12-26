/*
檔案用途：用藥順序 RPC 邊界與展示 adapter 分流。
所在層：用藥資料存取；每個操作明確帶 patient_id。
主要關聯：medication_sequences migration、useMedicationSequences、medicationSequenceDemo。
*/
import { supabase } from '../supabase'
import { isDemoMode } from '../demoStorage'
import { isDemoPatientId } from '../demoData'
import { beginDemoSequence, cancelDemoSequence, readDemoSequences, recordDemoSequence, saveDemoSequence } from './medicationSequenceDemo'
import type { MedicationSequence, SequenceState } from './medicationSequence'
import { isRetryableWriteError, readErrorFields } from '../dataErrors'
import { clearPendingSequenceUse, markSequenceUseForHoldConfirmation, markSequenceUseForRetry, markSequenceUseForReview, pendingSequenceUses, persistSequenceUse, type PendingSequenceUse } from './medicationSequencePending'

/** 僅精確辨識血壓暫停守門拋出的 P0001，避免把其他 P0001（如過期或間隔未滿）誤判為可恢復暫停確認。 */
export function isMedicationHoldConfirmationRequired(error: unknown): boolean {
  const { code, message } = readErrorFields(error)
  return code === 'P0001' && message === 'medication_hold_confirmation_required'
}

const demo = (patientId: string) => isDemoMode() && isDemoPatientId(patientId)
export const SEQUENCE_CHANGED_EVENT = 'medication-sequence-changed'
export const SEQUENCE_OPEN_EVENT = 'medication-sequence-open'

export function announceSequenceChange(patientId: string) {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(SEQUENCE_CHANGED_EVENT, { detail: patientId }))
}

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  try {
    const { data, error, status } = await supabase.rpc(name, args).abortSignal(controller.signal)
    // PostgrestError 本身沒有 HTTP status；408/429/5xx 只出現在頂層回應，必須掛回錯誤物件，
    // isRetryableWriteError() 才能辨識暫時性失敗，避免把可自動補送的紀錄誤標成需要人工核對（review）。
    if (error) throw typeof error === 'object' && error !== null && status !== undefined ? Object.assign(error, { status }) : error
    return data as T
  } finally { clearTimeout(timer) }
}

export async function readMedicationSequences(patientId: string): Promise<SequenceState> {
  return demo(patientId) ? readDemoSequences(patientId) : rpc('read_medication_sequences', { p_patient_id: patientId })
}

export async function saveMedicationSequence(input: Omit<MedicationSequence, 'id' | 'active'>) {
  const id = demo(input.patient_id) ? saveDemoSequence(input) : await rpc<string>('save_medication_sequence', {
    p_patient_id: input.patient_id, p_title: input.title, p_source: input.instruction_source, p_note: input.instruction_note,
    p_confirmed_on: input.confirmed_on, p_steps: input.steps,
  })
  announceSequenceChange(input.patient_id)
  return id
}

export async function beginMedicationSequence(patientId: string, sequenceId: string, requestId: string, notify: boolean, locale: string) {
  const id = demo(patientId) ? beginDemoSequence(patientId, sequenceId, requestId) : await rpc<string>('begin_medication_sequence', {
    p_patient_id: patientId, p_sequence_id: sequenceId, p_run_id: requestId, p_notify: notify, p_locale: locale,
  })
  announceSequenceChange(patientId)
  return id
}

async function sendPendingSequenceUse(item: PendingSequenceUse) {
  return rpc<string>('record_medication_sequence_step', { p_patient_id: item.patient_id, p_run_id: item.run_id,
    p_expected_step: item.step, p_request_id: item.request_id, p_taken_at: item.taken_at, p_reason: item.reason.trim() || null })
}

export async function flushPendingSequenceUses(owner: string, patientId: string) {
  if (demo(patientId)) return
  for (const item of pendingSequenceUses(owner, patientId)) {
    // review 與 hold_required 皆停止自動重試，避免對需要人工核對或血壓確認的項目無限打 RPC。
    if (item.status === 'review' || item.status === 'hold_required') continue
    try { await sendPendingSequenceUse(item); clearPendingSequenceUse(item) }
    catch (error) {
      if (isRetryableWriteError(error)) throw error
      if (isMedicationHoldConfirmationRequired(error)) markSequenceUseForHoldConfirmation(item)
      else markSequenceUseForReview(item, readErrorFields(error).code || 'server_rejected')
    }
  }
}

export async function recordMedicationSequenceStep(patientId: string, runId: string, step: number, requestId: string, takenAt: string, reason: string, owner: string, context?: Pick<PendingSequenceUse, 'medication_name' | 'site'>) {
  if (demo(patientId)) {
    const id = recordDemoSequence(patientId, runId, step, requestId, takenAt, reason)
    announceSequenceChange(patientId)
    return id
  }
  // 顯式擷取已知的 context 欄位，避免 TypeScript 結構子型別將超集物件的未知屬性展開寫入 localStorage（PR #1471 P1）。
  const cleanContext = {
    ...(context?.medication_name !== undefined ? { medication_name: context.medication_name } : {}),
    ...(context?.site !== undefined ? { site: context.site } : {}),
  }
  const item = persistSequenceUse({ ...cleanContext, owner, patient_id: patientId, run_id: runId, step, request_id: requestId, taken_at: takenAt, reason })
  let id = item.request_id
  try {
    id = await sendPendingSequenceUse(item)
    clearPendingSequenceUse(item)
  } catch (error) {
    // 權限或藥單變更也不能抹去「已實際使用」的本機事實，留待連線後核對；
    // 若是血壓暫停守門拒絕，則標為可恢復的 hold_required，讓照護者改到藥卡確認而不鎖死流程。
    if (!isRetryableWriteError(error)) {
      if (isMedicationHoldConfirmationRequired(error)) markSequenceUseForHoldConfirmation(item)
      else markSequenceUseForReview(item, readErrorFields(error).code || 'server_rejected')
      announceSequenceChange(patientId)
      throw error
    }
    // 已成功寫本機才可關閉表單；背景提醒須等伺服器確認後才存在。
    // persistSequenceUse 可能回傳既有 hold_required 項目；flush 會略過該狀態，須退回可自動重試狀態才不會永遠未保存。
    if (item.status === 'hold_required') markSequenceUseForRetry(item)
  }
  announceSequenceChange(patientId)
  return id
}

export async function cancelMedicationSequence(patientId: string, runId: string | null, sequenceId: string | null, reason: string) {
  if (demo(patientId)) cancelDemoSequence(patientId, runId, sequenceId)
  else await rpc('cancel_medication_sequence', { p_patient_id: patientId, p_run_id: runId, p_sequence_id: sequenceId, p_reason: reason })
  announceSequenceChange(patientId)
}
