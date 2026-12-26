/*
檔案用途：驗證個人 28 照護日血壓基準線時序觀察引擎（#1480 Track A，ADR-014 決策三）的 04:00 日界線、
        < 14 筆強制棄權、Leave-Latest-Out 多變量 Z-score、pulse 缺值退化、跨病人隔離與三語禁語／固定結尾契約。
所在層：tests/unit 單元測試層。
主要關聯：src/lib/personalBpBaseline.ts、src/lib/careDay.ts、src/lib/preVisitBrief.ts（PRE_VISIT_FORBIDDEN_PHRASES）。
*/
import { describe, expect, test } from 'bun:test'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import {
  evaluatePersonalBpBaseline,
  MIN_PERSONAL_BP_BASELINE_READINGS,
  PERSONAL_BP_BASELINE_OFFSET_SD_THRESHOLD,
  PERSONAL_BP_BASELINE_REQUIRED_SUFFIX,
  PERSONAL_BP_BASELINE_STD_FLOOR,
  PERSONAL_BP_BASELINE_TONE,
  PERSONAL_BP_BASELINE_TRIGGERS_NOTIFIER,
  PERSONAL_BP_BASELINE_WINDOW_DAYS,
} from '../../src/lib/personalBpBaseline'
import { PRE_VISIT_FORBIDDEN_PHRASES } from '../../src/lib/preVisitBrief'
import type { BpRecord } from '../../src/types/database'
import type { PatientId } from '../../src/types/ids'

dayjs.extend(utc)
dayjs.extend(timezone)

const PATIENT_A = '00000000-0000-4000-8000-0000000000a1' as PatientId
const PATIENT_B = '00000000-0000-4000-8000-0000000000b2' as PatientId

function makeBpRecord(index: number, overrides: Partial<BpRecord> = {}): BpRecord {
  return {
    id: `bp-${String(index).padStart(3, '0')}`,
    patient_id: PATIENT_A,
    systolic: 120 + (index % 4),
    diastolic: 76 + (index % 3),
    pulse: 68 + (index % 4),
    measured_at: dayjs.tz('2026-12-05 08:30:00', 'Asia/Taipei').add(index, 'day').toISOString(),
    created_at: dayjs.tz('2026-12-05 08:30:00', 'Asia/Taipei').add(index, 'day').toISOString(),
    recorded_by: 'caregiver@example.com',
    source: 'manual_web',
    ...overrides,
  }
}

function assertNonSaMdPhrasingAndParity(observation: { zh: string; id: string; en: string }) {
  for (const locale of ['zh', 'id', 'en'] as const) {
    const text = observation[locale]
    expect(text.endsWith(PERSONAL_BP_BASELINE_REQUIRED_SUFFIX[locale])).toBe(true)
    const lower = text.toLowerCase()
    for (const forbidden of PRE_VISIT_FORBIDDEN_PHRASES[locale]) {
      expect(lower.includes(forbidden.toLowerCase())).toBe(false)
    }
  }

  // 三語數值集合必須一對一對齊，避免某一語漏印筆數、天數或標準差倍數。
  const extractNumbers = (value: string) => (value.match(/\d+(?:\.\d+)?/g) ?? []).sort()
  expect(extractNumbers(observation.zh)).toEqual(extractNumbers(observation.id))
  expect(extractNumbers(observation.zh)).toEqual(extractNumbers(observation.en))
}

describe('personalBpBaseline pure engine (#1480 Track A)', () => {
  const referenceAt = dayjs.tz('2026-12-26 10:00:00', 'Asia/Taipei')

  test('exports ADR-014 frozen constants', () => {
    expect(PERSONAL_BP_BASELINE_WINDOW_DAYS).toBe(28)
    expect(MIN_PERSONAL_BP_BASELINE_READINGS).toBe(14)
    expect(PERSONAL_BP_BASELINE_STD_FLOOR).toBe(1.0)
    expect(PERSONAL_BP_BASELINE_OFFSET_SD_THRESHOLD).toBe(2.0)
    expect(PERSONAL_BP_BASELINE_TONE).toBe('ok')
    expect(PERSONAL_BP_BASELINE_TRIGGERS_NOTIFIER).toBe(false)
  })

  test('abstains with insufficient_baseline when 28 care days contain fewer than 14 valid readings', () => {
    const thirteenRecords = Array.from({ length: 13 }, (_, idx) => makeBpRecord(idx))
    const result = evaluatePersonalBpBaseline(PATIENT_A, thirteenRecords, referenceAt)

    expect(result.status).toBe('insufficient_baseline')
    expect(result.tone).toBe('ok')
    expect(result.triggersNotifier).toBe(false)
    expect(result.dueToday).toBe(false)
    expect(result.validReadingCount28d).toBe(13)
    expect(result.requiredReadingCount).toBe(14)
    expect(result.baselineStats).toBeNull()
    expect(result.latestOffset).toBeNull()
    assertNonSaMdPhrasingAndParity(result.observation)
  })

  test('aligns strictly to 04:00 Asia/Taipei half-open care-day window [start, end)', () => {
    // 基準時間 2026-12-26 10:00（照護日 2026-12-26），28 照護日視窗為：
    // [2026-11-29 04:00:00+08:00, 2026-12-27 04:00:00+08:00)
    const beforeStart = makeBpRecord(0, {
      id: 'before-0400',
      measured_at: dayjs.tz('2026-11-29 03:59:59', 'Asia/Taipei').toISOString(),
    })
    const exactStart = makeBpRecord(1, {
      id: 'at-0400',
      measured_at: dayjs.tz('2026-11-29 04:00:00', 'Asia/Taipei').toISOString(),
    })
    const lateNightIncluded = makeBpRecord(2, {
      id: 'late-night-next-calendar-day',
      measured_at: dayjs.tz('2026-12-27 03:59:00', 'Asia/Taipei').toISOString(),
    })
    const exactEndExcluded = makeBpRecord(3, {
      id: 'at-end-0400',
      measured_at: dayjs.tz('2026-12-27 04:00:00', 'Asia/Taipei').toISOString(),
    })
    const middleRecords = Array.from({ length: 11 }, (_, idx) =>
      makeBpRecord(idx + 4, {
        id: `mid-${idx}`,
        measured_at: dayjs.tz('2026-12-01 09:00:00', 'Asia/Taipei').add(idx, 'day').toISOString(),
      }),
    )

    // 總共傳入 15 筆，但 beforeStart（03:59:59 屬 11-28 照護日）與 exactEndExcluded（隔日 04:00）被排除，只剩 13 筆 -> 棄權！
    const res13 = evaluatePersonalBpBaseline(
      PATIENT_A,
      [beforeStart, exactStart, ...middleRecords, lateNightIncluded, exactEndExcluded],
      referenceAt,
    )
    expect(res13.validReadingCount28d).toBe(13)
    expect(res13.status).toBe('insufficient_baseline')

    // 再補 1 筆視窗內有效紀錄達 14 筆，立即跨過門檻進入觀察計算。
    const extraInWindow = makeBpRecord(99, {
      id: 'mid-extra',
      measured_at: dayjs.tz('2026-12-20 02:30:00', 'Asia/Taipei').toISOString(),
    })
    const res14 = evaluatePersonalBpBaseline(
      PATIENT_A,
      [beforeStart, exactStart, ...middleRecords, extraInWindow, lateNightIncluded, exactEndExcluded],
      referenceAt,
    )
    expect(res14.validReadingCount28d).toBe(14)
    expect(res14.status).not.toBe('insufficient_baseline')
  })

  test('isolates patient_id and rejects physiologically invalid rows without clamping', () => {
    const ownValid = Array.from({ length: 13 }, (_, idx) => makeBpRecord(idx))
    const foreignRecords = Array.from({ length: 10 }, (_, idx) =>
      makeBpRecord(idx + 20, { id: `foreign-${idx}`, patient_id: PATIENT_B }),
    )
    const invertedInvalid = makeBpRecord(50, { id: 'inv', systolic: 80, diastolic: 120 })
    const outOfRangeInvalid = makeBpRecord(51, { id: 'oor', systolic: 340, diastolic: 85 })

    const result = evaluatePersonalBpBaseline(
      PATIENT_A,
      [...ownValid, ...foreignRecords, invertedInvalid, outOfRangeInvalid],
      referenceAt,
    )
    expect(result.patientId).toBe(PATIENT_A)
    expect(result.validReadingCount28d).toBe(13)
    expect(result.status).toBe('insufficient_baseline')
  })

  test('detects within_baseline on flat series using STD_FLOOR=1.0 without division-by-zero blowup', () => {
    // 14 筆完全恆定 120/78、心跳 70，標準差下限 1.0 保護使最新一筆 121/78 維持平穩（compositeZ < 2.0）。
    const flatHistory = Array.from({ length: 13 }, (_, idx) =>
      makeBpRecord(idx, { systolic: 120, diastolic: 78, pulse: 70 }),
    )
    const slightStep = makeBpRecord(14, { systolic: 121, diastolic: 78, pulse: 70 })
    const result = evaluatePersonalBpBaseline(PATIENT_A, [...flatHistory, slightStep], referenceAt)

    expect(result.status).toBe('within_baseline')
    expect(result.tone).toBe('ok')
    expect(result.triggersNotifier).toBe(false)
    expect(result.baselineStats?.stdSystolic).toBe(1.0)
    expect(result.latestOffset?.dimensionsUsed).toBe(4)
    expect(result.latestOffset?.multivariateCompositeZ).toBeLessThan(2.0)
    assertNonSaMdPhrasingAndParity(result.observation)
  })

  test('detects observed_offset via leave-latest-out baseline without self-contaminating baseline mean', () => {
    const history = Array.from({ length: 19 }, (_, idx) =>
      makeBpRecord(idx, {
        systolic: 118 + (idx % 3),
        diastolic: 74 + (idx % 3),
        pulse: 68 + (idx % 3),
      }),
    )
    const latestShifted = makeBpRecord(20, {
      systolic: 152,
      diastolic: 94,
      pulse: 88,
      measured_at: dayjs.tz('2026-12-26 08:00:00', 'Asia/Taipei').toISOString(),
    })

    const result = evaluatePersonalBpBaseline(PATIENT_A, [...history, latestShifted], referenceAt)

    expect(result.status).toBe('observed_offset')
    expect(result.tone).toBe('ok')
    expect(result.triggersNotifier).toBe(false)
    expect(result.baselineStats?.cohortCount).toBe(19)
    // 基準均值僅由前 19 筆（118..120）決定，不會被最新 152 拉高。
    expect(result.baselineStats?.meanSystolic).toBeLessThan(121)
    expect(result.latestOffset?.multivariateCompositeZ).toBeGreaterThanOrEqual(2.0)
    assertNonSaMdPhrasingAndParity(result.observation)
  })

  test('gracefully degrades to 3-dimension composite Z when pulse is null on legacy records', () => {
    const historyNoPulse = Array.from({ length: 15 }, (_, idx) =>
      makeBpRecord(idx, { pulse: null }),
    )
    const latestNoPulse = makeBpRecord(16, {
      systolic: 146,
      diastolic: 92,
      pulse: null,
      measured_at: dayjs.tz('2026-12-26 07:30:00', 'Asia/Taipei').toISOString(),
    })

    const result = evaluatePersonalBpBaseline(PATIENT_A, [...historyNoPulse, latestNoPulse], referenceAt)

    expect(result.status).toBe('observed_offset')
    expect(result.baselineStats?.meanPulse).toBeNull()
    expect(result.latestOffset?.pulse).toBeNull()
    expect(result.latestOffset?.zPulse).toBeNull()
    expect(result.latestOffset?.dimensionsUsed).toBe(3)
    expect(result.observation.zh).not.toContain('null')
    expect(result.observation.id).not.toContain('null')
    expect(result.observation.en).not.toContain('null')
    assertNonSaMdPhrasingAndParity(result.observation)
  })
})
