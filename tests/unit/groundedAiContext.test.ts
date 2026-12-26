/*
檔案用途：驗證就診前 Grounded AI Context（grounded-care-context.v1）之確定性 factId、非 PII 邊界、來源不可用標記與 SaMD 禁用詞契約。
所在層：tests/unit 單元測試層。
主要關聯：src/lib/groundedAiContext.ts、src/lib/preVisitBrief.ts、src/lib/recordReport.ts。
*/
import { describe, expect, test } from 'bun:test'
import dayjs from 'dayjs'
import {
  buildGroundedAiContext,
  buildGroundedAiContextJson,
  GROUNDED_AI_CONTEXT_SCHEMA_VERSION,
} from '../../src/lib/groundedAiContext'
import { GENERAL_ADULT_RESOLVER, makeBpStandardResolver } from '../../src/lib/bpStandards'
import { PRE_VISIT_FORBIDDEN_PHRASES, type PreVisitBriefItem } from '../../src/lib/preVisitBrief'
import type { BpRecord, MedicationCatalog } from '../../src/types/database'
import type {
  DueReminderTrajectoryEvent,
  MedicationChangeTrajectoryEvent,
  TimelineTrajectoryEvent,
} from '../../src/lib/medicalTrajectory'

function bpRecord(id: string, overrides: Partial<BpRecord>): BpRecord {
  return {
    id,
    systolic: 118,
    diastolic: 74,
    pulse: 72,
    measured_at: '2026-07-14T00:00:00.000Z',
    source: 'manual_web',
    subject: 'nenek',
    recorded_by: 'caregiver@example.com',
    created_at: '2026-07-14T00:01:00.000Z',
    ...overrides,
  }
}

describe('buildGroundedAiContext', () => {
  const records = [
    bpRecord('later', { systolic: 146, diastolic: 88, pulse: null, measured_at: '2026-07-14T16:30:00.000Z' }),
    bpRecord('earlier', { systolic: 118, diastolic: 72, pulse: 70, measured_at: '2026-07-14T15:30:00.000Z' }),
  ]

  const med: MedicationCatalog = {
    id: 'med-1',
    brand_name: 'Concor',
    brand_name_zh: '康肯',
    generic_name: 'Bisoprolol',
    strength_label: '5 mg',
    dosage_form: 'tablet',
    appearance_color: null,
    appearance_shape: null,
    appearance_note: null,
    appearance_photo_url: null,
    atc_code: 'C07AB07',
    verification_status: 'official',
  }

  const trajEvents: Array<MedicationChangeTrajectoryEvent | TimelineTrajectoryEvent | DueReminderTrajectoryEvent> = [
    {
      id: 'chg-1',
      occurredAt: '2026-07-12T01:00:00.000Z',
      kind: 'medication_change',
      direction: 'dose_up',
      medicationGroup: 'blood_pressure',
      medication: med,
      scheduleSlot: 'morning',
      doseAmount: 1,
      doseCount: 1,
      dosageForm: 'tablet',
      asNeeded: false,
      reason: '血壓偏高調整',
    },
    {
      id: 'visit-1',
      occurredAt: '2026-07-13T02:00:00.000Z',
      kind: 'health_visit',
      title: '心臟內科追蹤',
      details: '續觀早晨血壓',
      reassessOn: '2026-07-20',
      sourceEntry: {
        id: 'visit-1',
        patient_id: 'secret-patient-uuid-should-not-leak',
        event_type: 'health_visit',
        title: '心臟內科追蹤',
        details: '續觀早晨血壓',
        occurred_at: '2026-07-13T02:00:00.000Z',
        reassess_on: '2026-07-20',
        created_by: 'caregiver@example.com',
        created_at: '2026-07-13T02:00:00.000Z',
        medication_plan_id: null,
        visit_kind: 'outpatient',
        visit_department: 'Cardiology',
        // 依 ADR-009，就診院所不得進入對外 AI 匯出。
        visit_institution: 'Private Clinic XYZ',
      },
    },
  ]

  const briefItems: PreVisitBriefItem[] = [
    {
      ruleId: 'R5',
      priority: 1,
      occurredAt: '2026-07-10T00:00:00.000Z',
      relatedMedicationId: null,
      dedupeId: 'lab-k-low',
      observation: {
        en: 'Potassium 2.8mmol/L is below the report’s reference range',
        zh: '鉀離子 2.8mmol/L 低於報告參考值',
        id: 'Kalium 2.8mmol/L di bawah nilai rujukan laporan',
      },
      question: {
        en: 'Please confirm with the doctor: Should we recheck potassium?',
        zh: '請與醫師確認：需要複驗鉀離子嗎？',
        id: 'Tanyakan kepada dokter: Perlukah cek ulang kalium?',
      },
    },
  ]

  test('produces deterministic factIds, strict non-PII boundary, and SaMD guardrails', () => {
    const ctx = buildGroundedAiContext(
      records,
      { selectedDays: 7, generatedAt: dayjs('2026-07-15T02:00:00+08:00'), standardResolver: GENERAL_ADULT_RESOLVER },
      {
        events: trajEvents,
        sourceStatus: { medicationChanges: 'ok', timelineEntries: 'ok', dueReminders: 'unavailable', labResults: 'ok' },
      },
      briefItems,
    )

    expect(ctx.schemaVersion).toBe(GROUNDED_AI_CONTEXT_SCHEMA_VERSION)
    expect(ctx.privacy).toEqual({
      displayNameIncluded: false,
      containsPerReadingHealthValues: true,
      patientIdIncluded: false,
    })
    expect(ctx.summary.recordCount).toBe(2)
    expect(ctx.unavailableSources).toEqual(['dueReminders'])

    const factIds = ctx.facts.map(fact => fact.factId)
    expect(factIds).toEqual(['BP-SUMMARY', 'BP-1', 'BP-2', 'TRAJ-1', 'TRAJ-2', 'BRIEF-R5-1'])
    expect(ctx.preVisitBriefItems.map(item => item.factId)).toEqual(['BRIEF-R5-1'])

    expect(ctx.guardrails.nonDiagnosticOnly).toBe(true)
    expect(ctx.guardrails.noMedicationAdjustmentAdvice).toBe(true)
    expect(ctx.guardrails.humanReviewRequired).toBe(true)
    expect(ctx.guardrails.citationRequired).toBe(true)
    expect(ctx.guardrails.forbiddenPhrases).toEqual(PRE_VISIT_FORBIDDEN_PHRASES)

    const json = buildGroundedAiContextJson(
      records,
      { selectedDays: 7, generatedAt: dayjs('2026-07-15T02:00:00+08:00'), standardResolver: GENERAL_ADULT_RESOLVER },
      {
        events: trajEvents,
        sourceStatus: { medicationChanges: 'ok', timelineEntries: 'ok', dueReminders: 'unavailable', labResults: 'ok' },
      },
      briefItems,
    )
    expect(json).not.toContain('secret-patient-uuid-should-not-leak')
    expect(json).not.toContain('Private Clinic XYZ')
    const parsed = JSON.parse(json) as typeof ctx
    expect(parsed.schemaVersion).toBe('grounded-care-context.v1')
    expect(parsed.facts).toHaveLength(6)
  })

  test('handles empty readings and offline cache metadata safely', () => {
    const ctx = buildGroundedAiContext([], {
      selectedDays: 14,
      generatedAt: dayjs('2026-07-15T02:00:00+08:00'),
      isOfflineData: true,
      cacheUpdatedAt: '2026-07-14T18:00:00.000Z',
      standardResolver: GENERAL_ADULT_RESOLVER,
    })

    expect(ctx.period.dataStatus).toBe('offline_cache')
    expect(ctx.period.cacheUpdatedAt).toBe('2026-07-14T18:00:00.000Z')
    expect(ctx.summary.recordCount).toBe(0)
    expect(ctx.facts.map(fact => fact.factId)).toEqual(['BP-SUMMARY'])
    expect(ctx.preVisitBriefItems).toEqual([])
    expect(ctx.unavailableSources).toEqual([])
  })

  test('counts off-target and below-target readings in summary and BP-SUMMARY fact', () => {
    const customResolver = makeBpStandardResolver([{
      id: 'i-custom',
      templateKey: 'custom',
      customBounds: { systolicMin: 110, systolicMax: 120, diastolicMin: 60, diastolicMax: 78 },
      prescribedNote: null,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      effectiveTo: null,
    }])
    const individualRecords = [
      bpRecord('ot-1', { systolic: 126, diastolic: 72, measured_at: '2026-07-14T01:00:00.000Z' }),
      bpRecord('ot-2', { systolic: 130, diastolic: 74, measured_at: '2026-07-14T02:00:00.000Z' }),
      bpRecord('bt-1', { systolic: 104, diastolic: 68, measured_at: '2026-07-14T11:00:00.000Z' }),
    ]
    const ctx = buildGroundedAiContext(individualRecords, {
      selectedDays: 7,
      generatedAt: dayjs('2026-07-15T02:00:00+08:00'),
      standardResolver: customResolver,
    })

    expect(ctx.summary.highBpCount).toBe(2)
    expect(ctx.summary.lowBpCount).toBe(1)
    expect(ctx.summary.flaggedCount).toBe(3)
    const summaryFact = ctx.facts.find(fact => fact.factId === 'BP-SUMMARY')
    expect(summaryFact?.summaryEn).toContain('high BP flagged 2, low BP flagged 1')
    expect(summaryFact?.summaryZh).toContain('偏高標記 2 筆、偏低標記 1 筆')
    expect(summaryFact?.metadata).toMatchObject({ highBpCount: 2, lowBpCount: 1, flaggedCount: 3 })
  })
})
