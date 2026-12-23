/*
檔案用途：在送出前持久保存實際使用意圖，回應遺失或離線時保留同一請求。
所在層：本機佇列純邊界；帳號與病人分區，資料庫仍是跨裝置去重邊界。
主要關聯：medicationSequenceStore、useMedicationSequences、SequenceRunCard。
*/
import { nextSequenceDue, type SequenceRun } from './medicationSequence'
import { isJsonRecord, parseStorageJson } from '../storageJson'

export type PendingSequenceUse = { owner: string; patient_id: string; run_id: string; step: number; request_id: string; taken_at: string; reason: string
  status?: 'review' | 'resolved'; failure_code?: string; resolved_at?: string; resolution_note?: string; medication_name?: string; site?: string }
const PREFIX = 'jia-jian-log.sequence-pending.v1:'
const PENDING_SEQUENCE_USE_KEYS = new Set([
  'owner', 'patient_id', 'run_id', 'step', 'request_id', 'taken_at', 'reason',
  'status', 'failure_code', 'resolved_at', 'resolution_note', 'medication_name', 'site',
])
const prefix = (owner: string, patientId: string) => `${PREFIX}${encodeURIComponent(owner.trim().toLowerCase())}:${patientId}:`
const key = (item: PendingSequenceUse) => prefix(item.owner, item.patient_id) + item.request_id

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

/**
 * 嚴格驗證本機用藥順序待補送證據的每個欄位。
 * 為什麼壞資料一律拋出 sequence_pending_storage_invalid 而不靜默清除：
 * 這裡保存的是「已實際給藥但尚未獲伺服器確認」的臨床事實，靜默略過可能導致重複給藥；
 * 拋錯會讓 useMedicationSequences 進入 fail-closed 的 storageError 警示狀態。
 */
function parsePendingSequenceUse(value: unknown, expectedStart: string, expectedKey: string): PendingSequenceUse | null {
  if (!isJsonRecord(value)) return null
  // 為什麼拒絕未知自有鍵（含 JSON.parse 產生的自有 "__proto__"）：
  // 讀取端（sequenceUseEvidence）與 CAS 端（matchesStoredSequenceUse）必須對未知欄位保持對稱的 fail-closed；
  // 若讀取端剝除額外鍵而 CAS 端拒絕它，會導致無 storageError 警示卻無限重試且無法核對解鎖（PR #1471 P1）。
  if (!Object.keys(value).every(k => PENDING_SEQUENCE_USE_KEYS.has(k))) return null
  const { owner, patient_id, run_id, step, request_id, taken_at, reason, status, failure_code, resolved_at, resolution_note, medication_name, site } = value
  if (
    typeof owner !== 'string' || owner.length === 0 ||
    typeof patient_id !== 'string' || patient_id.length === 0 ||
    typeof run_id !== 'string' || run_id.length === 0 ||
    typeof request_id !== 'string' || request_id.length === 0 ||
    typeof step !== 'number' || !Number.isInteger(step) || step < 0 || step > 2 ||
    typeof taken_at !== 'string' || !Number.isFinite(Date.parse(taken_at)) ||
    typeof reason !== 'string'
  ) return null
  if (status !== undefined && status !== 'review' && status !== 'resolved') return null
  if (
    !isOptionalString(failure_code) ||
    !isOptionalString(resolved_at) ||
    !isOptionalString(resolution_note) ||
    !isOptionalString(medication_name) ||
    !isOptionalString(site)
  ) return null

  const candidate: PendingSequenceUse = {
    owner,
    patient_id,
    run_id,
    step,
    request_id,
    taken_at,
    reason,
    ...(status !== undefined ? { status } : {}),
    ...(failure_code !== undefined ? { failure_code } : {}),
    ...(resolved_at !== undefined ? { resolved_at } : {}),
    ...(resolution_note !== undefined ? { resolution_note } : {}),
    ...(medication_name !== undefined ? { medication_name } : {}),
    ...(site !== undefined ? { site } : {}),
  }
  if (prefix(candidate.owner, candidate.patient_id) !== expectedStart || key(candidate) !== expectedKey) return null
  return candidate
}

/**
 * 將反序列化後的 JSON 值正規化為按鍵排序的結構，並排除物件中的 undefined 欄位。
 * 為什麼使用 Object.create(null)：若外部竄改儲存內容並塞入 "__proto__" 鍵，
 * 一般物件賦值會觸發原型 setter 而非保留自有鍵，導致比對失真。
 */
function canonicalizeForCompare(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForCompare)
  if (isJsonRecord(value)) {
    const sorted: Record<string, unknown> = Object.create(null)
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) sorted[k] = canonicalizeForCompare(value[k])
    }
    return sorted
  }
  return value
}

/**
 * 以不依賴 JSON 鍵順序的方式驗證目前儲存內容是否仍等於預期紀錄（CAS 比對）。
 * 為什麼不能用 storage.getItem(k) === JSON.stringify(item)：
 * parsePendingSequenceUse 會重組鍵順序，導致含 medication_name／site 或舊版任意鍵順序的紀錄
 * 無法通過 review 標記、核對解除與同步後清除；仍須先通過結構與 key 一致性驗證，
 * 再比對所有自有欄位（含未知額外鍵），確保資料損毀或遭其他分頁改動時維持 fail-closed。
 */
function matchesStoredSequenceUse(raw: string | null, expected: PendingSequenceUse): boolean {
  if (raw === null) return false
  const parsed = parseStorageJson(raw)
  if (!parsed.ok) return false
  const start = prefix(expected.owner, expected.patient_id)
  const expectedKey = key(expected)
  if (!parsePendingSequenceUse(parsed.value, start, expectedKey)) return false
  return JSON.stringify(canonicalizeForCompare(parsed.value)) === JSON.stringify(canonicalizeForCompare(expected))
}

export function sequenceUseEvidence(owner: string, patientId: string, storage: Storage | undefined = globalThis.localStorage): PendingSequenceUse[] {
  if (!storage) return []
  const items: PendingSequenceUse[] = []
  const start = prefix(owner, patientId)
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i)
    if (!k?.startsWith(start)) continue
    const raw = storage.getItem(k)
    const parsed = raw !== null ? parseStorageJson(raw) : null
    const item = parsed?.ok ? parsePendingSequenceUse(parsed.value, start, k) : null
    if (!item) throw new Error('sequence_pending_storage_invalid')
    items.push(item)
  }
  return items.sort((a, b) => a.step - b.step)
}

export const pendingSequenceUses = (owner: string, patientId: string, storage: Storage | undefined = globalThis.localStorage) =>
  sequenceUseEvidence(owner, patientId, storage).filter(item => item.status !== 'resolved')

export function markSequenceUseForReview(item: PendingSequenceUse, code: string, storage: Storage | undefined = globalThis.localStorage) {
  if (!storage) throw new Error('sequence_pending_storage_unavailable')
  if (matchesStoredSequenceUse(storage.getItem(key(item)), item)) storage.setItem(key(item), JSON.stringify({ ...item, status: 'review', failure_code: code }))
}

export function resolveSequenceUse(item: PendingSequenceUse, note: string, storage: Storage | undefined = globalThis.localStorage) {
  if (!storage || item.status !== 'review' || !note.trim() || !matchesStoredSequenceUse(storage.getItem(key(item)), item)) throw new Error('sequence_review_changed')
  // 只解除本機阻擋，原實際時間／請求／說明與本次核對說明一併留存；不偽造伺服器用藥紀錄。
  storage.setItem(key(item), JSON.stringify({ ...item, status: 'resolved', resolved_at: new Date().toISOString(), resolution_note: note.trim() }))
}

export function persistSequenceUse(item: PendingSequenceUse, storage: Storage | undefined = globalThis.localStorage): PendingSequenceUse {
  if (!storage) throw new Error('sequence_pending_storage_unavailable')
  // 呼叫端可能帶入額外欄位；寫入與回傳共用同一份白名單資料，避免同步後比對失敗。
  const projected = Object.fromEntries(Object.entries(item).filter(([k]) => PENDING_SEQUENCE_USE_KEYS.has(k)))
  const clean = parsePendingSequenceUse(projected, prefix(item.owner, item.patient_id), key(item))
  if (!clean) throw new Error('sequence_pending_storage_invalid')
  const existing = pendingSequenceUses(clean.owner, clean.patient_id, storage).find(p => p.run_id === clean.run_id && p.step === clean.step)
  if (existing) return existing
  // 每筆意圖各用一個 key，兩個分頁新增不同流程不會互相覆蓋整個陣列。
  storage.setItem(key(clean), JSON.stringify(clean))
  return clean
}

export function clearPendingSequenceUse(item: PendingSequenceUse, storage: Storage | undefined = globalThis.localStorage) {
  if (!storage) throw new Error('sequence_pending_storage_unavailable')
  if (matchesStoredSequenceUse(storage.getItem(key(item)), item)) storage.removeItem(key(item))
}

export function projectPendingSequenceUses(runs: SequenceRun[], pending: PendingSequenceUse[]): SequenceRun[] {
  return runs.map((run): SequenceRun => {
    if (pending.some(p => p.patient_id === run.patient_id && p.run_id === run.id && p.status === 'review')) return { ...run, status: 'review', pending: true, next_due_at: null, notification_ready: false }
    const item = pending.find(p => p.patient_id === run.patient_id && p.run_id === run.id && p.step === run.uses.length)
    if (!item || run.status !== 'active') return run
    const step = run.steps[item.step]
    if (!step) return run
    const uses = [...run.uses, { source_id: `pending:${item.request_id}`, source_kind: step.as_needed ? 'prn' as const : 'routine' as const,
      taken_at: item.taken_at, recorded_by: item.owner, interval_not_met: !!run.next_due_at && Date.parse(item.taken_at) < Date.parse(run.next_due_at), reason: item.reason }]
    return { ...run, uses, next_due_at: nextSequenceDue(run.steps, uses), pending: true, notification_ready: false }
  })
}
