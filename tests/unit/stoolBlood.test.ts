/*
檔案用途：驗證黑血觀察的三態、時間解析、病人分區及正式存取的最小 payload。
所在層：tests/unit；使用假 Supabase 與本機 Map，沒有遠端資料或真人身分。
主要關聯：src/lib/stoolBlood.ts、stool_blood_records、demoStorage/store。
*/
import { afterAll, beforeEach, expect, mock, test } from 'bun:test'
const calls: Array<{ method: string; args: unknown[] }> = []
let result: { data: unknown; error: unknown } = { data: [], error: null }
mock.module('../../src/lib/supabase', () => ({ supabase: {
  from(table: string) {
    expect(table).toBe('stool_blood_records')
    const chain: Record<string, unknown> = {}
    for (const method of ['select', 'eq', 'order', 'limit', 'insert', 'delete', 'single']) {
      chain[method] = (...args: unknown[]) => { calls.push({ method, args }); return chain }
    }
    chain.then = (resolve: (value: unknown) => void) => Promise.resolve(result).then(resolve)
    return chain
  },
} }))
const { createStoolBloodRecord, deleteStoolBloodRecord, listStoolBloodRecords, stoolBloodTimeIso } = await import('../../src/lib/stoolBlood')
const originalWindow = globalThis.window
const values = new Map<string, string>()
let storageFails = false
beforeEach(() => { calls.length = 0; values.clear(); storageFails = false; result = { data: [], error: null }; delete (globalThis as { window?: unknown }).window })
afterAll(() => { if (originalWindow) globalThis.window = originalWindow })
const input = { patientId: 'patient-a', observation: 'yes' as const, time: '2026-11-30T18:20', notes: ' observed ', recordedBy: 'Carer@example.test' }
function demo() {
  globalThis.window = { location: { pathname: '/demo' }, localStorage: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { if (storageFails) throw new Error('storage blocked'); values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  } } as unknown as Window & typeof globalThis
}

test('Taipei input has a fixed offset and invalid dates are rejected', () => {
  expect(stoolBloodTimeIso(input.time)).toBe('2026-11-30T10:20:00.000Z')
  for (const invalid of ['', '2026-02-30T10:00', '2026-11-30']) expect(() => stoolBloodTimeIso(invalid)).toThrow()
})
test('formal query and delete always include the patient boundary', async () => {
  await listStoolBloodRecords('patient-a')
  await deleteStoolBloodRecord('patient-a', 'record-a')
  expect(calls.filter(call => call.method === 'eq')).toEqual([
    { method: 'eq', args: ['patient_id', 'patient-a'] }, { method: 'eq', args: ['patient_id', 'patient-a'] }, { method: 'eq', args: ['id', 'record-a'] },
  ])
})
test('insert sends the observation and recorder without inventing other health values', async () => {
  await createStoolBloodRecord(input)
  expect(calls.find(call => call.method === 'insert')?.args).toEqual([{
    patient_id: 'patient-a', observation: 'yes', notes: 'observed', recorded_by: 'carer@example.test', occurred_at: '2026-11-30T10:20:00.000Z',
  }])
  for (const patch of [{ patientId: '' }, { recordedBy: '' }, { observation: '' as never }, { notes: 'x'.repeat(241) }]) {
    await expect(createStoolBloodRecord({ ...input, ...patch })).rejects.toThrow()
  }
})
test('all database failures propagate without a false success', async () => {
  const error = new Error('denied')
  result = { data: null, error }
  await expect(listStoolBloodRecords('patient-a')).rejects.toBe(error)
  await expect(createStoolBloodRecord(input)).rejects.toBe(error)
  await expect(deleteStoolBloodRecord('patient-a', 'a')).rejects.toBe(error)
})
test('delete requests the deleted row, so an RLS zero-row result cannot report success', async () => {
  result = { data: null, error: { code: 'PGRST116' } }
  await expect(deleteStoolBloodRecord('patient-a', 'a')).rejects.toEqual({ code: 'PGRST116' })
  expect(calls.slice(-2)).toEqual([{ method: 'select', args: ['id'] }, { method: 'single', args: [] }])
})
test('Demo keeps multiple observations and isolates patients, including deletion', async () => {
  demo()
  const yes = await createStoolBloodRecord(input)
  await createStoolBloodRecord({ ...input, observation: 'no' })
  await createStoolBloodRecord({ ...input, patientId: 'patient-b', observation: 'uncertain' })
  expect((await listStoolBloodRecords('patient-a')).map(row => row.observation).sort()).toEqual(['no', 'yes'])
  await deleteStoolBloodRecord('patient-b', yes.id)
  expect(await listStoolBloodRecords('patient-a')).toHaveLength(2)
  await deleteStoolBloodRecord('patient-a', yes.id)
  expect((await listStoolBloodRecords('patient-a'))[0]?.observation).toBe('no')
  expect((await listStoolBloodRecords('patient-b'))[0]?.observation).toBe('uncertain')
})
test('Demo storage failure is visible to the caller', async () => {
  demo(); storageFails = true
  await expect(createStoolBloodRecord(input)).rejects.toThrow('demo_storage_failed')
})
