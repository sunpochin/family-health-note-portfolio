/*
檔案用途：驗證 ReportExportActions 的「複製摘要」與新增「複製 JSON（Grounded Context）」按鈕行為與剪貼簿輸出契約。
所在層：tests/unit 單元測試層；以 reactHookHarness 渲染元件並透過 BpStandardContext 注入合成 evaluator。
主要關聯：src/features/vitals/components/ReportExportActions.tsx、src/lib/groundedAiContext.ts。
*/
import { afterEach, describe, expect, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import { findButton, fire, textContent } from './helpers/elementTree'
import { GENERAL_ADULT_RESOLVER } from '../../src/lib/bpStandards'
import type { BpRecord } from '../../src/types/database'

installReactHookHarness()

const { BpStandardContext, makeBpEvaluator } = await import('../../src/features/vitals/hooks/useBpEvaluator')
const { ReportExportActions } = await import('../../src/features/vitals/components/ReportExportActions')

const LOCALE_CONTEXT_VALUE = { locale: 'zh' as const, setLocale: () => {} }
const flush = () => new Promise(resolve => setTimeout(resolve, 0))
const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

afterEach(() => {
  if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator)
})

describe('ReportExportActions', () => {
  const records: BpRecord[] = [
    {
      id: 'bp-1',
      systolic: 132,
      diastolic: 82,
      pulse: 74,
      measured_at: '2026-07-14T00:00:00.000Z',
      source: 'manual_web',
      subject: 'nenek',
      recorded_by: 'caregiver@example.com',
      created_at: '2026-07-14T00:01:00.000Z',
    },
  ]

  test('複製 JSON 會寫入含 grounded-care-context.v1、factId 與安全護欄的結構化 JSON', async () => {
    const copiedTexts: string[] = []
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (value: string) => {
            copiedTexts.push(value)
          },
        },
      },
    })

    const evaluator = makeBpEvaluator(GENERAL_ADULT_RESOLVER, { patientId: 'patient-1' })
    const view = renderHook(
      () =>
        ReportExportActions({
          records,
          subjectLabel: '王美玲',
          selectedDays: 7,
          canExport: true,
          isOfflineData: false,
          cacheUpdatedAt: null,
          trajectoryEvents: [],
          trajectorySourceStatus: { medicationChanges: 'ok', timelineEntries: 'ok', dueReminders: 'ok', labResults: 'ok' },
          preVisitBriefItems: [],
        }),
      {
        contexts: [[BpStandardContext, evaluator]],
        defaultContext: LOCALE_CONTEXT_VALUE,
      },
    )

    view.act(() => fire(findButton(view.current, '複製 JSON'), 'onClick'))
    await flush()

    expect(copiedTexts).toHaveLength(1)
    const payload = JSON.parse(copiedTexts[0]) as {
      schemaVersion: string
      privacy: { displayNameIncluded: boolean; patientIdIncluded: boolean }
      facts: Array<{ factId: string }>
      guardrails: { nonDiagnosticOnly: boolean; citationRequired: boolean }
    }
    expect(payload.schemaVersion).toBe('grounded-care-context.v1')
    expect(payload.privacy.displayNameIncluded).toBe(false)
    expect(payload.privacy.patientIdIncluded).toBe(false)
    expect(payload.facts.map(f => f.factId)).toEqual(['BP-SUMMARY', 'BP-1'])
    expect(payload.guardrails.nonDiagnosticOnly).toBe(true)
    expect(payload.guardrails.citationRequired).toBe(true)
    expect(copiedTexts[0]).not.toContain('王美玲')
    expect(textContent(view.current)).toContain('已複製結構化 JSON 脈絡')

    view.act(() => fire(findButton(view.current, '複製摘要'), 'onClick'))
    await flush()
    expect(copiedTexts).toHaveLength(2)
    expect(copiedTexts[1]).toContain('# Home blood pressure record / 居家血壓紀錄')
    expect(textContent(view.current)).toContain('摘要已複製，可貼給 GPT。')

    view.unmount()
  })
})
