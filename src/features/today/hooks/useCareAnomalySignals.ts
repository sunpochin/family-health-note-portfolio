/*
檔案用途：issue #415「主動異常示警」的資料整理層——讀體重、服藥、血壓原始紀錄與家屬門檻設定，
        呼叫 lib/careAnomalySignals.ts 純規則算出觀察清單，純讀取不寫入。
所在層：src/features/today/hooks；比照 useTodayOverview 把資料整理從頁面元件下放到這裡。
主要關聯：lib/careAnomalySignals.ts、lib/careAnomalySettings.ts、useTodayOverview（把這裡回傳的
        observationItems 併入今天頁的「需要留意」清單）。

為什麼展示模式（demo）直接回傳空清單：到期提醒（useTodayOverview 既有邏輯）已經是同樣的界線——
展示資料是固定故事，硬套真實的漏服藥／體重趨勢規則只會算出不成立的假觀察，不值得為此另外造假資料。
*/
import { heldMedicationCareDates, type MedicationHoldEvent } from '../../../lib/medication/medicationHold'
import { useEffect, useMemo, useState } from 'react'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import { useBpRecords } from '../../../hooks/useBpRecords'
import type { PatientId } from '../../../types/ids'
import { supabase } from '../../../lib/supabase'
import { isDemoPatientId } from '../../../lib/demoData'
import { dailyWeightAverages, dailyDoseCounts } from '../../../lib/trendSeries'
import { TZ } from '../../../lib/timezone'
import { CARE_DAY_START_HOUR, careDateKey } from '../../../lib/careDay'
import {
  readCareAnomalyAlertSettings,
  DEFAULT_CARE_ANOMALY_ALERT_SETTINGS,
  type CareAnomalyAlertSettings,
} from '../../../lib/careAnomalySettings'
import {
  detectWeightDropSignal,
  detectMissedMedicationSignal,
  detectBpHighStreakSignal,
  detectBpNightLowSignal,
  describeAnomalySignal,
  ANOMALY_SIGNAL_TITLE,
  type AnomalySignal,
} from '../../../lib/careAnomalySignals'
import { useBpEvaluator } from '../../vitals/hooks/useBpEvaluator'
import { useI18n } from '../../../lib/i18n'
import type { TodayAttentionItem } from './useTodayOverview'

dayjs.extend(utc)
dayjs.extend(timezone)

// PostgREST 的 api.max_rows（見 supabase/config.toml）預設為 1000，單頁取 500 並讀到空頁才停，
// 避免上限被調小於頁大小時提早誤停；頁數上限只作異常防迴圈保險，觸發時失敗封閉而非靜默截斷。
const ANOMALY_QUERY_PAGE_SIZE = 500
const ANOMALY_QUERY_MAX_PAGES = 50

type ScopedSettingsState =
  | { patientId: PatientId; status: 'ready'; settings: CareAnomalyAlertSettings }
  | { patientId: PatientId; status: 'failed' }

interface ScopedAnomalyData {
  key: string
  weightPoints: { measured_on: string; weight_kg: number }[]
  doseLogs: { care_date?: string | null; taken_on: string }[]
  heldCareDates: Set<string>
  doseReadFailed: boolean
  checkFailed: boolean
  hasScheduledMedication: boolean
  planEffectiveSinceCareDate: string | null
}

// 兩處（查詢窗口起點、服藥趨勢分桶）都要用「照護日的現在」而不是日曆日的現在，兩邊各自呼叫一次
// 即可，差幾毫秒不影響日層級分桶；統一成一個函式只是避免 -CARE_DAY_START_HOUR 這行算式抄兩遍。
function careDayNow() {
  return dayjs().tz(TZ).subtract(CARE_DAY_START_HOUR, 'hour')
}

// 用確定性排序搭配迴圈分頁讀到空頁才結束，並以 id 去重，防止分頁途中併發新增導致位移重複計算，
// 也避免任何單一病人的大量紀錄在 PostgREST max_rows 處遭靜默截斷而誤報連續漏服。
async function readAllPaginatedRows<T extends { id: string }>(
  buildQuery: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>,
  isCancelled: () => boolean,
): Promise<{ data: T[]; error: unknown }> {
  const byId = new Map<string, T>()
  let from = 0
  for (let pageIndex = 0; pageIndex < ANOMALY_QUERY_MAX_PAGES; pageIndex += 1) {
    if (isCancelled()) return { data: [], error: null }
    const { data, error } = await buildQuery(from, from + ANOMALY_QUERY_PAGE_SIZE - 1)
    if (error) return { data: [], error }
    if (isCancelled()) return { data: [], error: null }
    const rows = data ?? []
    if (rows.length === 0) return { data: Array.from(byId.values()), error: null }
    for (const row of rows) {
      byId.set(row.id, row)
    }
    from += rows.length
  }
  return { data: [], error: new Error(`Anomaly signals query exceeded max pages (${ANOMALY_QUERY_MAX_PAGES})`) }
}

export function useCareAnomalySignals(patientId: PatientId): { items: TodayAttentionItem[]; loading: boolean; checkFailed: boolean } {
  const { text } = useI18n()
  // 連續偏高與夜間低血壓的門檻判定完全取決於用哪一份標準；這裡取的是**這位病人**的，
  // 不是全 app 共用的一般成人標準（issue #898 §6.1）。
  const evaluator = useBpEvaluator()
  const demo = isDemoPatientId(patientId)
  // 設定與讀取結果都明確綁定 patientId，切換對象或進入 demo 當下即可同步失效，
  // 避免在非同步讀取完成前先以舊病人的觀察窗與門檻查詢或判讀新病人（AGENTS.md § 3.5）。
  const [settingsState, setSettingsState] = useState<ScopedSettingsState | null>(null)
  const [dataState, setDataState] = useState<ScopedAnomalyData | null>(null)

  const settingsMatchesPatient = !demo && settingsState?.patientId === patientId
  const settingsReady = settingsMatchesPatient && settingsState.status === 'ready'
  // 門檻設定讀取失敗時（PR #892 / issue #887 P2）不能靜默套用預設值冒充成功檢查，
  // 這裡改為失敗封閉：不以未確認的預設門檻查詢或判讀，並透過 checkFailed 明確通知上層。
  const settingsReadFailed = settingsMatchesPatient && settingsState.status === 'failed'
  const settingsLoading = !demo && !settingsMatchesPatient
  const activeSettings = settingsReady ? settingsState.settings : DEFAULT_CARE_ANOMALY_ALERT_SETTINGS
  const queryKey = settingsReady
    ? `${patientId}:${activeSettings.weightDropWindowDays}:${activeSettings.missedMedicationThresholdDays}`
    : null
  const dataMatchesQuery = queryKey !== null && dataState?.key === queryKey

  // 血壓連續偏高與夜間低血壓次數都要比今天頁主摘要更長的窗口；比較設定裡兩個天數，
  // 上限 30 天並不是臨床門檻，只是避免家屬把門檻調到極端值時一次撈太多筆拖慢今天頁。
  // 設定尚未確認屬於目前病人前先傳 undefined 給 useBpRecords，避免用舊病人窗口發出跨病人查詢。
  const bpWindowDays = settingsReady
    ? Math.min(30, Math.max(activeSettings.bpHighStreakThresholdDays + 1, activeSettings.nightLowBpWindowDays))
    : 1
  // Codex review（PR #892，issue #887 P2）：血壓連續偏高／夜間低血壓兩條規則都吃這裡的 bpRecords，
  // 讀取失敗時 useBpRecords 只會回傳空陣列，兩條規則會安靜判定「沒有異常」而不是「沒檢查成功」；
  // 併入 checkFailed 才能讓上層也看得到這個失敗。
  const { records: bpRecords, loading: bpLoading, error: bpError } = useBpRecords(
    bpWindowDays,
    settingsReady ? patientId : undefined,
  )

  useEffect(() => {
    // 切換病人／進出展示模式或門檻尚未完成讀取時立刻清掉上一輪的資料，
    // 避免新資料尚未回來前在記憶體或畫面上殘留前一位對象的觀察數字。
    setDataState(null)

    if (demo || !settingsReady || !queryKey) return
    let cancelled = false

    // 用「照護日的現在」（Asia/Taipei，04:00 分界）算窗口起點，而不是日曆日或裝置當地時區：
    // 少了 .tz(TZ) 在邊界時刻會把查詢窗口整整少抓一天；沒有 -CARE_DAY_START_HOUR，凌晨 00:00–03:59
    // 這段窗口的 since 會比下面 dailyDoseCounts 用的照護日 now 晚一天，漏抓最早那個照護日的白天劑量，
    // 讓那天被誤判成 0 劑、提早觸發連續漏服示警。
    // 體重與服藥／暫停查詢視窗必須拆開：體重最長看 180 天，但漏服只需 threshold + 1（最長 15 天）；
    // 共用 180 天視窗會讓每日多劑病人的服藥紀錄迅速突破 PostgREST 1,000 列上限而靜默遺失近況。
    const now = careDayNow()
    const weightSince = now.subtract(activeSettings.weightDropWindowDays - 1, 'day').format('YYYY-MM-DD')
    const medicationWindowDays = activeSettings.missedMedicationThresholdDays + 1
    const medicationSince = now.subtract(medicationWindowDays - 1, 'day').format('YYYY-MM-DD')
    const isCancelled = () => cancelled

    void Promise.all([
      readAllPaginatedRows<{ id: string; weight_kg: number; measured_on: string }>(
        (from, to) =>
          supabase
            .from('patient_weight_measurement_records')
            .select('id, weight_kg, measured_on')
            .eq('patient_id', patientId)
            .gte('measured_on', weightSince)
            .order('measured_on', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to),
        isCancelled,
      ),
      readAllPaginatedRows<{ id: string; care_date?: string | null; taken_on: string }>(
        (from, to) =>
          supabase
            .from('medication_intake_logs')
            .select('id, care_date, taken_on')
            .eq('patient_id', patientId)
            .gte('taken_on', medicationSince)
            .order('taken_on', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to),
        isCancelled,
      ),
      // 讀全部現役固定藥，避免一顆藥的暫停掩蓋其他藥的零紀錄；排序保留最早生效日並以 id 穩定平手。
      // 建立時間用來限制漏服規則不得往回數到藥單生效之前。
      supabase
        .from('medication_plans')
        .select('patient_id, medication_id, created_at, active, as_needed')
        .eq('patient_id', patientId)
        .eq('active', true)
        .eq('as_needed', false)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true }),
      readAllPaginatedRows<MedicationHoldEvent>(
        (from, to) =>
          supabase
            .from('medication_hold_events')
            .select('*')
            .eq('patient_id', patientId)
            .gte('ends_at', `${medicationSince}T00:00:00+08:00`)
            .order('ends_at', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to),
        isCancelled,
      ),
    ]).then(([weightResult, doseResult, planResult, holdResult]) => {
      if (cancelled) return
      if (weightResult.error) console.error('[anomaly signals weight read error]', weightResult.error)
      if (doseResult.error) console.error('[anomaly signals medication read error]', doseResult.error)
      if (planResult.error) console.error('[anomaly signals medication plan read error]', planResult.error)
      if (holdResult.error) console.error('[anomaly signals medication hold read error]', holdResult.error)
      const earliestPlan = planResult.error ? undefined : planResult.data?.[0]
      setDataState({
        key: queryKey,
        weightPoints: weightResult.error ? [] : weightResult.data,
        doseLogs: doseResult.error ? [] : doseResult.data,
        heldCareDates: holdResult.error || planResult.error
          ? new Set()
          : heldMedicationCareDates(holdResult.data, planResult.data ?? [], patientId),
        doseReadFailed: Boolean(doseResult.error || holdResult.error),
        checkFailed: Boolean(weightResult.error || doseResult.error || planResult.error || holdResult.error),
        hasScheduledMedication: earliestPlan !== undefined,
        planEffectiveSinceCareDate: earliestPlan ? careDateKey(dayjs(earliestPlan.created_at)) : null,
      })
    })

    return () => { cancelled = true }
  }, [patientId, demo, settingsReady, queryKey, activeSettings.weightDropWindowDays, activeSettings.missedMedicationThresholdDays])

  useEffect(() => {
    // 切換病人或進入 demo 都必須立刻清空設定狀態，避免切回原病人或下一位病人時誤沿用舊門檻。
    setSettingsState(null)
    if (demo) return
    let cancelled = false
    readCareAnomalyAlertSettings(patientId)
      .then(result => {
        if (!cancelled) setSettingsState({ patientId, status: 'ready', settings: result })
      })
      .catch(error => {
        console.error('[anomaly signals settings read error]', error)
        if (!cancelled) setSettingsState({ patientId, status: 'failed' })
      })
    return () => { cancelled = true }
  }, [patientId, demo])

  const items = useMemo<TodayAttentionItem[]>(() => {
    if (demo || !settingsReady || !dataMatchesQuery || !activeSettings.enabled) return []

    const signals: AnomalySignal[] = []

    const weightSignal = detectWeightDropSignal(
      dailyWeightAverages(dataState.weightPoints, activeSettings.weightDropWindowDays),
      activeSettings.weightDropWindowDays,
      activeSettings.weightDropThresholdPercent,
    )
    if (weightSignal) signals.push(weightSignal)

    // 服藥紀錄讀取失敗時，dailyDoseCounts 只會看到空陣列——這代表「不知道有沒有吃」，不是「確定沒吃」。
    // 把失敗當成 0 劑會把一次網路錯誤誤報成連續漏服，違反「危險判斷不能因系統故障而失真」的原則，
    // 所以讀取失敗時直接跳過這條規則，不硬套一個可能是假的示警。
    if (!dataState.doseReadFailed) {
      // dailyDoseCounts 依「日曆日」分桶（trendSeries.ts 的 trendDateKeys 用 dayjs().tz(TZ).startOf('day')），
      // 但 detectMissedMedicationSignal 排除的「今天」是指照護日（04:00 分界，同 careDateKey）。
      // 兩者不對齊時，凌晨 00:00–03:59 這段窗口會把「還沒過完的照護日」誤判成已結束而算進連續漏服天數——
      // 把 now 換成 careDayNow() 再丟進去，讓最後一個桶對齊照護日而非日曆日。
      const medicationSignal = detectMissedMedicationSignal(
        dailyDoseCounts(dataState.doseLogs, activeSettings.missedMedicationThresholdDays + 1, careDayNow()),
        activeSettings.missedMedicationThresholdDays,
        dataState.hasScheduledMedication,
        dataState.planEffectiveSinceCareDate,
        dataState.heldCareDates,
      )
      if (medicationSignal) signals.push(medicationSignal)
    }

    const bpHighSignal = detectBpHighStreakSignal(bpRecords, activeSettings.bpHighStreakThresholdDays, evaluator.resolver)
    if (bpHighSignal) signals.push(bpHighSignal)

    // 高血壓連續示警已經涵蓋同一批紀錄裡偏高的部分；夜間低血壓是獨立指標，兩者可以同時成立。
    const nightLowSignal = detectBpNightLowSignal(bpRecords, activeSettings.nightLowBpWindowDays, activeSettings.nightLowBpThresholdCount, evaluator.resolver)
    if (nightLowSignal) signals.push(nightLowSignal)

    // 觀察級信號一律 tone='ok'、dueToday=false：只記錄、不催促，見設計鐵律第 3 條與 careAnomalySignals.ts 開頭說明。
    return signals.map((signal): TodayAttentionItem => ({
      id: `anomaly:${signal.kind}`,
      tone: 'ok',
      title: text(ANOMALY_SIGNAL_TITLE[signal.kind]),
      description: text(describeAnomalySignal(signal)),
      dueToday: false,
    }))
  }, [demo, settingsReady, dataMatchesQuery, dataState, activeSettings, bpRecords, evaluator.resolver, text])

  // 展示模式沒有任何真實查詢，loading／checkFailed 一律為 false；設定未就緒時不得沿用前一位病人的錯誤狀態。
  return {
    items,
    loading: !demo && (settingsLoading || (settingsReady && (!dataMatchesQuery || bpLoading))),
    checkFailed: !demo && (settingsReadFailed || (settingsReady && ((dataMatchesQuery && dataState.checkFailed) || Boolean(bpError)))),
  }
}
