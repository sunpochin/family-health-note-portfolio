/*
檔案用途：驗證交接手冊當班事實將系統產生的調藥事件渲染為三語結構化異動內容，不輸出內部識別字。
所在層：Bun isolated render tests；只使用合成快照與假病人資料。
主要關聯：HandbookFacts、handbook/copy、MedicationChangeSnapshot、i18n。
*/
import { afterEach, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { LocaleProvider, type Locale } from '../../src/lib/i18n'
import type { HandbookEvent, HandbookSnapshot } from '../../src/lib/careHandbookSnapshot'
import { HandbookFacts } from '../../src/features/care-family/components/handbook/HandbookFacts'
import { handbookCopy as copy } from '../../src/features/care-family/components/handbook/copy'
import { careTimelineEventText } from '../../src/lib/careTimeline'

const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
afterEach(() => {
  if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
  else Reflect.deleteProperty(globalThis, 'localStorage')
})

function buildSnapshot(events: HandbookEvent[]): HandbookSnapshot {
  return {
    preferences: {
      patient_id: 'patient-a',
      user_id: 'user-a',
      patient_name: 'Synthetic person',
      can_record: true,
      read_at: '2026-10-26T04:00:00Z',
      preferences: [],
    },
    careDate: '2026-10-26',
    medication: { status: 'unavailable' },
    events: { status: 'ready', data: events },
    reminders: { status: 'ready', data: [] },
    reassessments: { status: 'ready', data: [] },
    help: { status: 'ready', data: { patient_id: 'patient-a', user_id: 'user-a', can_record: true, requests: [] } },
  }
}

function renderFacts(events: HandbookEvent[], locale: Locale) {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => locale } })
  return renderToStaticMarkup(<LocaleProvider><HandbookFacts snapshot={buildSnapshot(events)} /></LocaleProvider>)
}

const createEvent: HandbookEvent = {
  id: 'event-create',
  patient_id: 'patient-a',
  event_type: 'medication_change',
  title: 'medication_plan_change',
  details: '',
  occurred_at: '2026-10-26T06:00:00Z',
  reassess_on: null,
  medication_plan_change_log_id: 'log-create',
  medication_change_snapshot: {
    action: 'create',
    before: {},
    after: {
      plan_id: 'plan-1',
      medication_id: 'med-1',
      brand_name: 'FixtureMed',
      brand_name_zh: '合成測試錠',
      strength_mg: 5,
      dosage_form: 'tablet',
      dose_amount: 1,
      dose_count: 1,
      schedule_slot: 'after_breakfast',
      as_needed: false,
      active: true,
    },
    reason: null,
  },
}

const updateEvent: HandbookEvent = {
  id: 'event-update',
  patient_id: 'patient-a',
  event_type: 'medication_change',
  title: 'medication_plan_change',
  details: 'Adjusted after clinic review',
  occurred_at: '2026-10-26T07:00:00Z',
  reassess_on: null,
  medication_plan_change_log_id: 'log-update',
  medication_change_snapshot: {
    action: 'update',
    before: {
      brand_name: 'FixtureMed',
      brand_name_zh: '合成測試錠',
      strength_mg: 5,
      dosage_form: 'tablet',
      dose_amount: 1,
      dose_count: 1,
      schedule_slot: 'after_breakfast',
      as_needed: false,
      active: true,
    },
    after: {
      brand_name: 'FixtureMed',
      brand_name_zh: '合成測試錠',
      strength_label: '10 mg',
      dosage_form: 'tablet',
      dose_amount: 0.5,
      dose_count: 2,
      schedule_slot: 'before_dinner',
      as_needed: false,
      active: true,
    },
    reason: 'Adjusted after clinic review',
  },
}

const deactivateEvent: HandbookEvent = {
  id: 'event-deactivate',
  patient_id: 'patient-a',
  event_type: 'medication_change',
  title: 'medication_plan_change',
  details: '',
  occurred_at: '2026-10-26T08:00:00Z',
  reassess_on: null,
  medication_plan_change_log_id: 'log-deactivate',
  medication_change_snapshot: {
    action: 'deactivate',
    before: {
      brand_name: 'StoppedMed',
      brand_name_zh: '已停用合成錠',
      strength_mg: 30,
      dosage_form: 'tablet',
      dose_amount: 1,
      dose_count: 1,
      schedule_slot: 'before_bed',
      as_needed: false,
      active: true,
    },
    after: {
      brand_name: 'StoppedMed',
      brand_name_zh: '已停用合成錠',
      strength_mg: 30,
      dosage_form: 'tablet',
      dose_amount: 1,
      dose_count: 1,
      schedule_slot: 'before_bed',
      as_needed: false,
      active: false,
    },
    reason: null,
  },
}

for (const locale of ['zh', 'id', 'en'] as const) {
  test(`${locale}: renders structured medication changes across create, update, and deactivate without internal title`, () => {
    const html = renderFacts([createEvent, updateEvent, deactivateEvent], locale)
    expect(html).not.toContain('medication_plan_change')

    expect(html).toContain(copy.changeCreate[locale])
    expect(html).toContain(copy.changeUpdate[locale])
    expect(html).toContain(copy.changeDeactivate[locale])

    const expectedPrimaryName = locale === 'zh' ? '合成測試錠' : 'FixtureMed'
    const expectedStoppedName = locale === 'zh' ? '已停用合成錠' : 'StoppedMed'
    expect(html).toContain(expectedPrimaryName)
    expect(html).toContain(expectedStoppedName)

    expect(html).toContain(copy.changeBefore[locale])
    expect(html).toContain(copy.changeAfter[locale])
    expect(html).toContain(`${copy.strength[locale]}: 5 mg`)
    expect(html).toContain(`${copy.strength[locale]}: 10 mg`)
    expect(html).toContain(`${copy.doseAmount[locale]}:`)
    expect(html).toContain(`${copy.count[locale]}: 2`)
    expect(html).toContain(copy.active[locale])
    expect(html).toContain(copy.inactive[locale])
    expect(html).toContain(`${copy.changeReason[locale]}: Adjusted after clinic review`)
  })
}

test('falls back to localized system event title when a medication_change entry lacks structured snapshot', () => {
  const withoutSnapshot: HandbookEvent = {
    id: 'event-legacy',
    patient_id: 'patient-a',
    event_type: 'medication_change',
    title: 'medication_plan_change',
    details: 'Manual fallback note',
    occurred_at: '2026-10-26T09:00:00Z',
    reassess_on: null,
    medication_plan_change_log_id: null,
    medication_change_snapshot: null,
  }
  const html = renderFacts([withoutSnapshot], 'en')
  expect(html).not.toContain('medication_plan_change')
  expect(html).toContain(careTimelineEventText.medication_change.en)
  expect(html).toContain('Manual fallback note')
})
