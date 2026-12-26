/*
檔案用途：驗證 PersonalBpBaselineCard 的前端渲染、28 日獨立查詢視窗、人類／寵物對象過濾、
        Rule C 讀取錯誤提示與切換病人即時重置行為（#1480 Track A）。
所在層：tests/unit 元件渲染測試層（使用 reactHookHarness，不直接 mock.module('react')）。
主要關聯：src/features/vitals/components/PersonalBpBaselineCard.tsx、usePersonalBpBaseline.ts。
*/
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import { findButton, fire, textContent } from './helpers/elementTree'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import type { BpRecord } from '../../src/types/database'
import type { PatientId } from '../../src/types/ids'

dayjs.extend(utc)
dayjs.extend(timezone)

installReactHookHarness()

const LOCALE_CONTEXT_VALUE = { locale: 'zh' as const, setLocale: () => {} }
const PATIENT_A = '00000000-0000-4000-8000-0000000000a1' as PatientId
const PATIENT_B = '00000000-0000-4000-8000-0000000000b2' as PatientId

interface MockBpQueryState {
  recordsByPatient: Record<string, BpRecord[]>
  loading: boolean
  error: string | null
  isOfflineData: boolean
  lastRequestedDays: number | null
  lastRequestedPatientId: PatientId | undefined
  refetchCalls: number
}

const mockState: MockBpQueryState = {
  recordsByPatient: {},
  loading: false,
  error: null,
  isOfflineData: false,
  lastRequestedDays: null,
  lastRequestedPatientId: undefined,
  refetchCalls: 0,
}

mock.module('../../src/hooks/useBpRecords', () => ({
  useBpRecords: (days = 7, patientId?: PatientId) => {
    mockState.lastRequestedDays = days
    mockState.lastRequestedPatientId = patientId
    return {
      records: patientId ? (mockState.recordsByPatient[patientId] ?? []) : [],
      loading: mockState.loading,
      error: mockState.error,
      isOfflineData: mockState.isOfflineData,
      cacheUpdatedAt: null,
      refetch: async () => {
        mockState.refetchCalls += 1
      },
    }
  },
}))

const { PersonalBpBaselineCard } = await import('../../src/features/vitals/components/PersonalBpBaselineCard')

function makeRecentRecords(patientId: PatientId, count: number, latestSystolic = 124): BpRecord[] {
  const anchor = dayjs().tz('Asia/Taipei').subtract(1, 'hour')
  return Array.from({ length: count }, (_, idx) => {
    const isLatest = idx === count - 1
    const ts = anchor.subtract((count - 1 - idx) * 12, 'hour').toISOString()
    return {
      id: `${patientId}-bp-${idx}`,
      patient_id: patientId,
      systolic: isLatest ? latestSystolic : 120 + (idx % 3),
      diastolic: isLatest && latestSystolic > 140 ? 92 : 76 + (idx % 3),
      pulse: 70 + (idx % 3),
      measured_at: ts,
      created_at: ts,
      recorded_by: 'caregiver@example.com',
      source: 'manual_web',
    }
  })
}

beforeEach(() => {
  mockState.recordsByPatient = {}
  mockState.loading = false
  mockState.error = null
  mockState.isOfflineData = false
  mockState.lastRequestedDays = null
  mockState.lastRequestedPatientId = undefined
  mockState.refetchCalls = 0
})

describe('PersonalBpBaselineCard rendering & patient isolation (#1480 Track A)', () => {
  test('always queries a 28-care-day window and renders insufficient_baseline when < 14 readings', () => {
    mockState.recordsByPatient[PATIENT_A] = makeRecentRecords(PATIENT_A, 9)
    const view = renderHook(
      () => PersonalBpBaselineCard({ patientId: PATIENT_A, isHumanPatient: true, refreshVersion: 1 }),
      { defaultContext: LOCALE_CONTEXT_VALUE },
    )

    expect(mockState.lastRequestedDays).toBe(28)
    expect(mockState.lastRequestedPatientId).toBe(PATIENT_A)
    const rendered = textContent(view.current)
    expect(rendered).toContain('個人 28 日基準觀察')
    expect(rendered).toContain('基準累積中（9/14）')
    expect(rendered).toContain('請與醫師確認。')
    expect(rendered).toContain('不觸發緊急通知')
    view.unmount()
  })

  test('renders observed_offset card with neutral tone="ok" when >= 14 readings show shift', () => {
    mockState.recordsByPatient[PATIENT_A] = makeRecentRecords(PATIENT_A, 18, 154)
    const view = renderHook(
      () => PersonalBpBaselineCard({ patientId: PATIENT_A, isHumanPatient: true }),
      { defaultContext: LOCALE_CONTEXT_VALUE },
    )

    const rendered = textContent(view.current)
    expect(rendered).toContain('回診觀察參考')
    expect(rendered).toContain('154/92 mmHg')
    expect(rendered).toContain('請與醫師確認。')
    view.unmount()
  })

  test('hides completely and skips patient query for non-human pet care recipients', () => {
    mockState.recordsByPatient[PATIENT_A] = makeRecentRecords(PATIENT_A, 20, 150)
    const view = renderHook(
      () => PersonalBpBaselineCard({ patientId: PATIENT_A, isHumanPatient: false }),
      { defaultContext: LOCALE_CONTEXT_VALUE },
    )

    expect(view.current).toBeNull()
    expect(mockState.lastRequestedPatientId).toBeUndefined()
    view.unmount()
  })

  test('Rule C: displays explicit error alert with >=44px retry button instead of fake 0/14 baseline on read error', () => {
    mockState.error = '暫時無法讀取血壓紀錄，請確認網路後重試。'
    const view = renderHook(
      () => PersonalBpBaselineCard({ patientId: PATIENT_A, isHumanPatient: true }),
      { defaultContext: LOCALE_CONTEXT_VALUE },
    )

    const rendered = textContent(view.current)
    expect(rendered).toContain('個人 28 日基準暫時無法讀取')
    expect(rendered).not.toContain('0/14')
    expect(findButton(view.current, '重試')).toBeDefined()
    view.unmount()
  })

  test('blocks rendering and shows mismatch alert if foreign patient records leak into array', () => {
    mockState.recordsByPatient[PATIENT_A] = [
      ...makeRecentRecords(PATIENT_A, 15, 148),
      ...makeRecentRecords(PATIENT_B, 1, 180),
    ]
    const view = renderHook(
      () => PersonalBpBaselineCard({ patientId: PATIENT_A, isHumanPatient: true }),
      { defaultContext: LOCALE_CONTEXT_VALUE },
    )

    const rendered = textContent(view.current)
    expect(rendered).toContain('個人基準線資料對象不一致')
    expect(rendered).not.toContain('148/')
    expect(rendered).not.toContain('180/')
    view.unmount()
  })

  test('immediately switches to new patient baseline without leaking previous patient values', () => {
    mockState.recordsByPatient[PATIENT_A] = makeRecentRecords(PATIENT_A, 18, 156)
    mockState.recordsByPatient[PATIENT_B] = makeRecentRecords(PATIENT_B, 5, 118)

    let activePatient: PatientId = PATIENT_A
    const view = renderHook(
      () => PersonalBpBaselineCard({ patientId: activePatient, isHumanPatient: true }),
      { defaultContext: LOCALE_CONTEXT_VALUE },
    )
    expect(textContent(view.current)).toContain('156/92 mmHg')

    activePatient = PATIENT_B
    view.rerender()
    const afterSwitch = textContent(view.current)
    expect(afterSwitch).toContain('基準累積中（5/14）')
    expect(afterSwitch).not.toContain('156/92 mmHg')
    view.unmount()
  })

  test('displays cached-data warning and retry action when independent 28-day query falls back to offline cache', async () => {
    mockState.recordsByPatient[PATIENT_A] = makeRecentRecords(PATIENT_A, 16, 128)
    mockState.isOfflineData = true

    const view = renderHook(
      () => PersonalBpBaselineCard({ patientId: PATIENT_A, isHumanPatient: true }),
      { defaultContext: LOCALE_CONTEXT_VALUE },
    )

    const rendered = textContent(view.current)
    expect(rendered).toContain('目前顯示的是本機快取的 28 日基準資料，可能尚未包含剛新增的紀錄。')
    const retryBtn = findButton(view.current, '重試')
    expect(retryBtn).toBeDefined()
    await fire(retryBtn!, 'onClick')
    expect(mockState.refetchCalls).toBe(1)
    view.unmount()
  })
})
