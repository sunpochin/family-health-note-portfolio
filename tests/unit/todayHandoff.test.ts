/*
檔案用途：驗證交班查詢日界線、逐來源失敗與讀取前後的明確授權。
所在層：Bun isolated unit；合成回應不代表 hosted RLS 驗收。
主要關聯：todayHandoff.ts、careDay、careHelp。
*/
import { beforeEach, expect, mock, test } from 'bun:test'
import type { CareHelpRequest } from '../../src/lib/careHelp'
type Query = { table: string; filters: [string, string, unknown][]; columns: string; limit?: number }
const queries: Query[] = []
let accessReads = 0
let revokedAfter: number
let failed: string
let failure: unknown
let rows: Record<string, unknown[]>
let requests: CareHelpRequest[]
mock.module('../../src/lib/supabase', () => ({ supabase: { from(table: string) {
  const query: Query = { table, filters: [], columns: '' }; queries.push(query)
  const builder = {
    select(columns: string) { query.columns = columns; return builder },
    eq(column: string, value: unknown) { query.filters.push(['eq', column, value]); return builder },
    is(column: string, value: unknown) { query.filters.push(['is', column, value]); return builder },
    gte(column: string, value: unknown) { query.filters.push(['gte', column, value]); return builder },
    lt(column: string, value: unknown) { query.filters.push(['lt', column, value]); return builder },
    order() { return builder }, limit(value: number) { query.limit = value; return builder },
    abortSignal() { return builder }, maybeSingle() { return builder },
    then(resolve: (value: { data: unknown; error: unknown }) => unknown) {
      if (table === 'care_access') return Promise.resolve(resolve({ data: ++accessReads > revokedAfter ? null : { patient_id: 'patient-a', user_id: 'user-a' }, error: null }))
      return Promise.resolve(resolve({ data: rows[table] ?? [], error: failed === table ? failure : null }))
    },
  }
  return builder
} } }))
mock.module('../../src/lib/careHelp', () => ({ fetchCareHelpBoard: async () => ({ requests }) }))
const { readTodayHandoff } = await import('../../src/lib/todayHandoff')
beforeEach(() => { queries.length = 0; accessReads = 0; revokedAfter = Infinity; failed = ''; failure = new Error('fixture'); rows = {}; requests = [] })

test('uses Taipei 04:00 half-open windows, patient scope and canonical medication versions', async () => {
  await readTodayHandoff('patient-a', 'user-a', '2026-11-17')
  for (const [table, column] of [['medication_plan_change_logs', 'effective_at'], ['care_timeline_entries', 'occurred_at']]) {
    const query = queries.find(row => row.table === table)!
    expect(query.filters).toContainEqual(['eq', 'patient_id', 'patient-a'])
    expect(query.filters).toContainEqual(['gte', column, '2026-11-16T20:00:00.000Z'])
    expect(query.filters).toContainEqual(['lt', column, '2026-11-17T20:00:00.000Z'])
    expect(query.limit).toBe(101)
  }
  expect(queries.find(row => row.table === 'care_timeline_entries')!.filters).toContainEqual(['is', 'medication_plan_change_log_id', null])
  expect(accessReads).toBe(2)
  expect(queries.every(q => !/email|photo|created_by|actor_user_id/.test(q.columns))).toBe(true)
})
test('the previous care day ends exactly where the current day starts', async () => {
  await readTodayHandoff('patient-a', 'user-a', '2026-11-16')
  expect(queries.find(row => row.table === 'medication_plan_change_logs')!.filters).toContainEqual(['lt', 'effective_at', '2026-11-16T20:00:00.000Z'])
})
test('missing access fails before any health queries; revocation during reads discards all results', async () => {
  revokedAfter = 0
  await expect(readTodayHandoff('patient-a', 'user-a', '2026-11-17')).rejects.toEqual({ code: '42501' })
  expect(queries.map(q => q.table)).toEqual(['care_access'])
  accessReads = 0; revokedAfter = 1
  await expect(readTodayHandoff('patient-a', 'user-a', '2026-11-17')).rejects.toEqual({ code: '42501' })
})
test('empty, unavailable and forbidden are separate; one source failure does not become no records', async () => {
  failed = 'medication_plan_change_logs'
  let result = await readTodayHandoff('patient-a', 'user-a', '2026-11-17')
  expect(result.changes.status).toBe('error'); expect(result.entries.status).toBe('ready'); expect(result.entries.rows).toEqual([])
  failure = { code: '42501' }
  result = await readTodayHandoff('patient-a', 'user-a', '2026-11-17')
  expect(result.changes.status).toBe('forbidden')
})
test('cross-patient source responses are discarded, and truncation is disclosed', async () => {
  rows.care_timeline_entries = [{ patient_id: 'patient-b' }]
  rows.medication_plan_change_logs = Array.from({ length: 101 }, (_, id) => ({ id: String(id), patient_id: 'patient-a' }))
  const result = await readTodayHandoff('patient-a', 'user-a', '2026-11-17')
  expect(result.entries.status).toBe('error'); expect(result.entries.rows).toEqual([])
  expect(result.changes.rows).toHaveLength(100); expect(result.changes.truncated).toBe(true)
})
test('help shows current open and claimed requests, excludes completion and cancellation, drops history', async () => {
  requests = ['open', 'claimed', 'completed', 'cancelled'].map((status, i) => ({ id: String(i), patient_id: 'patient-a', status, updated_at: '2026-11-17T00:00:00Z', history: ['private history'] }) as unknown as CareHelpRequest)
  const result = await readTodayHandoff('patient-a', 'user-a', '2026-11-16')
  expect(result.help.rows.map(r => r.status)).toEqual(['open', 'claimed'])
  expect(result.help.rows.every(row => !('history' in row))).toBe(true)
})
