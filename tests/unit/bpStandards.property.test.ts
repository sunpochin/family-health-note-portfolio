/*
檔案用途：以 fast-check 性質測試驗證血壓判讀引擎與生效區間解析的核心不變量（完備性、高／低壓雙側單調性、
         R1 hard floor 不可降級、自訂門檻合法範圍守衛、生效區間 [from, to) 唯一性與歷史不重判）。
所在層：tests/unit；純函式與規則層測試，不修改正式程式碼、不連網或觸碰資料庫。
主要關聯：src/types/database/bloodPressure.ts、src/types/database/bpStandard.ts、src/lib/bpStandards.ts、
         tests/unit/bpStandardTemplates.test.ts、tests/unit/bpStandards.test.ts。
*/
import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import {
  BP_HARD_FLOOR,
  CKD_DIABETES_STANDARD,
  CUSTOM_ALLOWED_BOUNDS,
  ELDERLY_RELAXED_STANDARD,
  GENERAL_ADULT_STANDARD,
  POST_OP_STRICT_STANDARD,
  alertLevelSeverity,
  assertCustomBounds,
  createCustomStandard,
  evaluateBp,
  evaluateReading,
  getAlertLevel,
  resolveBpStandard,
  targetSystolicBand,
  type AlertLevel,
  type BpCustomBounds,
  type BpStandard,
} from '../../src/types/database/bloodPressure'
import {
  makeBpStandardResolver,
  resolveStandardAt,
  type BpStandardInterval,
} from '../../src/lib/bpStandards'

// 固定 seed 讓 CI 每次重跑路徑一致、不產生隨機 flake；失敗時 fast-check 會印出對應 seed 與 shrunk counterexample。
const SEED = 20260419

const VALID_ALERT_LEVELS: ReadonlySet<AlertLevel> = new Set([
  'normal',
  'warning',
  'danger',
  'warning-low',
  'danger-low',
  'off-target',
  'below-target',
])

const PRESET_STANDARDS: ReadonlyArray<{
  name: string
  standard: BpStandard
  highSideMin: { sys: number; dia: number }
  lowSideMax: { sys: number; dia: number }
}> = [
  {
    name: 'general_adult',
    standard: GENERAL_ADULT_STANDARD,
    // general_adult 在 100/55 以上無低血壓規則命中（danger_low <90/50、warning_low 90–99/50–54），可安全驗證高壓側單調性。
    highSideMin: { sys: 100, dia: 55 },
    lowSideMax: { sys: 129, dia: 79 },
  },
  {
    name: 'post_op_strict',
    standard: POST_OP_STRICT_STANDARD,
    highSideMin: { sys: 110, dia: 60 },
    lowSideMax: { sys: 120, dia: 79 },
  },
  {
    name: 'elderly_relaxed',
    standard: ELDERLY_RELAXED_STANDARD,
    highSideMin: { sys: 120, dia: 60 },
    lowSideMax: { sys: 139, dia: 84 },
  },
  {
    name: 'ckd_diabetes',
    standard: CKD_DIABETES_STANDARD,
    highSideMin: { sys: 110, dia: 60 },
    lowSideMax: { sys: 129, dia: 79 },
  },
]

const DUAL_AXIS_PRESETS: ReadonlyArray<BpStandard> = [
  POST_OP_STRICT_STANDARD,
  ELDERLY_RELAXED_STANDARD,
  CKD_DIABETES_STANDARD,
]

const systolicArb = fc.integer({ min: 40, max: 300 })
const diastolicArb = fc.integer({ min: 20, max: 200 })
const pulseArb = fc.oneof(
  fc.constant(null),
  fc.constant(undefined),
  fc.integer({ min: 20, max: 240 }),
)

// 產生落在 CUSTOM_ALLOWED_BOUNDS 內且滿足 min < max 的合法整數自訂目標帶（均勻抽樣所有區間寬度）。
const validCustomBoundsArb: fc.Arbitrary<BpCustomBounds> = fc
  .record({
    systolicMin: fc.integer({
      min: CUSTOM_ALLOWED_BOUNDS.systolicMin,
      max: CUSTOM_ALLOWED_BOUNDS.systolicMax - 1,
    }),
    diastolicMin: fc.integer({
      min: CUSTOM_ALLOWED_BOUNDS.diastolicMin,
      max: CUSTOM_ALLOWED_BOUNDS.diastolicMax - 1,
    }),
  })
  .chain(({ systolicMin, diastolicMin }) =>
    fc.record({
      systolicMin: fc.constant(systolicMin),
      systolicMax: fc.integer({
        min: systolicMin + 1,
        max: CUSTOM_ALLOWED_BOUNDS.systolicMax,
      }),
      diastolicMin: fc.constant(diastolicMin),
      diastolicMax: fc.integer({
        min: diastolicMin + 1,
        max: CUSTOM_ALLOWED_BOUNDS.diastolicMax,
      }),
    }),
  )

describe('血壓判讀引擎 fast-check 性質測試', () => {
  test('不變量 1（完備性）：所有預設與自訂標準對任意合法讀數皆回傳已定義等級且不拋錯', () => {
    // 為什麼絕不能打破：照護者或自動同步輸入任何生理整數範圍的讀數時，判讀引擎若回傳 undefined 或拋例外，
    // 會導致輸入頁或儀表板崩潰，甚至讓危急讀數靜默漏警。
    const standardArb = fc.oneof(
      fc.constantFrom(...PRESET_STANDARDS.map(item => item.standard)),
      validCustomBoundsArb.map(bounds => createCustomStandard(bounds)),
    )

    fc.assert(
      fc.property(systolicArb, diastolicArb, pulseArb, standardArb, (sys, dia, pulse, standard) => {
        const evaluation = evaluateReading(sys, dia, pulse, standard)
        const worstRule = evaluateBp(sys, dia, standard)

        expect(VALID_ALERT_LEVELS.has(evaluation.level)).toBe(true)
        expect(getAlertLevel(sys, dia, pulse, standard)).toBe(evaluation.level)
        expect(evaluation.bpRules.length).toBeGreaterThanOrEqual(1)
        expect(evaluation.bpRule.key).toBe(worstRule.key)
        expect(evaluation.standardKey).toBe(standard.key)
        expect(evaluation.pulseWarning).toBe(pulse != null && pulse > 120)
        expect(evaluation.labels.zh.length).toBeGreaterThan(0)
        expect(evaluation.labels.id.length).toBeGreaterThan(0)
        expect(evaluation.labels.en.length).toBeGreaterThan(0)
      }),
      { seed: SEED, numRuns: 300 },
    )
  })

  test('不變量 2（R1 Hard Floor）：極高危險 ≥180/120 與雙軸模板極低危險 <90/50 絕不被降級', () => {
    // 為什麼絕不能打破：≥180/120 與 <90/50 是危及生命的急症底線（R1），
    // 即使醫師設定寬鬆或自訂目標，也不能把急症讀數降級為正常或輕微警告；心跳 >120 亦不可將 danger 稀釋成 warning。
    const allStandardsArb = fc.oneof(
      fc.constantFrom(...PRESET_STANDARDS.map(item => item.standard)),
      validCustomBoundsArb.map(bounds => createCustomStandard(bounds)),
    )
    const dualAxisArb = fc.oneof(
      fc.constantFrom(...DUAL_AXIS_PRESETS),
      validCustomBoundsArb.map(bounds => createCustomStandard(bounds)),
    )

    // 高側 hard floor：所有標準（含 general_adult 與任意自訂標準）必為 danger。
    fc.assert(
      fc.property(
        fc.oneof(
          fc.record({ sys: fc.integer({ min: BP_HARD_FLOOR.dangerHighSystolic, max: 300 }), dia: diastolicArb }),
          fc.record({ sys: systolicArb, dia: fc.integer({ min: BP_HARD_FLOOR.dangerHighDiastolic, max: 200 }) }),
        ),
        pulseArb,
        allStandardsArb,
        ({ sys, dia }, pulse, standard) => {
          expect(getAlertLevel(sys, dia, pulse, standard)).toBe('danger')
        },
      ),
      { seed: SEED + 1, numRuns: 200 },
    )

    // 低側 hard floor：雙軸模板與自訂標準只要未命中高側 floor，必為 danger-low；
    // general_adult 在未觸及高側規則（<130/<80）時亦必為 danger-low。
    fc.assert(
      fc.property(
        fc.oneof(
          fc.record({
            sys: fc.integer({ min: 40, max: BP_HARD_FLOOR.dangerLowSystolic - 1 }),
            dia: fc.integer({ min: 20, max: BP_HARD_FLOOR.dangerHighDiastolic - 1 }),
          }),
          fc.record({
            sys: fc.integer({ min: 40, max: BP_HARD_FLOOR.dangerHighSystolic - 1 }),
            dia: fc.integer({ min: 20, max: BP_HARD_FLOOR.dangerLowDiastolic - 1 }),
          }),
        ),
        pulseArb,
        dualAxisArb,
        ({ sys, dia }, pulse, standard) => {
          expect(getAlertLevel(sys, dia, pulse, standard)).toBe('danger-low')
        },
      ),
      { seed: SEED + 2, numRuns: 200 },
    )

    fc.assert(
      fc.property(
        fc.oneof(
          fc.record({
            sys: fc.integer({ min: 40, max: BP_HARD_FLOOR.dangerLowSystolic - 1 }),
            dia: fc.integer({ min: 20, max: 79 }),
          }),
          fc.record({
            sys: fc.integer({ min: 40, max: 129 }),
            dia: fc.integer({ min: 20, max: BP_HARD_FLOOR.dangerLowDiastolic - 1 }),
          }),
        ),
        pulseArb,
        ({ sys, dia }, pulse) => {
          expect(getAlertLevel(sys, dia, pulse, GENERAL_ADULT_STANDARD)).toBe('danger-low')
        },
      ),
      { seed: SEED + 3, numRuns: 150 },
    )
  })

  test('不變量 3（高壓側單調性）：在目標／正常下界以上，收縮或舒張壓升高時嚴重度絕不下降', () => {
    // 為什麼絕不能打破：在進入高血壓區間後，若更高的血壓反而得到更低的嚴重度，
    // 會造成照護者與通知系統「155 警告、165 變安全」的臨床誤判（含所有預設與自訂標準）。
    const presetConfigArb = fc.constantFrom(...PRESET_STANDARDS).map(item => ({
      standard: item.standard,
      minSys: item.highSideMin.sys,
      minDia: item.highSideMin.dia,
    }))
    const customConfigArb = validCustomBoundsArb.map(bounds => ({
      standard: createCustomStandard(bounds),
      minSys: bounds.systolicMin,
      minDia: bounds.diastolicMin,
    }))

    fc.assert(
      fc.property(
        fc.oneof(presetConfigArb, customConfigArb),
        fc.integer({ min: 0, max: 180 }),
        fc.integer({ min: 0, max: 120 }),
        fc.integer({ min: 0, max: 140 }),
        fc.integer({ min: 0, max: 100 }),
        pulseArb,
        ({ standard, minSys, minDia }, dSys1, dSysDelta, dDia1, dDiaDelta, pulse) => {
          const sys1 = minSys + dSys1
          const sys2 = sys1 + dSysDelta
          const dia1 = minDia + dDia1
          const dia2 = dia1 + dDiaDelta

          const sev1 = alertLevelSeverity(getAlertLevel(sys1, dia1, pulse, standard))
          const sev2 = alertLevelSeverity(getAlertLevel(sys2, dia2, pulse, standard))
          expect(sev2).toBeGreaterThanOrEqual(sev1)
        },
      ),
      { seed: SEED + 4, numRuns: 300 },
    )
  })

  test('不變量 4（低壓側單調性）：在目標／正常上界以下，收縮或舒張壓降低時嚴重度絕不下降', () => {
    // 為什麼絕不能打破：長輩或術後病人血壓越掉越低代表休克與跌倒風險升高，
    // 低壓側必須保證「越低越嚴重或持平」，不能在跨過門檻時反轉成安全等級。
    const presetConfigArb = fc.constantFrom(...PRESET_STANDARDS).map(item => ({
      standard: item.standard,
      maxSys: item.lowSideMax.sys,
      maxDia: item.lowSideMax.dia,
    }))
    const customConfigArb = validCustomBoundsArb.map(bounds => ({
      standard: createCustomStandard(bounds),
      maxSys: bounds.systolicMax,
      maxDia: bounds.diastolicMax,
    }))

    fc.assert(
      fc.property(
        fc.oneof(presetConfigArb, customConfigArb),
        fc.integer({ min: 40, max: 179 }),
        fc.integer({ min: 0, max: 120 }),
        fc.integer({ min: 20, max: 119 }),
        fc.integer({ min: 0, max: 90 }),
        pulseArb,
        ({ standard, maxSys, maxDia }, baseSys, dSysDown, baseDia, dDiaDown, pulse) => {
          const sys1 = Math.min(maxSys, baseSys)
          const sys2 = Math.max(20, sys1 - dSysDown)
          const dia1 = Math.min(maxDia, baseDia)
          const dia2 = Math.max(10, dia1 - dDiaDown)

          const sev1 = alertLevelSeverity(getAlertLevel(sys1, dia1, pulse, standard))
          const sev2 = alertLevelSeverity(getAlertLevel(sys2, dia2, pulse, standard))
          expect(sev2).toBeGreaterThanOrEqual(sev1)
        },
      ),
      { seed: SEED + 5, numRuns: 300 },
    )
  })

  test('不變量 5（自訂門檻守衛與展開一致性）：合法區間必落入目標帶、非法邊界一律拒絕', () => {
    // 為什麼絕不能打破：若目標上界未壓過固定分界、或非整數／越界邊界漏過 assertCustomBounds，
    // 會出現「醫師設目標 95–150，140 卻被判偏高」或 NaN 造成無中生有警報的沉默錯誤。
    fc.assert(
      fc.property(
        validCustomBoundsArb,
        fc.integer({ min: 0, max: 1000 }),
        fc.integer({ min: 0, max: 1000 }),
        (bounds, rSys, rDia) => {
          const standard = createCustomStandard(bounds)
          expect(targetSystolicBand(standard)).toEqual({
            min: bounds.systolicMin,
            max: bounds.systolicMax,
          })

          // 在自訂目標矩形範圍內（無心跳警示），判讀必須一律為 normal（在目標內）。
          const sysInTarget =
            bounds.systolicMin + (rSys % (bounds.systolicMax - bounds.systolicMin + 1))
          const diaInTarget =
            bounds.diastolicMin + (rDia % (bounds.diastolicMax - bounds.diastolicMin + 1))
          const evaluation = evaluateReading(sysInTarget, diaInTarget, null, standard)
          expect(evaluation.level).toBe('normal')
          expect(evaluation.bpRules.map(rule => rule.key)).toEqual(['on_target'])
        },
      ),
      { seed: SEED + 6, numRuns: 200 },
    )

    // 非法自訂門檻：min >= max、超出允許邊界、或非有限整數（小數／NaN）必拋例外。
    const invalidBoundsArb: fc.Arbitrary<BpCustomBounds> = fc.oneof(
      // min >= max（收縮壓或舒張壓顛倒／相等）
      validCustomBoundsArb.map(b => ({ ...b, systolicMin: b.systolicMax })),
      validCustomBoundsArb.map(b => ({ ...b, diastolicMin: b.diastolicMax })),
      // 超出 R1 允許範圍
      validCustomBoundsArb.map(b => ({ ...b, systolicMin: CUSTOM_ALLOWED_BOUNDS.systolicMin - 1 })),
      validCustomBoundsArb.map(b => ({ ...b, systolicMax: CUSTOM_ALLOWED_BOUNDS.systolicMax + 1 })),
      validCustomBoundsArb.map(b => ({ ...b, diastolicMin: CUSTOM_ALLOWED_BOUNDS.diastolicMin - 1 })),
      validCustomBoundsArb.map(b => ({ ...b, diastolicMax: CUSTOM_ALLOWED_BOUNDS.diastolicMax + 1 })),
      // 非整數或 NaN
      validCustomBoundsArb.map(b => ({ ...b, systolicMin: b.systolicMin + 0.5 })),
      validCustomBoundsArb.map(b => ({ ...b, systolicMax: Number.NaN })),
    )

    fc.assert(
      fc.property(invalidBoundsArb, badBounds => {
        expect(() => assertCustomBounds(badBounds)).toThrow()
        expect(() => createCustomStandard(badBounds)).toThrow()
      }),
      { seed: SEED + 7, numRuns: 150 },
    )
  })

  test('不變量 6（生效區間解析）：[from, to) 半開邊界唯一解析且歷史不因未來新區間而重判', () => {
    // 為什麼絕不能打破：家健錄支援補登舊量測與預約未來換標準；若交界瞬間同時命中兩段、
    // 或新增未來標準後改變了歷史區間的解析結果，會讓整份病歷報告回溯改寫醫囑歷史。
    const templateChoiceArb = fc.oneof(
      fc.constant({ key: 'general_adult' as const, bounds: null }),
      fc.constant({ key: 'post_op_strict' as const, bounds: null }),
      fc.constant({ key: 'elderly_relaxed' as const, bounds: null }),
      fc.constant({ key: 'ckd_diabetes' as const, bounds: null }),
      validCustomBoundsArb.map(bounds => ({ key: 'custom' as const, bounds })),
    )

    const baseMs = Date.parse('2026-01-01T00:00:00.000Z')
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            stepMs: fc.integer({ min: 1_000, max: 86_400_000 * 30 }),
            template: templateChoiceArb,
          }),
          { minLength: 2, maxLength: 6 },
        ),
        fc.integer({ min: 0, max: 100 }),
        (segments, probeChoice) => {
          // 建立嚴格遞增且首尾相接的區間時間軸 [t_0, t_1), [t_1, t_2), ...
          let cursor = baseMs
          const points: number[] = [cursor]
          for (const seg of segments) {
            cursor += seg.stepMs
            points.push(cursor)
          }

          const intervals: BpStandardInterval[] = segments.map((seg, idx) => ({
            id: `int-${idx}`,
            templateKey: seg.template.key,
            customBounds: seg.template.bounds,
            prescribedNote: null,
            effectiveFrom: new Date(points[idx]).toISOString(),
            effectiveTo: idx === segments.length - 1 ? null : new Date(points[idx + 1]).toISOString(),
          }))

          const resolver = makeBpStandardResolver(intervals)

          // 1) 涵蓋前時間點必標記 configured: false 且 unavailable: false，退回 general_adult。
          const beforeFirst = resolver(new Date(points[0] - 1))
          expect(beforeFirst.configured).toBe(false)
          expect(beforeFirst.unavailable).toBe(false)
          expect(beforeFirst.standard.key).toBe('general_adult')

          // 2) 交界點 points[k]（k >= 1）只屬於第 k 段，不屬於第 k - 1 段。
          for (let k = 0; k < segments.length; k += 1) {
            const atBoundary = resolver(new Date(points[k]))
            expect(atBoundary.configured).toBe(true)
            expect(atBoundary.unavailable).toBe(false)
            expect(atBoundary.templateKey).toBe(segments[k].template.key)
            expect(atBoundary.standard.key).toBe(
              resolveBpStandard(segments[k].template.key, segments[k].template.bounds ?? undefined).key,
            )
          }

          // 3) 即使在最後一段之後再切出未來排程區間，既有歷史時間點的判讀結果完全不變。
          const probeIdx = probeChoice % (segments.length - 1)
          const historicalInstant = new Date(points[probeIdx] + Math.floor((points[probeIdx + 1] - points[probeIdx]) / 2))
          const beforeAppend = resolveStandardAt(intervals, historicalInstant)

          const futureCut = points[points.length - 1] + 60_000
          const extendedIntervals: BpStandardInterval[] = [
            ...intervals.slice(0, -1),
            { ...intervals[intervals.length - 1], effectiveTo: new Date(futureCut).toISOString() },
            {
              id: 'int-future',
              templateKey: 'post_op_strict',
              customBounds: null,
              prescribedNote: null,
              effectiveFrom: new Date(futureCut).toISOString(),
              effectiveTo: null,
            },
          ]
          const afterAppend = resolveStandardAt(extendedIntervals, historicalInstant)
          expect(afterAppend.templateKey).toBe(beforeAppend.templateKey)
          expect(afterAppend.configured).toBe(beforeAppend.configured)
          expect(afterAppend.standard.key).toBe(beforeAppend.standard.key)
        },
      ),
      { seed: SEED + 8, numRuns: 150 },
    )
  })
})
