/* 檔案用途：驗證離線使用事實的持久保存、帳號／病人隔離及暫存投影。所在層：unit。主要關聯：medicationSequencePending。 */
import { expect, test } from 'bun:test'
import { clearPendingSequenceUse, pendingSequenceUses, persistSequenceUse, projectPendingSequenceUses, type PendingSequenceUse, markSequenceUseForHoldConfirmation, markSequenceUseForReview, resolveSequenceUse, sequenceUseEvidence, shouldClearPendingSequenceUse, shouldReviewHoldRequiredSequenceUse, HOLD_STEP_RECORDED_ELSEWHERE } from '../../src/lib/medication/medicationSequencePending'
import type { SequenceRun } from '../../src/lib/medication/medicationSequence'

function storage(): Storage {
  const entries = new Map<string, string>()
  return { get length() { return entries.size }, key(i) { return [...entries.keys()][i] ?? null }, getItem(k) { return entries.get(k) ?? null },
    setItem(k, v) { entries.set(k, v) }, removeItem(k) { entries.delete(k) }, clear() { entries.clear() } }
}
const item: PendingSequenceUse = { owner: 'owner@example.test', patient_id: 'patient-a', run_id: 'run-a', step: 0, request_id: 'request-a', taken_at: '2026-10-22T00:00:00Z', reason: 'Synthetic' }

test('persist returns and stores only allowed fields so the same record can be cleared', () => {
  const s = storage()
  const expected = { ...item, medication_name: 'A', site: 'left eye' }
  const input = { ...expected, extra_flag: true, ['__proto__']: { unexpected: true } }
  const saved = persistSequenceUse(input, s)
  expect(saved).toEqual(expected)
  expect(JSON.parse(s.getItem(s.key(0)!)!)).toEqual(expected)
  clearPendingSequenceUse(saved, s)
  expect(s.length).toBe(0)
})

for (const field of ['owner', 'patient_id'] as const) {
  test(`empty ${field} is rejected even when the storage key matches`, () => {
    const s = storage()
    const invalid = { ...item, [field]: '' }
    expect(() => persistSequenceUse(invalid, s)).toThrow('sequence_pending_storage_invalid')
    expect(s.length).toBe(0)
    // 刻意讓儲存鍵與空欄位一致，避免只測到分區不符的防線。
    const k = `family-health-note.sequence-pending.v1:${encodeURIComponent(invalid.owner)}:${invalid.patient_id}:${invalid.request_id}`
    const raw = JSON.stringify(invalid)
    s.setItem(k, raw)
    expect(() => sequenceUseEvidence(invalid.owner, invalid.patient_id, s)).toThrow('sequence_pending_storage_invalid')
    clearPendingSequenceUse(invalid, s)
    expect(s.getItem(k)).toBe(raw)
  })
}

test('reopening/retrying preserves original time and id while other accounts and patients remain isolated', () => {
  const s = storage()
  persistSequenceUse(item, s)
  expect(persistSequenceUse({ ...item, request_id: 'request-b', taken_at: '2026-10-22T00:03:00Z' }, s)).toEqual(item)
  expect(pendingSequenceUses(item.owner, item.patient_id, s)).toEqual([item])
  expect(pendingSequenceUses('another@example.test', item.patient_id, s)).toEqual([])
  expect(pendingSequenceUses(item.owner, 'patient-b', s)).toEqual([])
  persistSequenceUse({ ...item, run_id: 'run-b', request_id: 'request-b' }, s)
  clearPendingSequenceUse(item, s)
  expect(pendingSequenceUses(item.owner, item.patient_id, s)).toHaveLength(1)
})

test('a failed storage write is reported and a changed intention is never cleared by an old response', () => {
  const s = storage()
  s.setItem = () => { throw new Error('storage denied') }
  expect(() => persistSequenceUse(item, s)).toThrow('storage denied')
  const working = storage()
  const changed = { ...item, reason: 'Changed intention' }
  persistSequenceUse(changed, working)
  clearPendingSequenceUse(item, working)
  expect(pendingSequenceUses(item.owner, item.patient_id, working)).toEqual([changed])
})

test('pending projection keeps the actual timestamp, disables background readiness and never changes another patient', () => {
  const run: SequenceRun = { id: 'run-a', patient_id: 'patient-a', sequence_id: 'sequence', title: 'Synthetic', care_date: '2026-10-22', status: 'active', uses: [],
    steps: [
      { plan_id: 'a', dose_number: 1, site: 'left eye', wait_minutes: 0, medication_name: 'A', dose_amount: 1, dosage_form: 'eye_drop', as_needed: false },
      { plan_id: 'b', dose_number: 1, site: 'left eye', wait_minutes: 5, medication_name: 'B', dose_amount: 1, dosage_form: 'eye_drop', as_needed: false },
    ], notify: true, notification_ready: true, next_due_at: null, created_at: item.taken_at, notification_source_changed_at: item.taken_at }
  const [projected, other] = projectPendingSequenceUses([run, { ...run, patient_id: 'patient-b' }], [item])
  expect(projected.pending).toBe(true)
  expect(projected.next_due_at).toBe('2026-10-22T00:05:00.000Z')
  expect(projected.uses[0].taken_at).toBe(item.taken_at)
  expect(projected.notification_ready).toBe(false)
  expect(other.uses).toEqual([])
  expect(run.uses).toEqual([])
})

test('review resolution retains original evidence, requires a note and cannot clear a newer record', () => {
  const s = storage()
  persistSequenceUse(item, s)
  markSequenceUseForReview(item, 'P0001', s)
  const review = pendingSequenceUses(item.owner, item.patient_id, s)[0]
  expect(() => resolveSequenceUse(review, ' ', s)).toThrow()
  resolveSequenceUse(review, 'Checked the canonical log and reconciled actual use', s)
  expect(pendingSequenceUses(item.owner, item.patient_id, s)).toEqual([])
  expect(sequenceUseEvidence(item.owner, item.patient_id, s)[0]).toMatchObject({ status: 'resolved', taken_at: item.taken_at, request_id: item.request_id })
  expect(() => resolveSequenceUse(review, 'Stale response', s)).toThrow()
})

test('context fields (medication_name/site) survive persist, markForReview, read, resolve, and clear regardless of key order', () => {
  const s = storage()
  // 模擬 medicationSequenceStore 實際寫入順序：medication_name／site 排在 owner 之前。
  const withContext: PendingSequenceUse = {
    medication_name: 'Eye Drop A',
    site: 'left eye',
    ...item,
  }
  persistSequenceUse(withContext, s)
  const reread = pendingSequenceUses(item.owner, item.patient_id, s)[0]
  markSequenceUseForReview(reread, '42501', s)
  const review = sequenceUseEvidence(item.owner, item.patient_id, s)[0]
  expect(review).toMatchObject({
    status: 'review',
    failure_code: '42501',
    medication_name: 'Eye Drop A',
    site: 'left eye',
    request_id: item.request_id,
    taken_at: item.taken_at,
  })
  resolveSequenceUse(review, ' Reconciled eye drop use ', s)
  expect(pendingSequenceUses(item.owner, item.patient_id, s)).toEqual([])
  expect(sequenceUseEvidence(item.owner, item.patient_id, s)[0]).toMatchObject({
    status: 'resolved',
    failure_code: '42501',
    medication_name: 'Eye Drop A',
    site: 'left eye',
    resolution_note: 'Reconciled eye drop use',
  })

  // 同步後清除也必須能刪掉帶 context 欄位且鍵順序被重排的紀錄。
  const s2 = storage()
  persistSequenceUse(withContext, s2)
  clearPendingSequenceUse({ ...pendingSequenceUses(item.owner, item.patient_id, s2)[0], resolution_note: undefined }, s2)
  expect(pendingSequenceUses(item.owner, item.patient_id, s2)).toEqual([])
})

test('legacy arbitrary key-order JSON with whitespace works across markForReview, resolve, and clear', () => {
  const storageKey = 'family-health-note.sequence-pending.v1:owner%40example.test:patient-a:request-a'
  const legacyPending = `{
  "site": "right eye",
  "reason": "Synthetic",
  "step": 0,
  "taken_at": "2026-10-22T00:00:00Z",
  "medication_name": "Eye Drop B",
  "request_id": "request-a",
  "run_id": "run-a",
  "patient_id": "patient-a",
  "owner": "owner@example.test"
}`
  const expectedPending: PendingSequenceUse = { ...item, medication_name: 'Eye Drop B', site: 'right eye' }

  const s1 = storage()
  s1.setItem(storageKey, legacyPending)
  markSequenceUseForReview(expectedPending, 'P0001', s1)
  const review = pendingSequenceUses(item.owner, item.patient_id, s1)[0]
  expect(review).toMatchObject({ status: 'review', failure_code: 'P0001', medication_name: 'Eye Drop B', site: 'right eye' })

  // 寫回任意鍵順序且帶空白的 review JSON，模擬舊版瀏覽器資料。
  s1.setItem(storageKey, `{
  "failure_code": "P0001",
  "status": "review",
  "site": "right eye",
  "medication_name": "Eye Drop B",
  "owner": "owner@example.test",
  "patient_id": "patient-a",
  "run_id": "run-a",
  "step": 0,
  "request_id": "request-a",
  "taken_at": "2026-10-22T00:00:00Z",
  "reason": "Synthetic"
}`)
  resolveSequenceUse(review, 'Checked legacy review record', s1)
  expect(sequenceUseEvidence(item.owner, item.patient_id, s1)[0]).toMatchObject({
    status: 'resolved',
    resolution_note: 'Checked legacy review record',
  })

  const s2 = storage()
  s2.setItem(storageKey, legacyPending)
  clearPendingSequenceUse(expectedPending, s2)
  expect(s2.getItem(storageKey)).toBeNull()
})

test('cross-tab edits, unknown extra keys, __proto__, owner-casing mismatch, and corrupt JSON remain fail-closed', () => {
  const storageKey = 'family-health-note.sequence-pending.v1:owner%40example.test:patient-a:request-a'
  const reviewItem: PendingSequenceUse = { ...item, status: 'review', failure_code: '42501', medication_name: 'Eye Drop A', site: 'left eye' }

  const tamperedPayloads = [
    '{broken',
    'null',
    JSON.stringify({ ...reviewItem, step: '0' }),
    JSON.stringify({ ...reviewItem, reason: 'Edited by another tab' }),
    JSON.stringify({ ...reviewItem, owner: 'Owner@example.test' }),
    JSON.stringify({ ...reviewItem, extra_flag: true }),
    `{"__proto__":{"polluted":true},${JSON.stringify(reviewItem).slice(1)}`,
  ]

  const invalidReadPayloads = [
    '{broken',
    'null',
    JSON.stringify({ ...reviewItem, step: '0' }),
    JSON.stringify({ ...reviewItem, extra_flag: true }),
    `{"__proto__":{"polluted":true},${JSON.stringify(reviewItem).slice(1)}`,
  ]
  for (const payload of invalidReadPayloads) {
    const s = storage()
    s.setItem(storageKey, payload)
    // 讀取端必須與 CAS 端對稱 fail-closed：未知額外鍵與 __proto__ 一律拋出 storage_invalid 觸發畫面警示，不得靜默剝除。
    expect(() => sequenceUseEvidence(item.owner, item.patient_id, s)).toThrow('sequence_pending_storage_invalid')
    expect(s.getItem(storageKey)).toBe(payload)
  }

  for (const payload of tamperedPayloads) {
    const s = storage()
    s.setItem(storageKey, payload)
    markSequenceUseForReview(reviewItem, 'OTHER', s)
    expect(s.getItem(storageKey)).toBe(payload)
    expect(() => resolveSequenceUse(reviewItem, 'Attempt resolve', s)).toThrow('sequence_review_changed')
    expect(s.getItem(storageKey)).toBe(payload)
    clearPendingSequenceUse(reviewItem, s)
    expect(s.getItem(storageKey)).toBe(payload)
  }
})

test('hold_required keeps sequence active, allows manual resolution, and clears once the routine step is confirmed on server', () => {
  const s = storage()
  persistSequenceUse(item, s)
  markSequenceUseForHoldConfirmation(item, s)
  const holdItem = pendingSequenceUses(item.owner, item.patient_id, s)[0]
  expect(holdItem).toMatchObject({ status: 'hold_required', failure_code: 'medication_hold_confirmation_required', request_id: item.request_id })

  const run: SequenceRun = {
    id: 'run-a', patient_id: 'patient-a', sequence_id: 'sequence', title: 'Synthetic', care_date: '2026-10-22', status: 'active', uses: [],
    steps: [
      { plan_id: 'a', dose_number: 1, site: 'left eye', wait_minutes: 0, medication_name: 'A', dose_amount: 1, dosage_form: 'eye_drop', as_needed: false },
      { plan_id: 'b', dose_number: 1, site: 'left eye', wait_minutes: 5, medication_name: 'B', dose_amount: 1, dosage_form: 'eye_drop', as_needed: false },
    ], notify: true, notification_ready: true, next_due_at: '2026-10-22T00:05:00.000Z', created_at: item.taken_at, notification_source_changed_at: item.taken_at,
  }
  const [projected] = projectPendingSequenceUses([run], [holdItem])
  expect(projected.status).toBe('active')
  expect(projected.pending).toBeUndefined()
  expect(projected.holdConfirmationRequired).toBe(true)
  expect(projected.next_due_at).toBe('2026-10-22T00:05:00.000Z')
  expect(projected.notification_ready).toBe(true)

  // 同步驟若同時有 review 與 hold_required，仍以較嚴格的 review 優先。
  const [reviewWins] = projectPendingSequenceUses([run], [holdItem, { ...item, request_id: 'req-review', status: 'review' }])
  expect(reviewWins.status).toBe('review')
  expect(reviewWins.pending).toBe(true)

  // 藥卡確認與另一位照護者另外給藥都會產生不同 source_id，資料上無法區分；不得靜默清除，須轉 review 保留證據。
  const otherRoutine = [{ ...run, uses: [{ source_id: 'hold-intake-uuid', source_kind: 'routine' as const, taken_at: item.taken_at, recorded_by: item.owner, interval_not_met: false }] }]
  const otherPrn = [{ ...run, uses: [{ source_id: 'hold-prn-uuid', source_kind: 'prn' as const, taken_at: item.taken_at, recorded_by: item.owner, interval_not_met: false }] }]
  const sameRequest = [{ ...run, uses: [{ source_id: item.request_id, source_kind: 'routine' as const, taken_at: item.taken_at, recorded_by: item.owner, interval_not_met: false }] }]
  expect(shouldClearPendingSequenceUse(holdItem, [run])).toBe(false)
  expect(shouldReviewHoldRequiredSequenceUse(holdItem, [run])).toBe(false)
  expect(shouldClearPendingSequenceUse(holdItem, otherRoutine)).toBe(false)
  expect(shouldReviewHoldRequiredSequenceUse(holdItem, otherRoutine)).toBe(true)
  expect(shouldReviewHoldRequiredSequenceUse(holdItem, otherPrn)).toBe(true)
  expect(shouldReviewHoldRequiredSequenceUse(holdItem, [{ ...otherRoutine[0], id: 'run-other' }])).toBe(false)
  expect(shouldReviewHoldRequiredSequenceUse({ ...item, status: 'review' }, otherRoutine)).toBe(false)
  // 只有明確帶同一個 request_id 的伺服器事實才能清除。
  expect(shouldClearPendingSequenceUse(holdItem, sameRequest)).toBe(true)
  expect(shouldReviewHoldRequiredSequenceUse(holdItem, sameRequest)).toBe(false)

  // 轉 review 後保留原時間、說明與請求，並讓流程進入待核對。
  markSequenceUseForReview(holdItem, HOLD_STEP_RECORDED_ELSEWHERE, s)
  const reviewed = pendingSequenceUses(item.owner, item.patient_id, s)[0]
  expect(reviewed).toMatchObject({ status: 'review', failure_code: HOLD_STEP_RECORDED_ELSEWHERE, request_id: item.request_id, taken_at: item.taken_at, reason: item.reason })
  expect(projectPendingSequenceUses([run], [reviewed])[0].status).toBe('review')

  // 若照護者當天改為暫停未實際使用，仍可填說明結束本機 hold_required 並保留證據。
  resolveSequenceUse(reviewed, 'Held per doctor order today', s)
  expect(pendingSequenceUses(item.owner, item.patient_id, s)).toEqual([])
  expect(sequenceUseEvidence(item.owner, item.patient_id, s)[0]).toMatchObject({ status: 'resolved', resolution_note: 'Held per doctor order today' })
})
