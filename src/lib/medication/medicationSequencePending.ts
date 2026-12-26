/*
檔案用途：在送出前持久保存實際使用意圖，回應遺失或離線時保留同一請求。
所在層：本機佇列純邊界；帳號與病人分區，資料庫仍是跨裝置去重邊界。
主要關聯：medicationSequenceStore、useMedicationSequences、SequenceRunCard。
*/
import { nextSequenceDue, type SequenceRun } from './medicationSequence'
import { isJsonRecord, parseStorageJson, safeRemoveStorageKey } from '../storageJson'

export type PendingSequenceUse = { owner: string; patient_id: string; run_id: string; step: number; request_id: string; taken_at: string; reason: string
  status?: 'review' | 'hold_required' | 'resolved'; failure_code?: string; resolved_at?: string; resolution_note?: string; medication_name?: string; site?: string }
const PREFIX = 'family-health-note.sequence-pending.v1:'
const LEGACY_PREFIX = 'jia-jian-log.sequence-pending.v1:'
const PENDING_SEQUENCE_USE_KEYS = new Set([
  'owner', 'patient_id', 'run_id', 'step', 'request_id', 'taken_at', 'reason',
  'status', 'failure_code', 'resolved_at', 'resolution_note', 'medication_name', 'site',
])
const prefix = (owner: string, patientId: string) => `${PREFIX}${encodeURIComponent(owner.trim().toLowerCase())}:${patientId}:`
const legacyPrefix = (owner: string, patientId: string) => `${LEGACY_PREFIX}${encodeURIComponent(owner.trim().toLowerCase())}:${patientId}:`
const key = (item: PendingSequenceUse) => prefix(item.owner, item.patient_id) + item.request_id
const legacyKey = (item: PendingSequenceUse) => legacyPrefix(item.owner, item.patient_id) + item.request_id

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

/**
 * 嚴格驗證本機用藥順序待補送證據的每個欄位。
 * 為什麼壞資料一律拋出 sequence_pending_storage_invalid 而不靜默清除：
 * 這裡保存的是「已實際給藥但尚未獲伺服器確認」的臨床事實，靜默略過可能導致重複給藥；
 * 拋錯會讓 useMedicationSequences 進入 fail-closed 的 storageError 警示狀態。
 */
function parsePendingSequenceUse(
  value: unknown,
  expectedStart: string,
  expectedKey: string,
  prefixFn: (owner: string, patientId: string) => string = prefix,
  keyFn: (item: PendingSequenceUse) => string = key,
): PendingSequenceUse | null {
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
  if (status !== undefined && status !== 'review' && status !== 'hold_required' && status !== 'resolved') return null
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
  if (prefixFn(candidate.owner, candidate.patient_id) !== expectedStart || keyFn(candidate) !== expectedKey) return null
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
function matchesStoredSequenceUse(
  raw: string | null,
  expected: PendingSequenceUse,
  prefixFn: (owner: string, patientId: string) => string = prefix,
  keyFn: (item: PendingSequenceUse) => string = key,
): boolean {
  if (raw === null) return false
  const parsed = parseStorageJson(raw)
  if (!parsed.ok) return false
  const start = prefixFn(expected.owner, expected.patient_id)
  const expectedKey = keyFn(expected)
  if (!parsePendingSequenceUse(parsed.value, start, expectedKey, prefixFn, keyFn)) return false
  return JSON.stringify(canonicalizeForCompare(parsed.value)) === JSON.stringify(canonicalizeForCompare(expected))
}

function findMatchedTargetKey(item: PendingSequenceUse, storage: Storage): 'new' | 'legacy' | null {
  const currentRaw = storage.getItem(key(item))
  // 只要新鍵已存在，就只以新鍵為準；絕不因新鍵 CAS 不符而退回比對可能殘留的舊鍵，避免過期快照覆寫較新的核對狀態。
  if (currentRaw !== null) {
    return matchesStoredSequenceUse(currentRaw, item, prefix, key) ? 'new' : null
  }
  return matchesStoredSequenceUse(storage.getItem(legacyKey(item)), item, legacyPrefix, legacyKey) ? 'legacy' : null
}

function readVerifiedEntry(
  storage: Storage,
  k: string,
  expectedStart: string,
  prefixFn: (owner: string, patientId: string) => string = prefix,
  keyFn: (item: PendingSequenceUse) => string = key,
): PendingSequenceUse {
  const raw = storage.getItem(k)
  const parsed = raw !== null ? parseStorageJson(raw) : null
  const item = parsed?.ok ? parsePendingSequenceUse(parsed.value, expectedStart, k, prefixFn, keyFn) : null
  if (!item) throw new Error('sequence_pending_storage_invalid')
  return item
}

export function sequenceUseEvidence(owner: string, patientId: string, storage: Storage | undefined = globalThis.localStorage): PendingSequenceUse[] {
  if (!storage) return []
  const newStart = prefix(owner, patientId)
  const oldStart = legacyPrefix(owner, patientId)
  // 先收集所有鍵名再處理遷移，避免迴圈中途寫入／刪除 key 改變 storage 索引順序。
  const keys: string[] = []
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i)
    if (k) keys.push(k)
  }

  const byRequestId = new Map<string, PendingSequenceUse>()
  for (const k of keys) {
    if (!k.startsWith(newStart)) continue
    const item = readVerifiedEntry(storage, k, newStart)
    byRequestId.set(item.request_id, item)
  }
  for (const k of keys) {
    if (!k.startsWith(oldStart)) continue
    // 舊鍵內容若已損毀，同樣必須 fail-closed 拋出 sequence_pending_storage_invalid，絕不靜默略過。
    const item = readVerifiedEntry(storage, k, oldStart, legacyPrefix, legacyKey)
    if (!byRequestId.has(item.request_id)) {
      byRequestId.set(item.request_id, item)
      try {
        storage.setItem(key(item), JSON.stringify(item))
        safeRemoveStorageKey(storage, k)
      } catch {
        // 儲存失敗時保留舊鍵，並仍由記憶體回傳驗證通過的證據。
      }
    } else {
      // 新鍵已有同 request_id 的合法紀錄，安全清理重複舊鍵。
      safeRemoveStorageKey(storage, k)
    }
  }
  return [...byRequestId.values()].sort((a, b) => a.step - b.step)
}

export const pendingSequenceUses = (owner: string, patientId: string, storage: Storage | undefined = globalThis.localStorage) =>
  sequenceUseEvidence(owner, patientId, storage).filter(item => item.status !== 'resolved')

export function markSequenceUseForReview(item: PendingSequenceUse, code: string, storage: Storage | undefined = globalThis.localStorage) {
  if (!storage) throw new Error('sequence_pending_storage_unavailable')
  const matched = findMatchedTargetKey(item, storage)
  if (!matched) return
  storage.setItem(key(item), JSON.stringify({ ...item, status: 'review', failure_code: code }))
  // 無論本次命中新鍵或舊鍵，寫入新鍵成功後一律順手清理可能殘留的舊鍵副本。
  safeRemoveStorageKey(storage, legacyKey(item))
}

/**
 * 伺服器因啟用中血壓暫停規則或未解除當日暫停而拒絕直接寫入時，保留本機使用證據並標為可恢復的 hold_required，
 * 避免將仍可透過藥卡血壓確認完成的流程誤鎖成永久卡死的 review 狀態。
 */
export function markSequenceUseForHoldConfirmation(item: PendingSequenceUse, storage: Storage | undefined = globalThis.localStorage) {
  if (!storage) throw new Error('sequence_pending_storage_unavailable')
  const matched = findMatchedTargetKey(item, storage)
  if (!matched) return
  storage.setItem(key(item), JSON.stringify({ ...item, status: 'hold_required', failure_code: 'medication_hold_confirmation_required' }))
  // 與 markSequenceUseForReview 相同，升級寫入新鍵後清理可能殘留的舊鍵副本。
  safeRemoveStorageKey(storage, legacyKey(item))
}

export function resolveSequenceUse(item: PendingSequenceUse, note: string, storage: Storage | undefined = globalThis.localStorage) {
  const closable = item.status === 'review' || item.status === 'hold_required'
  const matched = storage && closable && note.trim() ? findMatchedTargetKey(item, storage) : null
  if (!storage || !matched) throw new Error('sequence_review_changed')
  // 只解除本機阻擋，原實際時間／請求／說明與本次核對說明一併留存；不偽造伺服器用藥紀錄。
  storage.setItem(key(item), JSON.stringify({ ...item, status: 'resolved', resolved_at: new Date().toISOString(), resolution_note: note.trim() }))
  // 無論本次命中新鍵或舊鍵，寫入新鍵成功後一律順手清理可能殘留的舊鍵副本。
  safeRemoveStorageKey(storage, legacyKey(item))
}

/** hold_required 的步驟已被其他紀錄填入時使用的核對代碼；前端據此顯示「確認是否同一次使用」而非伺服器拒絕。 */
export const HOLD_STEP_RECORDED_ELSEWHERE = 'hold_step_recorded_elsewhere'

/**
 * 只有伺服器事實帶著同一個 request_id（source_id）才代表本機這筆已被接手，可安全清除。
 * 不能只比對 run／step：藥卡受控確認會產生新的 intake UUID，與「另一位照護者另外給藥」在資料上無法區分，
 * 直接清除會抹掉本機原使用時間與說明，並漏掉重複給藥警示（PR #1587 review P1）。
 */
export function shouldClearPendingSequenceUse(pending: PendingSequenceUse, runs: SequenceRun[]): boolean {
  return runs.some(run => run.uses.some(use => use.source_id === pending.request_id))
}

/**
 * hold_required 的步驟已由其他 source（藥卡確認或其他裝置）記錄時，無法證明是同一次使用，
 * 必須轉為 review 保留證據並要求照護者核對，比照 RPC 的 concurrent_use_review 處理。
 */
export function shouldReviewHoldRequiredSequenceUse(pending: PendingSequenceUse, runs: SequenceRun[]): boolean {
  if (pending.status !== 'hold_required') return false
  return runs.some(run => {
    if (run.id !== pending.run_id) return false
    const use = run.uses[pending.step]
    return !!use && use.source_id !== pending.request_id
  })
}

/**
 * 顯式重試 hold_required 項目卻遇到斷線／503 時，退回一般待同步狀態並保留原 request_id 與實際時間，
 * 讓連線恢復後的背景 flush 能自動補送；否則 hold_required 會被 flush 略過而永遠停留未保存（PR #1587 review P2）。
 */
export function markSequenceUseForRetry(item: PendingSequenceUse, storage: Storage | undefined = globalThis.localStorage) {
  if (!storage) throw new Error('sequence_pending_storage_unavailable')
  const matched = findMatchedTargetKey(item, storage)
  if (!matched) return
  const { status: _status, failure_code: _failure, ...rest } = item
  storage.setItem(key(item), JSON.stringify(rest))
  safeRemoveStorageKey(storage, legacyKey(item))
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
  const matched = findMatchedTargetKey(item, storage)
  if (!matched) return
  if (matched === 'new') {
    storage.removeItem(key(item))
    safeRemoveStorageKey(storage, legacyKey(item))
  } else {
    storage.removeItem(legacyKey(item))
  }
}

export function projectPendingSequenceUses(runs: SequenceRun[], pending: PendingSequenceUse[]): SequenceRun[] {
  return runs.map((run): SequenceRun => {
    if (pending.some(p => p.patient_id === run.patient_id && p.run_id === run.id && p.status === 'review')) return { ...run, status: 'review', pending: true, next_due_at: null, notification_ready: false }
    // hold_required 不可將 run 投影成永久卡死的 review；保持伺服器狀態與倒數，並標記需先經藥卡完成血壓暫停確認。
    if (pending.some(p => p.patient_id === run.patient_id && p.run_id === run.id && p.status === 'hold_required')) return { ...run, holdConfirmationRequired: true }
    const item = pending.find(p => p.patient_id === run.patient_id && p.run_id === run.id && p.step === run.uses.length)
    if (!item || run.status !== 'active') return run
    const step = run.steps[item.step]
    if (!step) return run
    const uses = [...run.uses, { source_id: `pending:${item.request_id}`, source_kind: step.as_needed ? 'prn' as const : 'routine' as const,
      taken_at: item.taken_at, recorded_by: item.owner, interval_not_met: !!run.next_due_at && Date.parse(item.taken_at) < Date.parse(run.next_due_at), reason: item.reason }]
    return { ...run, uses, next_due_at: nextSequenceDue(run.steps, uses), pending: true, notification_ready: false }
  })
}
