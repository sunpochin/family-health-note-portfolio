/*
檔案用途：驗證交接手冊快照查詢明確選取 medication_change_snapshot 與 medication_plan_change_log_id 欄位。
所在層：Bun isolated unit tests；只使用合成資料與受控 mock。
主要關聯：careHandbookSnapshot、HandbookFacts。
*/
import { beforeEach, expect, mock, test } from 'bun:test'

const selectedColumns: Array<{ table: string; columns: string }> = []
const timelineRows = [{
  id: 'event-1',
  patient_id: 'patient-a',
  event_type: 'medication_change',
  title: 'medication_plan_change',
  details: '',
  occurred_at: '2026-10-26T05:00:00.000Z',
  reassess_on: null,
  medication_plan_change_log_id: 'log-1',
  medication_change_snapshot: {
    action: 'create',
    before: {},
    after: { brand_name: 'FixtureMed', active: true },
    reason: null,
  },
}]

function createQueryChain(table: string, columns: string) {
  let head = false
  let data: unknown[] = []
  if (table === 'care_timeline_entries') data = timelineRows
  const chain: Record<string, any> = {
    eq() { return chain },
    gte() { return chain },
    lt() { return chain },
    lte() { return chain },
    not() { return chain },
    order() { return chain },
    limit() { return chain },
    abortSignal() {
      return Promise.resolve(head
        ? { data: null, error: null, count: 0 }
        : { data, error: null, count: data.length })
    },
  }
  if (columns.includes('head')) head = true
  return chain
}

mock.module('../../src/lib/supabase', () => ({
  supabase: {
    from(table: string) {
      return {
        select(columns: string, options?: { count?: string; head?: boolean }) {
          selectedColumns.push({ table, columns })
          const chain = createQueryChain(table, options?.head ? 'head' : columns)
          return chain
        },
      }
    },
  },
}))

mock.module('../../src/lib/careHandbook', () => ({
  readHandbookPreferences: async (patientId: string, userId: string) => ({
    patient_id: patientId,
    user_id: userId,
    patient_name: 'Synthetic person',
    can_record: true,
    read_at: '2026-10-26T04:00:00.000Z',
    preferences: [],
  }),
}))

mock.module('../../src/lib/medication/medications', () => ({
  readMedicationDay: async () => ({ plans: [], logs: [], prnEvents: [], prnAssessments: [] }),
}))

mock.module('../../src/lib/careHelp', () => ({
  fetchCareHelpBoard: async (patientId: string, userId: string) => ({
    patient_id: patientId,
    user_id: userId,
    can_record: true,
    requests: [],
  }),
}))

const { loadCareHandbook } = await import('../../src/lib/careHandbookSnapshot')

beforeEach(() => {
  selectedColumns.length = 0
})

test('loadCareHandbook selects medication_plan_change_log_id and medication_change_snapshot on care_timeline_entries', async () => {
  const snapshot = await loadCareHandbook('patient-a', 'user-a')
  const timelineSelects = selectedColumns.filter(entry => entry.table === 'care_timeline_entries')
  expect(timelineSelects.length).toBeGreaterThanOrEqual(1)
  for (const select of timelineSelects) {
    expect(select.columns).toContain('medication_plan_change_log_id')
    expect(select.columns).toContain('medication_change_snapshot')
  }
  expect(snapshot.events.status).toBe('ready')
  if (snapshot.events.status === 'ready') {
    expect(snapshot.events.data[0]?.medication_change_snapshot?.action).toBe('create')
  }
})
