/*
檔案用途：計算單一照護對象近 28 個照護日的個人血壓基準線與多變量偏移觀察（#1480 Track A，ADR-014 決策三）。
所在層：src/lib 純函式規則層；不連線 Supabase、不觸發通知、不修改已凍結之 D1 九級血壓判讀表。
主要關聯：對齊 src/lib/careDay.ts（04:00 照護日半開視窗）、src/lib/preVisitBrief.ts（PRE_VISIT_FORBIDDEN_PHRASES 三語禁語）、
        ai-eval/tests/test_source_parity.py（跨語言契約與禁語防漂移守門）、PersonalBpBaselineCard.tsx。

為什麼採用 Leave-Latest-Out（前 N-1 筆為基準、最新第 N 筆為待觀察點）：
若把最新一筆突發偏移（例如平時 118/74、今天突然 156/94）一併算進自己的基準均值與標準差，
極端值會自我拉高基準均值並膨脹標準差，掩蓋真正的偏移幅度。視窗內滿 14 筆時，前序基準至少有 13 筆（自由度 >= 12），
既能避免冷啟動小樣本雜訊，又能保持基準分佈不受當次讀值污染。
*/
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import type { BpRecord } from '../types/database'
import type { PatientId } from '../types/ids'
import { CARE_DAY_TIMEZONE, careDateKey, careDayWindow } from './careDay'
import type { Locale, LocalizedText } from './i18n'

dayjs.extend(utc)
dayjs.extend(timezone)

// 以下常數由 ai-eval/tests/test_source_parity.py 直接解析原始碼比對，修改時須同步核對 ADR-014 決策三。
export const PERSONAL_BP_BASELINE_WINDOW_DAYS = 28
export const MIN_PERSONAL_BP_BASELINE_READINGS = 14
export const PERSONAL_BP_BASELINE_STD_FLOOR = 1.0
export const PERSONAL_BP_BASELINE_OFFSET_SD_THRESHOLD = 2.0
export const PERSONAL_BP_BASELINE_TONE = 'ok' as const
export const PERSONAL_BP_BASELINE_TRIGGERS_NOTIFIER = false as const

// 三語固定結尾契約（ADR-014 決策三第 1 條）：所有個人基準線輸出必須逐字以此句收尾，明確界定為回診討論參考。
export const PERSONAL_BP_BASELINE_REQUIRED_SUFFIX: Record<Locale, string> = {
  zh: '請與醫師確認。',
  id: 'Tanyakan kepada dokter.',
  en: 'Please confirm with the doctor.',
}

// 對齊 supabase/schema.sql blood_pressure_records CHECK 約束與 InputPage.utils.ts 法定生理範圍。
const BP_RECORD_LIMITS = {
  systolic: { min: 60, max: 300 },
  diastolic: { min: 30, max: 200 },
  pulse: { min: 20, max: 300 },
} as const

export type PersonalBpBaselineStatus = 'insufficient_baseline' | 'within_baseline' | 'observed_offset'
export type PersonalBpBaselineTone = typeof PERSONAL_BP_BASELINE_TONE

export interface PersonalBpBaselineStats {
  cohortCount: number
  meanSystolic: number
  stdSystolic: number
  meanDiastolic: number
  stdDiastolic: number
  meanPulsePressure: number
  stdPulsePressure: number
  meanPulse: number | null
  stdPulse: number | null
}

export interface PersonalBpLatestOffset {
  measuredAt: string
  systolic: number
  diastolic: number
  pulse: number | null
  zSystolic: number
  zDiastolic: number
  zPulsePressure: number
  zPulse: number | null
  dimensionsUsed: 3 | 4
  multivariateCompositeZ: number
}

export interface PersonalBpBaselineEvaluation {
  patientId: PatientId
  status: PersonalBpBaselineStatus
  tone: PersonalBpBaselineTone
  triggersNotifier: false
  dueToday: false
  windowDays: typeof PERSONAL_BP_BASELINE_WINDOW_DAYS
  windowStartIso: string
  windowEndIso: string
  validReadingCount28d: number
  requiredReadingCount: typeof MIN_PERSONAL_BP_BASELINE_READINGS
  coveredCareDays28d: number
  baselineStats: PersonalBpBaselineStats | null
  latestOffset: PersonalBpLatestOffset | null
  title: LocalizedText
  badge: LocalizedText
  observation: LocalizedText
}

export const PERSONAL_BP_BASELINE_SECTION_TITLE: LocalizedText = {
  id: 'Observasi patokan pribadi 28 hari',
  zh: '個人 28 日基準觀察',
  en: 'Personal 28-day baseline observation',
}

function isValidPulseValue(pulse: number | null | undefined): pulse is number {
  return typeof pulse === 'number'
    && Number.isInteger(pulse)
    && pulse >= BP_RECORD_LIMITS.pulse.min
    && pulse <= BP_RECORD_LIMITS.pulse.max
}

function isValidBaselineBpRecord(record: BpRecord): boolean {
  const measuredMs = dayjs(record.measured_at).valueOf()
  if (!Number.isFinite(measuredMs)) return false
  if (
    typeof record.systolic !== 'number'
    || !Number.isInteger(record.systolic)
    || record.systolic < BP_RECORD_LIMITS.systolic.min
    || record.systolic > BP_RECORD_LIMITS.systolic.max
  ) {
    return false
  }
  if (
    typeof record.diastolic !== 'number'
    || !Number.isInteger(record.diastolic)
    || record.diastolic < BP_RECORD_LIMITS.diastolic.min
    || record.diastolic > BP_RECORD_LIMITS.diastolic.max
  ) {
    return false
  }
  if (record.diastolic >= record.systolic) return false
  // 歷史紀錄允許 pulse 為 null，但若有填寫則必須落在合法整數區間，避免異常髒值污染心跳維度。
  return record.pulse == null || isValidPulseValue(record.pulse)
}

function computeMeanAndSampleStd(values: readonly number[]): { mean: number; std: number } {
  const n = values.length
  const mean = values.reduce((sum, value) => sum + value, 0) / n
  if (n < 2) {
    return { mean, std: PERSONAL_BP_BASELINE_STD_FLOOR }
  }
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1)
  // 標準差設下限 1.0，避免長輩數值極度穩定時微幅 2 mmHg 波動被放大成極端標準差倍數。
  return { mean, std: Math.max(Math.sqrt(variance), PERSONAL_BP_BASELINE_STD_FLOOR) }
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

/**
 * 三語棄權文案刻意避開「因為／karena／because／due to」等因果連接詞（屬 PRE_VISIT_FORBIDDEN_PHRASES 禁用詞），
 * 亦不使用中文國字數字（如「一筆」），確保三語阿拉伯數字集合與極性在 ai-eval 跨語檢查完全一致。
 */
function buildInsufficientBaselineObservation(validCount: number): LocalizedText {
  return {
    id: `Tercatat ${validCount} pengukuran tekanan darah valid dalam ${PERSONAL_BP_BASELINE_WINDOW_DAYS} hari perawatan terakhir (minimal ${MIN_PERSONAL_BP_BASELINE_READINGS} pengukuran diperlukan); perbandingan patokan pribadi belum ditampilkan. ${PERSONAL_BP_BASELINE_REQUIRED_SUFFIX.id}`,
    zh: `近 ${PERSONAL_BP_BASELINE_WINDOW_DAYS} 個照護日共記錄 ${validCount} 筆有效血壓（建立個人基準線需至少 ${MIN_PERSONAL_BP_BASELINE_READINGS} 筆），目前先略過個人趨勢比對。${PERSONAL_BP_BASELINE_REQUIRED_SUFFIX.zh}`,
    en: `${validCount} valid blood pressure readings recorded in the last ${PERSONAL_BP_BASELINE_WINDOW_DAYS} care days (at least ${MIN_PERSONAL_BP_BASELINE_READINGS} required); personal baseline comparison is withheld for now. ${PERSONAL_BP_BASELINE_REQUIRED_SUFFIX.en}`,
  }
}

function buildObservedComparisonText(params: {
  status: 'within_baseline' | 'observed_offset'
  validCount28d: number
  meanSystolicRounded: number
  meanDiastolicRounded: number
  meanPulseRounded: number | null
  latestSystolic: number
  latestDiastolic: number
  latestPulse: number | null
  compositeZLabel: string
}): LocalizedText {
  const {
    status,
    validCount28d,
    meanSystolicRounded,
    meanDiastolicRounded,
    meanPulseRounded,
    latestSystolic,
    latestDiastolic,
    latestPulse,
    compositeZLabel,
  } = params

  const hasPulsePair = meanPulseRounded !== null && latestPulse !== null
  const baselinePulseZh = hasPulsePair ? `、心跳均值約 ${meanPulseRounded} bpm` : ''
  const latestPulseZh = hasPulsePair ? `、心跳 ${latestPulse} bpm` : ''
  const baselinePulseId = hasPulsePair ? ` dan rata-rata nadi ${meanPulseRounded} bpm` : ''
  const latestPulseId = hasPulsePair ? ` serta nadi ${latestPulse} bpm` : ''
  const baselinePulseEn = hasPulsePair ? ` and pulse ${meanPulseRounded} bpm` : ''
  const latestPulseEn = hasPulsePair ? ` and pulse ${latestPulse} bpm` : ''

  if (status === 'within_baseline') {
    return {
      id: `Rata-rata patokan pribadi ${PERSONAL_BP_BASELINE_WINDOW_DAYS} hari perawatan terakhir (${validCount28d} pengukuran) sekitar ${meanSystolicRounded}/${meanDiastolicRounded} mmHg${baselinePulseId}; pengukuran terbaru ${latestSystolic}/${latestDiastolic} mmHg${latestPulseId} masih dekat dengan kisaran pribadi (selisih multivariat ${compositeZLabel} SD) sebagai catatan observasi. ${PERSONAL_BP_BASELINE_REQUIRED_SUFFIX.id}`,
      zh: `近 ${PERSONAL_BP_BASELINE_WINDOW_DAYS} 個照護日（共 ${validCount28d} 筆）個人基準均值約 ${meanSystolicRounded}/${meanDiastolicRounded} mmHg${baselinePulseZh}；最新量測 ${latestSystolic}/${latestDiastolic} mmHg${latestPulseZh} 與個人平時範圍相近（多變量綜合偏移 ${compositeZLabel} SD），僅供回診觀察參考。${PERSONAL_BP_BASELINE_REQUIRED_SUFFIX.zh}`,
      en: `Personal ${PERSONAL_BP_BASELINE_WINDOW_DAYS}-day care baseline (${validCount28d} readings) averages ${meanSystolicRounded}/${meanDiastolicRounded} mmHg${baselinePulseEn}; the latest reading of ${latestSystolic}/${latestDiastolic} mmHg${latestPulseEn} remains close to the personal range (multivariate offset ${compositeZLabel} SD) for observation only. ${PERSONAL_BP_BASELINE_REQUIRED_SUFFIX.en}`,
    }
  }

  return {
    id: `Rata-rata patokan pribadi ${PERSONAL_BP_BASELINE_WINDOW_DAYS} hari perawatan terakhir (${validCount28d} pengukuran) sekitar ${meanSystolicRounded}/${meanDiastolicRounded} mmHg${baselinePulseId}; pengukuran terbaru ${latestSystolic}/${latestDiastolic} mmHg${latestPulseId} memiliki selisih multivariat ${compositeZLabel} SD terhadap patokan pribadi sebagai catatan observasi. ${PERSONAL_BP_BASELINE_REQUIRED_SUFFIX.id}`,
    zh: `近 ${PERSONAL_BP_BASELINE_WINDOW_DAYS} 個照護日（共 ${validCount28d} 筆）個人基準均值約 ${meanSystolicRounded}/${meanDiastolicRounded} mmHg${baselinePulseZh}；最新量測 ${latestSystolic}/${latestDiastolic} mmHg${latestPulseZh} 相較個人基準之多變量綜合偏移為 ${compositeZLabel} SD，僅供回診觀察參考。${PERSONAL_BP_BASELINE_REQUIRED_SUFFIX.zh}`,
    en: `Personal ${PERSONAL_BP_BASELINE_WINDOW_DAYS}-day care baseline (${validCount28d} readings) averages ${meanSystolicRounded}/${meanDiastolicRounded} mmHg${baselinePulseEn}; the latest reading of ${latestSystolic}/${latestDiastolic} mmHg${latestPulseEn} shows a multivariate offset of ${compositeZLabel} SD from the personal baseline for observation only. ${PERSONAL_BP_BASELINE_REQUIRED_SUFFIX.en}`,
  }
}

/**
 * 針對單一 patientId 評估近 28 個照護日（04:00 台北日界線）的個人血壓基準線。
 * 永遠回傳觀察級 tone='ok' 與 triggersNotifier=false，絕不觸發緊急推播或覆寫血壓判讀等級。
 */
export function evaluatePersonalBpBaseline(
  patientId: PatientId,
  records: readonly BpRecord[],
  referenceAt: dayjs.Dayjs = dayjs(),
): PersonalBpBaselineEvaluation {
  const windowBounds = careDayWindow(PERSONAL_BP_BASELINE_WINDOW_DAYS, referenceAt.tz(CARE_DAY_TIMEZONE))
  const startMs = windowBounds.start.valueOf()
  const endMs = windowBounds.end.valueOf()

  // 第一道防線：強制鎖定單一 patient_id 並套用 [start, end) 半開照護日視窗與生理合法值檢查。
  const validRecords = records
    .filter(record => record.patient_id === patientId && isValidBaselineBpRecord(record))
    .filter(record => {
      const measuredMs = dayjs(record.measured_at).valueOf()
      return measuredMs >= startMs && measuredMs < endMs
    })
    .sort((a, b) => {
      const diff = dayjs(a.measured_at).valueOf() - dayjs(b.measured_at).valueOf()
      if (diff !== 0) return diff
      const createdDiff = dayjs(a.created_at).valueOf() - dayjs(b.created_at).valueOf()
      if (Number.isFinite(createdDiff) && createdDiff !== 0) return createdDiff
      return a.id.localeCompare(b.id)
    })

  const coveredCareDays28d = new Set(
    validRecords.map(record => careDateKey(dayjs(record.measured_at))),
  ).size

  if (validRecords.length < MIN_PERSONAL_BP_BASELINE_READINGS) {
    return {
      patientId,
      status: 'insufficient_baseline',
      tone: PERSONAL_BP_BASELINE_TONE,
      triggersNotifier: PERSONAL_BP_BASELINE_TRIGGERS_NOTIFIER,
      dueToday: false,
      windowDays: PERSONAL_BP_BASELINE_WINDOW_DAYS,
      windowStartIso: windowBounds.start.toISOString(),
      windowEndIso: windowBounds.end.toISOString(),
      validReadingCount28d: validRecords.length,
      requiredReadingCount: MIN_PERSONAL_BP_BASELINE_READINGS,
      coveredCareDays28d,
      baselineStats: null,
      latestOffset: null,
      title: PERSONAL_BP_BASELINE_SECTION_TITLE,
      badge: {
        id: `Mengumpulkan data (${validRecords.length}/${MIN_PERSONAL_BP_BASELINE_READINGS})`,
        zh: `基準累積中（${validRecords.length}/${MIN_PERSONAL_BP_BASELINE_READINGS}）`,
        en: `Building baseline (${validRecords.length}/${MIN_PERSONAL_BP_BASELINE_READINGS})`,
      },
      observation: buildInsufficientBaselineObservation(validRecords.length),
    }
  }

  const latest = validRecords[validRecords.length - 1]!
  const baselineCohort = validRecords.slice(0, -1)

  const sbpStats = computeMeanAndSampleStd(baselineCohort.map(record => record.systolic))
  const dbpStats = computeMeanAndSampleStd(baselineCohort.map(record => record.diastolic))
  const ppStats = computeMeanAndSampleStd(baselineCohort.map(record => record.systolic - record.diastolic))

  const pulseCohort = baselineCohort
    .map(record => record.pulse)
    .filter((pulse): pulse is number => isValidPulseValue(pulse))
  const includePulseDimension = isValidPulseValue(latest.pulse)
    && pulseCohort.length >= MIN_PERSONAL_BP_BASELINE_READINGS - 1
  const pulseStats = includePulseDimension ? computeMeanAndSampleStd(pulseCohort) : null

  const zSystolic = (latest.systolic - sbpStats.mean) / sbpStats.std
  const zDiastolic = (latest.diastolic - dbpStats.mean) / dbpStats.std
  const zPulsePressure = ((latest.systolic - latest.diastolic) - ppStats.mean) / ppStats.std
  const zPulse = includePulseDimension && pulseStats !== null && isValidPulseValue(latest.pulse)
    ? (latest.pulse - pulseStats.mean) / pulseStats.std
    : null

  const squaredSum = zSystolic ** 2
    + zDiastolic ** 2
    + zPulsePressure ** 2
    + (zPulse !== null ? zPulse ** 2 : 0)
  const dimensionsUsed: 3 | 4 = zPulse !== null ? 4 : 3
  const rawCompositeZ = Math.sqrt(squaredSum / dimensionsUsed)
  const compositeZ = roundTo(rawCompositeZ, 3)
  const compositeZLabel = rawCompositeZ.toFixed(2)

  const status: 'within_baseline' | 'observed_offset' =
    rawCompositeZ >= PERSONAL_BP_BASELINE_OFFSET_SD_THRESHOLD ? 'observed_offset' : 'within_baseline'

  return {
    patientId,
    status,
    tone: PERSONAL_BP_BASELINE_TONE,
    triggersNotifier: PERSONAL_BP_BASELINE_TRIGGERS_NOTIFIER,
    dueToday: false,
    windowDays: PERSONAL_BP_BASELINE_WINDOW_DAYS,
    windowStartIso: windowBounds.start.toISOString(),
    windowEndIso: windowBounds.end.toISOString(),
    validReadingCount28d: validRecords.length,
    requiredReadingCount: MIN_PERSONAL_BP_BASELINE_READINGS,
    coveredCareDays28d,
    baselineStats: {
      cohortCount: baselineCohort.length,
      meanSystolic: roundTo(sbpStats.mean, 2),
      stdSystolic: roundTo(sbpStats.std, 3),
      meanDiastolic: roundTo(dbpStats.mean, 2),
      stdDiastolic: roundTo(dbpStats.std, 3),
      meanPulsePressure: roundTo(ppStats.mean, 2),
      stdPulsePressure: roundTo(ppStats.std, 3),
      meanPulse: pulseStats !== null ? roundTo(pulseStats.mean, 2) : null,
      stdPulse: pulseStats !== null ? roundTo(pulseStats.std, 3) : null,
    },
    latestOffset: {
      measuredAt: latest.measured_at,
      systolic: latest.systolic,
      diastolic: latest.diastolic,
      pulse: isValidPulseValue(latest.pulse) ? latest.pulse : null,
      zSystolic: roundTo(zSystolic, 3),
      zDiastolic: roundTo(zDiastolic, 3),
      zPulsePressure: roundTo(zPulsePressure, 3),
      zPulse: zPulse !== null ? roundTo(zPulse, 3) : null,
      dimensionsUsed,
      multivariateCompositeZ: compositeZ,
    },
    title: PERSONAL_BP_BASELINE_SECTION_TITLE,
    badge: status === 'observed_offset'
      ? { id: 'Catatan observasi', zh: '回診觀察參考', en: 'Observation note' }
      : { id: 'Dekat kisaran pribadi', zh: '與個人平時相近', en: 'Near personal baseline' },
    observation: buildObservedComparisonText({
      status,
      validCount28d: validRecords.length,
      meanSystolicRounded: Math.round(sbpStats.mean),
      meanDiastolicRounded: Math.round(dbpStats.mean),
      meanPulseRounded: pulseStats !== null ? Math.round(pulseStats.mean) : null,
      latestSystolic: latest.systolic,
      latestDiastolic: latest.diastolic,
      latestPulse: isValidPulseValue(latest.pulse) ? latest.pulse : null,
      compositeZLabel,
    }),
  }
}
