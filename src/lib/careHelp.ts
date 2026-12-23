/*
檔案用途：求助接力的資料契約、輸入驗證與固定命令重送。
所在層：src/lib 資料轉接層；只呼叫病人範圍 RPC，不在瀏覽器推定授權或保存自由文字。
主要關聯：useCareHelp、care_help_board／act_on_care_help、care-help-and-family-work.md。
*/
import { supabase } from './supabase'
import { readErrorFields } from './dataErrors'

export const CARE_HELP_KINDS = ['supplies', 'appointment', 'care', 'respite'] as const
export type CareHelpKind = typeof CARE_HELP_KINDS[number]
export type CareHelpStatus = 'open' | 'claimed' | 'completed' | 'cancelled'
export type CareHelpAction = 'create' | 'claim' | 'release' | 'reply' | 'edit' | 'complete' | 'cancel' | 'reopen'
export interface CareHelpEvent {
  command_id: string; action: CareHelpAction; actor_user_id: string | null; actor_name: string | null
  happened_at: string; revision: number; kind: CareHelpKind; details: string
  needed_at: string | null; status: CareHelpStatus; note: string | null
}
export interface CareHelpRequest {
  id: string; patient_id: string; kind: CareHelpKind; details: string; needed_at: string | null
  status: CareHelpStatus; created_by: string | null; claimed_by: string | null
  creator_name: string | null; assignee_name: string | null; assignee_available: boolean
  revision: number; created_at: string; updated_at: string; history: CareHelpEvent[]
}
export interface CareHelpBoardData {
  patient_id: string; user_id: string; can_record: boolean; requests: CareHelpRequest[]
}
export interface CareHelpCommand {
  p_patient_id: string; p_request_id: string; p_command_id: string; p_action: CareHelpAction
  p_expected_revision: number | null; p_kind: CareHelpKind | null; p_details: string | null
  p_needed_at: string | null; p_note: string | null
}
export interface CareHelpDraft { kind: CareHelpKind; details: string; neededAt: string }
export const emptyCareHelpDraft = (): CareHelpDraft => ({ kind: 'care', details: '', neededAt: '' })

export function makeCareHelpCommand(patientId: string, action: CareHelpAction, request?: CareHelpRequest, draft?: CareHelpDraft, note?: string): CareHelpCommand {
  if (!patientId || (request && request.patient_id !== patientId)) throw new Error('care_help_invalid')
  if (action !== 'create' && !request) throw new Error('care_help_invalid')
  const details = draft?.details.trim() ?? null
  const trimmedNote = note?.trim() || null
  if (draft && (!CARE_HELP_KINDS.includes(draft.kind) || !details || [...details].length > 500)) throw new Error('care_help_invalid')
  if (trimmedNote && [...trimmedNote].length > 500) throw new Error('care_help_invalid')
  if (['reply', 'complete', 'cancel', 'reopen'].includes(action) && !trimmedNote) throw new Error('care_help_note_required')
  const date = draft?.neededAt ? new Date(draft.neededAt) : null
  if (date && !Number.isFinite(date.getTime())) throw new Error('care_help_invalid')
  return {
    p_patient_id: patientId, p_request_id: request?.id ?? crypto.randomUUID(), p_command_id: crypto.randomUUID(),
    p_action: action, p_expected_revision: request?.revision ?? null, p_kind: draft?.kind ?? null,
    p_details: details, p_needed_at: date?.toISOString() ?? null, p_note: trimmedNote,
  }
}

export async function fetchCareHelpBoard(patientId: string, userId: string): Promise<CareHelpBoardData> {
  const { data, error } = await supabase.rpc('care_help_board', { p_patient_id: patientId }).abortSignal(AbortSignal.timeout(15_000))
  if (error) throw error
  const board = data as CareHelpBoardData | null
  // 讀回的範圍也要相符，避免切換中的舊回應或錯誤 fixture 混入另一人的看板。
  if (!board || board.patient_id !== patientId || board.user_id !== userId || typeof board.can_record !== 'boolean'
    || !Array.isArray(board.requests) || board.requests.some(r => r.patient_id !== patientId || !Array.isArray(r.history))) {
    throw new Error('care_help_invalid_response')
  }
  return board
}

export async function sendCareHelpCommand(command: CareHelpCommand): Promise<void> {
  const { data, error } = await supabase.rpc('act_on_care_help', command).abortSignal(AbortSignal.timeout(15_000))
  if (error) throw error
  if (!data || data.request_id !== command.p_request_id || !Number.isInteger(data.revision)) throw new Error('care_help_unknown_result')
}

export function careHelpResultIsUnknown(error: unknown): boolean {
  const { code } = readErrorFields(error)
  // 只有明確的資料庫拒絕或 RPC 不存在，才能確定沒有落地；斷線／逾時保留原命令供安全重試。
  return !['42501', '40001', '22023', '23503', '23505', '23514', '55P03', 'PGRST202'].includes(code)
}
