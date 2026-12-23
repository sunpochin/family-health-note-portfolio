/* 檔案用途：驗證實際使用在斷線／伺服器拒絕後仍保存，重試沿用原請求。所在層：unit。主要關聯：medicationSequenceStore。 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test'

let response: { data: string | null; error: unknown; status?: number } = { data: null, error: null }
const calls: Record<string, unknown>[] = []
mock.module('../../src/lib/supabase', () => ({ supabase: { rpc(_name: string, args: Record<string, unknown>) {
  calls.push(args)
  return { abortSignal: async () => response }
} } }))
const { recordMedicationSequenceStep, flushPendingSequenceUses } = await import('../../src/lib/medication/medicationSequenceStore')
const { pendingSequenceUses, resolveSequenceUse, sequenceUseEvidence } = await import('../../src/lib/medication/medicationSequencePending')

const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const entries = new Map<string, string>()
const storage: Storage = { get length() { return entries.size }, key(i) { return [...entries.keys()][i] ?? null },
  getItem(k) { return entries.get(k) ?? null }, setItem(k, v) { entries.set(k, v) }, removeItem(k) { entries.delete(k) }, clear() { entries.clear() } }
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
afterAll(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else Reflect.deleteProperty(globalThis, 'localStorage') })
beforeEach(() => { entries.clear(); calls.length = 0; response = { data: 'request-a', error: null } })
const actual = '2026-10-22T00:00:00Z'
const owner = 'owner@example.test'
const record = () => recordMedicationSequenceStep('patient-a', 'run-a', 0, 'request-a', actual, 'Actual use', owner)

test('only medication_name and site from context reach localStorage', async () => {
  response = { data: null, error: new TypeError('Failed to fetch') }
  // status 是佇列合法欄位，只有 cleanContext 能阻止它從外部情境混入。
  const context = { medication_name: 'A', site: 'left eye', extra_flag: true, status: 'review' }
  await recordMedicationSequenceStep('patient-a', 'run-a', 0, 'request-a', actual, 'Actual use', owner, context)
  const raw = storage.getItem('family-health-note.sequence-pending.v1:owner%40example.test:patient-a:request-a')
  expect(JSON.parse(raw!)).toEqual({
    owner, patient_id: 'patient-a', run_id: 'run-a', step: 0, request_id: 'request-a',
    taken_at: actual, reason: 'Actual use', medication_name: 'A', site: 'left eye',
  })
})

test('network failure persists the actual time and request until a confirmed retry', async () => {
  response = { data: null, error: new TypeError('Failed to fetch') }
  expect(await record()).toBe('request-a')
  expect(pendingSequenceUses(owner, 'patient-a')[0].taken_at).toBe(actual)
  response = { data: 'request-a', error: null }
  await flushPendingSequenceUses(owner, 'patient-a')
  expect(calls[1]).toEqual(calls[0])
  expect(pendingSequenceUses(owner, 'patient-a')).toEqual([])
})

test('a permanent rejection remains available for review after reopening instead of erasing actual use', async () => {
  const error = { code: '42501', message: 'permission denied' }
  response = { data: null, error }
  await expect(record()).rejects.toEqual(error)
  expect(pendingSequenceUses(owner, 'patient-a')).toHaveLength(1)
  expect(pendingSequenceUses('another@example.test', 'patient-a')).toEqual([])
  await flushPendingSequenceUses(owner, 'patient-a')
  expect(calls).toHaveLength(1)
  expect(pendingSequenceUses(owner, 'patient-a')[0].status).toBe('review')
  expect(pendingSequenceUses(owner, 'patient-a')[0]).toMatchObject({ request_id: 'request-a', taken_at: actual })
  resolveSequenceUse(pendingSequenceUses(owner, 'patient-a')[0], 'Checked canonical records and reconciled actual use')
  await flushPendingSequenceUses(owner, 'patient-a')
  expect(sequenceUseEvidence(owner, 'patient-a')[0]).toMatchObject({ status: 'resolved', taken_at: actual })
  expect(pendingSequenceUses(owner, 'patient-a')).toEqual([])
})

for (const status of [408, 429, 503]) {
  test(`HTTP ${status} preserves response status so record stays pending and flushes on recovery`, async () => {
    const serverError = { code: 'PGRST000', message: `HTTP ${status}` }
    response = { data: null, error: serverError, status }
    expect(await record()).toBe('request-a')

    const pendingAfterRecord = pendingSequenceUses(owner, 'patient-a')
    expect(pendingAfterRecord).toHaveLength(1)
    expect(pendingAfterRecord[0].status).toBeUndefined()

    await expect(flushPendingSequenceUses(owner, 'patient-a')).rejects.toMatchObject({ status })
    expect(pendingSequenceUses(owner, 'patient-a')[0].status).toBeUndefined()

    response = { data: 'request-a', error: null, status: 200 }
    await flushPendingSequenceUses(owner, 'patient-a')
    expect(calls[2]).toEqual(calls[0])
    expect(pendingSequenceUses(owner, 'patient-a')).toEqual([])
  })
}
