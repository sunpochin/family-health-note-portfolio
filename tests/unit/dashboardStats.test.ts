/*
檔案用途：驗證血壓 Dashboard 統計、夜間時段與 04:00 照護日分組。
所在層：tests/unit 單元測試層；以純函式輸入固定量測資料。
主要關聯：對應 src/lib/dashboardStats.ts 與 src/lib/careDay.ts 的統計規則。
*/
import { describe, expect, test } from 'bun:test'
import {
  alertMarkerColor,
  countHighBpAlerts,
  countLowBpAlerts,
  isLowBpAlertLevel,
  sessionFromMeasuredAt,
  SESSION_LABELS,
  summarizeBpRecords,
  summarizeTodayCare,
} from '../../src/lib/dashboardStats'
import { GENERAL_ADULT_RESOLVER, makeBpStandardResolver } from '../../src/lib/bpStandards'
import type { BpRecord } from '../../src/types/database'

function record(overrides: Partial<BpRecord>): BpRecord {
  return {
    id: crypto.randomUUID(),
    systolic: 110,
    diastolic: 70,
    pulse: 70,
    measured_at: '2026-07-03T10:00:00.000Z',
    source: 'manual_web',
    subject: 'nenek',
    recorded_by: 'caregiver@example.com',
    created_at: '2026-07-03T10:01:00.000Z',
    ...overrides,
  }
}

describe('sessionFromMeasuredAt', () => {
  test('uses Asia/Taipei time before assigning night checkpoints', () => {
    expect(sessionFromMeasuredAt('2026-07-03T10:05:00.000Z')).toBe('malam1')
    expect(sessionFromMeasuredAt('2026-07-03T12:05:00.000Z')).toBe('malam2')
    expect(sessionFromMeasuredAt('2026-07-03T14:05:00.000Z')).toBe('malam3')
  })

  test('keeps malam3 for statistics without exposing the removed UI label', () => {
    expect(SESSION_LABELS.malam3).toMatchObject({ id: '', zh: '', en: '' })
  })
})

describe('summarizeBpRecords', () => {
  test('counts low nighttime readings separately from high alerts', () => {
    const summary = summarizeBpRecords([
      record({ systolic: 85, diastolic: 48, measured_at: '2026-07-03T10:05:00.000Z' }),
      record({ systolic: 150, diastolic: 82, measured_at: '2026-07-03T01:05:00.000Z' }),
      record({ systolic: 118, diastolic: 68, pulse: null, measured_at: '2026-07-03T04:05:00.000Z' }),
    ], GENERAL_ADULT_RESOLVER)

    expect(summary.recordCount).toBe(3)
    expect(summary.avgSystolic).toBe(118)
    expect(summary.avgDiastolic).toBe(66)
    expect(summary.avgPulse).toBe(70)
    expect(summary.alertCounts['danger-low']).toBe(1)
    expect(summary.alertCounts.warning).toBe(1)
    expect(summary.sessionCounts.malam1).toBe(1)
    expect(summary.nightLowCount).toBe(1)
  })

  test('counts pulse warnings separately from high blood-pressure records', () => {
    const summary = summarizeBpRecords([
      record({ systolic: 110, diastolic: 70, pulse: 121 }),
    ], GENERAL_ADULT_RESOLVER)

    // 醫師摘要若把心跳提示算進偏高血壓，會把兩種不同的觀察混成同一個結論。
    expect(summary.alertCounts.normal).toBe(1)
    expect(summary.alertCounts.warning).toBe(0)
    expect(summary.pulseWarningCount).toBe(1)
  })

  test('includes off-target and below-target in canonical high/low helpers and nightLowCount', () => {
    const postOpResolver = makeBpStandardResolver([{
      id: 'i-post-op',
      templateKey: 'post_op_strict',
      customBounds: null,
      prescribedNote: null,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      effectiveTo: null,
    }])
    const elderlyResolver = makeBpStandardResolver([{
      id: 'i-elderly',
      templateKey: 'elderly_relaxed',
      customBounds: null,
      prescribedNote: null,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      effectiveTo: null,
    }])
    const customResolver = makeBpStandardResolver([{
      id: 'i-custom',
      templateKey: 'custom',
      customBounds: { systolicMin: 110, systolicMax: 125, diastolicMin: 60, diastolicMax: 78 },
      prescribedNote: null,
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      effectiveTo: null,
    }])

    // post_op_strict：125/70 為 off-target，105/70（晚間 18:05）為 below-target。
    const postOpSummary = summarizeBpRecords([
      record({ systolic: 125, diastolic: 70, measured_at: '2026-07-03T01:05:00.000Z' }),
      record({ systolic: 105, diastolic: 70, measured_at: '2026-07-03T10:05:00.000Z' }),
    ], postOpResolver)
    expect(postOpSummary.alertCounts['off-target']).toBe(1)
    expect(postOpSummary.alertCounts['below-target']).toBe(1)
    expect(countHighBpAlerts(postOpSummary.alertCounts)).toBe(1)
    expect(countLowBpAlerts(postOpSummary.alertCounts)).toBe(1)
    expect(postOpSummary.nightLowCount).toBe(1)

    // elderly_relaxed：135/75 為正常，115/70（晚間 20:05）為 below-target。
    const elderlySummary = summarizeBpRecords([
      record({ systolic: 135, diastolic: 75, measured_at: '2026-07-03T01:05:00.000Z' }),
      record({ systolic: 115, diastolic: 70, measured_at: '2026-07-03T12:05:00.000Z' }),
    ], elderlyResolver)
    expect(elderlySummary.alertCounts.normal).toBe(1)
    expect(elderlySummary.alertCounts['below-target']).toBe(1)
    expect(countHighBpAlerts(elderlySummary.alertCounts)).toBe(0)
    expect(countLowBpAlerts(elderlySummary.alertCounts)).toBe(1)
    expect(elderlySummary.nightLowCount).toBe(1)

    // custom：128/70 超出上限為 off-target，108/70（白天）低於下限為 below-target（不計夜間）。
    const customSummary = summarizeBpRecords([
      record({ systolic: 128, diastolic: 70, measured_at: '2026-07-03T01:05:00.000Z' }),
      record({ systolic: 108, diastolic: 70, measured_at: '2026-07-03T04:05:00.000Z' }),
    ], customResolver)
    expect(countHighBpAlerts(customSummary.alertCounts)).toBe(1)
    expect(countLowBpAlerts(customSummary.alertCounts)).toBe(1)
    expect(customSummary.nightLowCount).toBe(0)

    expect(isLowBpAlertLevel('warning-low')).toBe(true)
    expect(isLowBpAlertLevel('danger-low')).toBe(true)
    expect(isLowBpAlertLevel('below-target')).toBe(true)
    expect(isLowBpAlertLevel('off-target')).toBe(false)
    expect(isLowBpAlertLevel('normal')).toBe(false)
  })
})

describe('alertMarkerColor', () => {
  test('keeps chart markers aligned with the canonical alert categories', () => {
    expect(alertMarkerColor('normal')).toBe('#10b981')
    expect(alertMarkerColor('warning')).toBe('#f97316')
    expect(alertMarkerColor('warning-low')).toBe('#f97316')
    expect(alertMarkerColor('danger')).toBe('#ef4444')
    expect(alertMarkerColor('danger-low')).toBe('#ef4444')
  })
})

describe('summarizeTodayCare', () => {
  test('uses 04:00 care dates and keeps the latest reading for each night checkpoint', () => {
    const summary = summarizeTodayCare([
      record({ id: 'older-18', systolic: 88, diastolic: 52, measured_at: '2026-07-14T09:10:00.000Z' }),
      record({ id: 'latest-18', systolic: 90, diastolic: 55, measured_at: '2026-07-14T10:10:00.000Z' }),
      record({ id: '20', systolic: 112, diastolic: 70, measured_at: '2026-07-14T12:10:00.000Z' }),
      // 台北 00:10 仍屬前一個照護日，應和前晚夜間量測留在同一份交接摘要。
      record({ id: 'tomorrow', systolic: 120, diastolic: 72, measured_at: '2026-07-14T16:10:00.000Z' }),
    ], '2026-07-14')

    expect(summary.recordCount).toBe(4)
    expect(summary.latest?.id).toBe('tomorrow')
    expect(summary.checkpoints.malam1?.id).toBe('latest-18')
    expect(summary.checkpoints.malam2?.id).toBe('20')
    expect(summary.checkpoints.malam3?.id).toBe('tomorrow')
  })
})
