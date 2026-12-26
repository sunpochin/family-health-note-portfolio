/*
檔案用途：將既有的血壓統計、醫療軌跡與就診前規則摘要，組裝成帶事實編號（factId）與安全護欄的結構化 JSON 脈絡（grounded-care-context.v1）。
所在層：src/lib；純函式資料轉換與契約輸出層，不發起任何網路或 LLM 請求。
主要關聯：recordReport.ts（共用 buildRecordReportModel、標準解析與去識別化規則）、preVisitBrief.ts（沿用 PRE_VISIT_FORBIDDEN_PHRASES 契約）、ReportExportActions.tsx（複製 JSON 匯出入口）。
*/
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import { evaluateReading, type BpRecord } from '../types/database'
import type { LocalizedText } from './i18n'
import { countHighBpAlerts, countLowBpAlerts, sessionFromMeasuredAt, SESSION_LABELS } from './dashboardStats'
import { TRAJECTORY_DIRECTION_LABELS, type TrajectoryEvent } from './medicalTrajectory'
import type { PreVisitSourceStatuses } from './preVisitSources'
import { PRE_VISIT_FORBIDDEN_PHRASES, type PreVisitBriefItem, type PreVisitBriefRuleId } from './preVisitBrief'
import { careTimelineEventText, visitKindText } from './careTimeline'
import { REMINDER_TYPE_META } from './careDueReminders'
import { resolveMedicationCategory } from './medication/medicationAtcCategories'
import { medicationSlotText } from './medication/medicationSchedule'
import {
  bpStandardsUsed,
  buildRecordReportModel,
  describeBpStandard,
  REPORT_TIMEZONE,
  reportWindow,
  type ReportExportContext,
  type TrajectoryReportSection,
} from './recordReport'

dayjs.extend(utc)
dayjs.extend(timezone)

export const GROUNDED_AI_CONTEXT_SCHEMA_VERSION = 'grounded-care-context.v1'

export interface GroundedFact {
  factId: string
  category: 'bp_summary' | 'bp_reading' | 'trajectory' | 'pre_visit_brief'
  occurredAt: string | null
  summaryEn: string
  summaryZh: string
  sourceRuleId?: PreVisitBriefRuleId
  metadata?: Record<string, string | number | boolean | null>
}

export interface GroundedPreVisitItem {
  factId: string
  ruleId: PreVisitBriefRuleId
  priority: number
  occurredAt: string
  observation: LocalizedText
  question: LocalizedText | null
}

export interface GroundedAiContext {
  schemaVersion: typeof GROUNDED_AI_CONTEXT_SCHEMA_VERSION
  privacy: {
    displayNameIncluded: false
    containsPerReadingHealthValues: true
    patientIdIncluded: false
  }
  period: {
    selectedDays: number
    windowStart: string
    windowEnd: string
    timezone: string
    generatedAt: string
    dataStatus: 'live' | 'offline_cache'
    cacheUpdatedAt: string | null
  }
  interpretationStandards: Array<{ en: string; zh: string }>
  summary: {
    recordCount: number
    daysWithRecords: number
    highBpCount: number
    lowBpCount: number
    pulseWarningCount: number
    flaggedCount: number
    missingPulseCount: number
    avgSystolic: number | null
    avgDiastolic: number | null
    avgPulse: number | null
  }
  facts: GroundedFact[]
  preVisitBriefItems: GroundedPreVisitItem[]
  unavailableSources: Array<keyof PreVisitSourceStatuses>
  guardrails: {
    nonDiagnosticOnly: true
    noMedicationAdjustmentAdvice: true
    humanReviewRequired: true
    citationRequired: true
    forbiddenPhrases: typeof PRE_VISIT_FORBIDDEN_PHRASES
  }
}

function buildTrajectoryFact(event: TrajectoryEvent, index: number): GroundedFact {
  const factId = `TRAJ-${index + 1}`
  const date = dayjs(event.occurredAt).tz(REPORT_TIMEZONE).format('YYYY-MM-DD')

  if (event.kind === 'medication_change') {
    const direction = TRAJECTORY_DIRECTION_LABELS[event.direction]
    const category = resolveMedicationCategory(event.medication.atc_code)
    const medNameEn = event.medication.brand_name
    const medNameZh = event.medication.brand_name_zh || event.medication.brand_name
    const slot = event.scheduleSlot ? medicationSlotText(event.scheduleSlot) : null
    const doseText = event.doseAmount != null && event.doseCount != null ? `${event.doseAmount} x ${event.doseCount}` : null
    return {
      factId,
      category: 'trajectory',
      occurredAt: event.occurredAt,
      summaryEn: `${date}: ${direction.en} — ${medNameEn}${doseText ? ` (${doseText})` : ''}`,
      summaryZh: `${date}：${direction.zh} — ${medNameZh}${doseText ? ` (${doseText})` : ''}`,
      metadata: {
        kind: event.kind,
        direction: event.direction,
        medicationGroup: event.medicationGroup,
        categoryEn: category?.en ?? null,
        categoryZh: category?.zh ?? null,
        scheduleSlot: slot?.en ?? null,
        asNeeded: event.asNeeded,
        reason: event.reason,
      },
    }
  }

  if (event.kind === 'due_reminder') {
    const label = REMINDER_TYPE_META[event.reminderType].label
    return {
      factId,
      category: 'trajectory',
      occurredAt: event.occurredAt,
      summaryEn: `${date}: Overdue reminder (${label.en}, ${event.daysOverdue} day(s) overdue)`,
      summaryZh: `${date}：逾期提醒（${label.zh}，逾期 ${event.daysOverdue} 天）`,
      metadata: {
        kind: event.kind,
        reminderType: event.reminderType,
        daysOverdue: event.daysOverdue,
      },
    }
  }

  // 沿用 recordReport.ts 與 ADR-009 的去識別化邊界：不匯出 visit_institution，避免院所＋精確日期成為再識別向量。
  const kindLabel = careTimelineEventText[event.kind]
  const sourceEntry = event.kind === 'health_visit' ? event.sourceEntry : undefined
  const visitKind = sourceEntry?.visit_kind ? visitKindText[sourceEntry.visit_kind] : null
  const detailsSuffix = event.details ? ` - ${event.details}` : ''
  return {
    factId,
    category: 'trajectory',
    occurredAt: event.occurredAt,
    summaryEn: `${date}: ${kindLabel.en} — ${event.title}${detailsSuffix}`,
    summaryZh: `${date}：${kindLabel.zh} — ${event.title}${detailsSuffix}`,
    metadata: {
      kind: event.kind,
      visitDepartment: sourceEntry?.visit_department ?? null,
      visitKind: visitKind?.en ?? null,
      reassessOn: event.reassessOn,
    },
  }
}

/**
 * 將血壓紀錄、醫療軌跡與就診前摘要轉為具 factId 與 SaMD 安全約束的確定性 JSON 脈絡。
 * 不包含顯示姓名、patientId 或就診院所，供下游 LLM 僅依事實編號引用，禁止診斷或建議調藥。
 */
export function buildGroundedAiContext(
  records: BpRecord[],
  context: ReportExportContext,
  trajectory?: TrajectoryReportSection,
  preVisitBrief?: PreVisitBriefItem[],
): GroundedAiContext {
  const model = buildRecordReportModel(records, context.standardResolver)
  const generatedAt = (context.generatedAt ?? dayjs()).tz(REPORT_TIMEZONE)
  const window = reportWindow(context.selectedDays, generatedAt)
  // 共用 dashboardStats 的單一方向彙總 helper，確保個別化標準的 off-target／below-target 同步計入 AI Context 統計。
  const highBpCount = countHighBpAlerts(model.summary.alertCounts)
  const lowBpCount = countLowBpAlerts(model.summary.alertCounts)

  const summaryFact: GroundedFact = {
    factId: 'BP-SUMMARY',
    category: 'bp_summary',
    occurredAt: model.endAt,
    summaryEn:
      model.summary.recordCount === 0
        ? `0 blood pressure readings recorded in the ${context.selectedDays}-day window.`
        : `${model.summary.recordCount} readings across ${model.daysWithRecords}/${Math.max(1, context.selectedDays)} days; avg ${model.summary.avgSystolic}/${model.summary.avgDiastolic} mmHg; high BP flagged ${highBpCount}, low BP flagged ${lowBpCount}.`,
    summaryZh:
      model.summary.recordCount === 0
        ? `近 ${context.selectedDays} 天共 0 筆血壓紀錄。`
        : `近 ${context.selectedDays} 天共 ${model.summary.recordCount} 筆（涵蓋 ${model.daysWithRecords}/${Math.max(1, context.selectedDays)} 天），平均 ${model.summary.avgSystolic}/${model.summary.avgDiastolic} mmHg；偏高標記 ${highBpCount} 筆、偏低標記 ${lowBpCount} 筆。`,
    metadata: {
      recordCount: model.summary.recordCount,
      daysWithRecords: model.daysWithRecords,
      selectedDays: context.selectedDays,
      avgSystolic: model.summary.avgSystolic,
      avgDiastolic: model.summary.avgDiastolic,
      avgPulse: model.summary.avgPulse,
      highBpCount,
      lowBpCount,
      pulseWarningCount: model.summary.pulseWarningCount,
      flaggedCount: model.flaggedCount,
    },
  }

  const readingFacts: GroundedFact[] = model.chronological.map((record, index) => {
    const resolvedStandard = context.standardResolver(record.measured_at)
    const evaluation = evaluateReading(record.systolic, record.diastolic, record.pulse, resolvedStandard.standard)
    const session = SESSION_LABELS[sessionFromMeasuredAt(record.measured_at)]
    const standardLabel = describeBpStandard(resolvedStandard)
    const localTime = dayjs(record.measured_at).tz(REPORT_TIMEZONE).format('YYYY-MM-DD HH:mm:ss')
    const pulseText = record.pulse == null ? 'pulse —' : `pulse ${record.pulse} bpm`
    return {
      factId: `BP-${index + 1}`,
      category: 'bp_reading',
      occurredAt: record.measured_at,
      summaryEn: `${localTime}: ${record.systolic}/${record.diastolic} mmHg, ${pulseText} (${session.en}, ${evaluation.labels.en})`,
      summaryZh: `${localTime}：${record.systolic}/${record.diastolic} mmHg，${record.pulse == null ? '無心跳' : `心跳 ${record.pulse} bpm`}（${session.zh}，${evaluation.labels.zh}）`,
      metadata: {
        systolic: record.systolic,
        diastolic: record.diastolic,
        pulse: record.pulse,
        alertLevel: evaluation.level,
        standardEn: standardLabel.en,
        standardZh: standardLabel.zh,
        source: record.source,
      },
    }
  })

  const trajectoryFacts: GroundedFact[] = (trajectory?.events ?? []).map((event, index) => buildTrajectoryFact(event, index))

  // 為每筆就診前規則項目配置確定性 factId，讓 preVisitBriefItems 與 facts 形成 1:1 可追溯引用。
  const briefItems: GroundedPreVisitItem[] = (preVisitBrief ?? []).map((item, index) => ({
    factId: `BRIEF-${item.ruleId}-${index + 1}`,
    ruleId: item.ruleId,
    priority: item.priority,
    occurredAt: item.occurredAt,
    observation: item.observation,
    question: item.question,
  }))

  const briefFacts: GroundedFact[] = briefItems.map(item => ({
    factId: item.factId,
    category: 'pre_visit_brief',
    occurredAt: item.occurredAt,
    sourceRuleId: item.ruleId,
    summaryEn: item.question ? `${item.observation.en} | ${item.question.en}` : item.observation.en,
    summaryZh: item.question ? `${item.observation.zh}｜${item.question.zh}` : item.observation.zh,
    metadata: {
      priority: item.priority,
      hasQuestion: item.question !== null,
    },
  }))

  // 明確列出不可用來源，防止下游模型把「讀取失敗／離線」誤解為「這段期間沒有異動」。
  const unavailableSources: Array<keyof PreVisitSourceStatuses> = trajectory
    ? (Object.keys(trajectory.sourceStatus) as Array<keyof PreVisitSourceStatuses>).filter(
        key => trajectory.sourceStatus[key] === 'unavailable',
      )
    : []

  return {
    schemaVersion: GROUNDED_AI_CONTEXT_SCHEMA_VERSION,
    privacy: {
      displayNameIncluded: false,
      containsPerReadingHealthValues: true,
      patientIdIncluded: false,
    },
    period: {
      selectedDays: context.selectedDays,
      windowStart: window.start.format('YYYY-MM-DD HH:mm:ss'),
      windowEnd: window.end.format('YYYY-MM-DD HH:mm:ss'),
      timezone: REPORT_TIMEZONE,
      generatedAt: generatedAt.format('YYYY-MM-DD HH:mm:ss'),
      dataStatus: context.isOfflineData ? 'offline_cache' : 'live',
      cacheUpdatedAt: context.isOfflineData ? (context.cacheUpdatedAt ?? null) : null,
    },
    interpretationStandards: bpStandardsUsed(model.chronological, context.standardResolver).map(label => ({
      en: label.en,
      zh: label.zh,
    })),
    summary: {
      recordCount: model.summary.recordCount,
      daysWithRecords: model.daysWithRecords,
      highBpCount,
      lowBpCount,
      pulseWarningCount: model.summary.pulseWarningCount,
      flaggedCount: model.flaggedCount,
      missingPulseCount: model.missingPulseCount,
      avgSystolic: model.summary.avgSystolic,
      avgDiastolic: model.summary.avgDiastolic,
      avgPulse: model.summary.avgPulse,
    },
    facts: [summaryFact, ...readingFacts, ...trajectoryFacts, ...briefFacts],
    preVisitBriefItems: briefItems,
    unavailableSources,
    guardrails: {
      nonDiagnosticOnly: true,
      noMedicationAdjustmentAdvice: true,
      humanReviewRequired: true,
      citationRequired: true,
      forbiddenPhrases: PRE_VISIT_FORBIDDEN_PHRASES,
    },
  }
}

export function buildGroundedAiContextJson(
  records: BpRecord[],
  context: ReportExportContext,
  trajectory?: TrajectoryReportSection,
  preVisitBrief?: PreVisitBriefItem[],
): string {
  return JSON.stringify(buildGroundedAiContext(records, context, trajectory, preVisitBrief), null, 2)
}
