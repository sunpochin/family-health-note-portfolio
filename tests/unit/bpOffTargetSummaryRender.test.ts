/*
檔案用途：驗證個別化血壓標準產生 off-target 與 below-target 時，DashboardStatsCards 與 RecordReport 的統計數字、警示階配色與英文空狀態文案。
所在層：tests/unit 元件渲染測試層（使用 reactHookHarness 與真實 BpStandardContext，不 mock i18n）。
主要關聯：src/features/vitals/components/DashboardStatsCards.tsx、src/features/vitals/components/RecordReport.tsx、src/lib/dashboardStats.ts。
*/
import { describe, expect, test } from 'bun:test'
import { findAll, textContent } from './helpers/elementTree'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import { ALERT_CARD_CLASS, ALERT_CHIP_CLASS } from '../../src/lib/alertPresentation'
import { makeBpStandardResolver } from '../../src/lib/bpStandards'
import { summarizeBpRecords } from '../../src/lib/dashboardStats'
import type { BpRecord } from '../../src/types/database'
import type { PatientId } from '../../src/types/ids'

// 模擬 Vite 建置期注入的全域變數；PrintSourceFooter → appInfo.ts 在 import 時就會讀取這些欄位。
Object.assign(globalThis, {
  __APP_VERSION__: 'test',
  __APP_RELEASE_DATE__: '2026-10-15',
  __APP_GIT_SHA__: 'fixture',
  __APP_ENVIRONMENT__: 'test',
  __APP_BUILD_TIME__: '2026-10-15T00:00:00Z',
})

installReactHookHarness()

const { BpStandardContext, makeBpEvaluator } = await import('../../src/features/vitals/hooks/useBpEvaluator')
const { DashboardStatsCards } = await import('../../src/features/vitals/components/DashboardStatsCards')
const { RecordReport } = await import('../../src/features/vitals/components/RecordReport')

const PATIENT_ID = '00000000-0000-4000-8000-000000000101' as PatientId

function makeRecord(id: string, overrides: Partial<BpRecord>): BpRecord {
  return {
    id,
    patient_id: PATIENT_ID,
    systolic: 115,
    diastolic: 70,
    pulse: 72,
    measured_at: '2026-07-14T01:00:00.000Z',
    created_at: '2026-07-14T01:01:00.000Z',
    recorded_by: 'caregiver@example.com',
    source: 'manual_web',
    ...overrides,
  }
}

function resolverFor(templateKey: 'post_op_strict' | 'elderly_relaxed' | 'custom') {
  return makeBpStandardResolver([{
    id: `i-${templateKey}`,
    templateKey,
    customBounds: templateKey === 'custom'
      ? { systolicMin: 110, systolicMax: 120, diastolicMin: 60, diastolicMax: 78 }
      : null,
    prescribedNote: null,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    effectiveTo: null,
  }])
}

function classNameOf(node: { props?: Record<string, unknown> }): string {
  return typeof node.props?.className === 'string' ? node.props.className : ''
}

describe('DashboardStatsCards off-target & below-target', () => {
  test('counts 15 post_op_strict off-target readings and leaves emerald styling', () => {
    const resolver = resolverFor('post_op_strict')
    const records = Array.from({ length: 15 }, (_, idx) =>
      makeRecord(`ot-${idx}`, { systolic: 128, diastolic: 72, measured_at: `2026-07-14T0${idx % 9}:00:00.000Z` }),
    )
    const summary = summarizeBpRecords(records, resolver)
    const view = renderHook(
      () => DashboardStatsCards({ summary }),
      {
        defaultContext: { locale: 'zh' as const, setLocale: () => {} },
        contexts: new Map([[BpStandardContext, makeBpEvaluator(resolver, { patientId: PATIENT_ID })]]),
      },
    )

    const rendered = textContent(view.current)
    expect(rendered).toContain('15')
    expect(rendered).toContain('超出目標：15')
    expect(rendered).toContain('超出目標')

    const highCards = findAll(view.current, element => {
      const cls = classNameOf(element)
      return cls.includes('rounded-2xl border p-3.5') && textContent(element).includes('偏高')
    })
    expect(highCards).toHaveLength(1)
    expect(classNameOf(highCards[0])).toContain(ALERT_CARD_CLASS['off-target'])
    expect(classNameOf(highCards[0])).not.toContain('emerald')
    const badge = findAll(highCards[0], element => classNameOf(element).includes(ALERT_CHIP_CLASS['off-target']))
    expect(badge.length).toBeGreaterThan(0)
    view.unmount()
  })

  test('renders amber outline warning styling for daytime and nighttime elderly_relaxed below-target readings', () => {
    const resolver = resolverFor('elderly_relaxed')
    const daytimeRecords = [
      makeRecord('bt-day', { systolic: 114, diastolic: 70, measured_at: '2026-07-14T04:00:00.000Z' }),
    ]
    const dayView = renderHook(
      () => DashboardStatsCards({ summary: summarizeBpRecords(daytimeRecords, resolver) }),
      {
        defaultContext: { locale: 'zh' as const, setLocale: () => {} },
        contexts: new Map([[BpStandardContext, makeBpEvaluator(resolver, { patientId: PATIENT_ID })]]),
      },
    )
    const dayLowCard = findAll(dayView.current, element =>
      classNameOf(element).includes('rounded-2xl border p-3.5') && textContent(element).includes('夜間偏低'),
    )[0]
    expect(classNameOf(dayLowCard)).toContain(ALERT_CARD_CLASS['below-target'])
    expect(classNameOf(dayLowCard)).not.toContain('emerald')
    expect(textContent(dayLowCard)).toContain('低於目標：1')
    dayView.unmount()

    const nightRecords = [
      makeRecord('bt-night-1', { systolic: 114, diastolic: 70, measured_at: '2026-07-14T10:30:00.000Z' }),
      makeRecord('bt-night-2', { systolic: 112, diastolic: 68, measured_at: '2026-07-14T12:30:00.000Z' }),
    ]
    const nightView = renderHook(
      () => DashboardStatsCards({ summary: summarizeBpRecords(nightRecords, resolver) }),
      {
        defaultContext: { locale: 'zh' as const, setLocale: () => {} },
        contexts: new Map([[BpStandardContext, makeBpEvaluator(resolver, { patientId: PATIENT_ID })]]),
      },
    )
    const nightLowCard = findAll(nightView.current, element =>
      classNameOf(element).includes('rounded-2xl border p-3.5') && textContent(element).includes('夜間偏低'),
    )[0]
    expect(classNameOf(nightLowCard)).toContain(ALERT_CARD_CLASS['below-target'])
    expect(classNameOf(nightLowCard)).not.toContain('emerald')
    expect(textContent(nightLowCard)).toContain('需留意')
    expect(textContent(nightLowCard)).toContain('低於目標：2')
    const badge = findAll(nightLowCard, element => classNameOf(element).includes(ALERT_CHIP_CLASS['below-target']))
    expect(badge.length).toBeGreaterThan(0)
    nightView.unmount()
  })

  test('renders clean English empty state copy without leaked membership string', () => {
    const resolver = resolverFor('post_op_strict')
    const view = renderHook(
      () => DashboardStatsCards({ summary: summarizeBpRecords([], resolver) }),
      {
        defaultContext: { locale: 'en' as const, setLocale: () => {} },
        contexts: new Map([[BpStandardContext, makeBpEvaluator(resolver, { patientId: PATIENT_ID })]]),
      },
    )
    const rendered = textContent(view.current)
    expect(rendered).toContain('No data yet')
    expect(rendered).not.toContain('No User Memberships found')
    view.unmount()
  })
})

describe('RecordReport off-target & below-target', () => {
  test('matches Needs attention total with directional breakdown for post_op_strict and custom standards', () => {
    const resolver = resolverFor('custom')
    const records = [
      ...Array.from({ length: 10 }, (_, idx) =>
        makeRecord(`ot-${idx}`, { systolic: 128, diastolic: 72, measured_at: `2026-07-14T0${idx % 9}:00:00.000Z` }),
      ),
      ...Array.from({ length: 5 }, (_, idx) =>
        makeRecord(`bt-${idx}`, { systolic: 104, diastolic: 68, measured_at: `2026-07-14T1${idx}:00:00.000Z` }),
      ),
    ]
    const view = renderHook(
      () => RecordReport({
        records,
        subjectLabel: 'Test patient',
        selectedDays: 7,
        isOfflineData: false,
        cacheUpdatedAt: null,
      }),
      {
        defaultContext: { locale: 'en' as const, setLocale: () => {} },
        contexts: new Map([[BpStandardContext, makeBpEvaluator(resolver, { patientId: PATIENT_ID })]]),
      },
    )

    // SummaryCard 是檔案內子元件，elementTree.textContent 不會展開函式元件，直接核對傳入的 props。
    const summaryCards = findAll(
      view.current,
      element => typeof element.type === 'function' && element.props.label === 'Needs attention',
    )
    expect(summaryCards).toHaveLength(1)
    expect(summaryCards[0].props.value).toBe('15')
    expect(summaryCards[0].props.detail).toBe('↑ 10 · ↓ 5 · ♥ 0')
    expect(summaryCards[0].props.detail).not.toBe('↑ 0 · ↓ 0 · ♥ 0')
    expect(summaryCards[0].props.tone).toBe('amber')
    view.unmount()
  })
})
