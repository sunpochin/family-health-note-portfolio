/*
檔案用途：組合「近期醫療軌跡」與「就診前摘要」（S2）報告段落需要的資料——時間線區間、藥單異動、
到期提醒與擴寬血壓基線——並依 AGENTS.md Rule C 把讀取狀態獨立於報告本身既有的送出／匯出狀態。
所在層：src/features/vitals/hooks；由 BloodPressureReportPanel 呼叫，結果交給 TrajectorySection 與
buildPreVisitBrief（PreVisitBriefSection）呈現。
主要關聯：src/lib/preVisitSources.ts（資料轉接）、src/lib/medicalTrajectory.ts（純函式合併，S1）、
src/lib/preVisitBrief.ts（規則引擎，S2）、src/hooks/useBpRecords.ts（擴寬視窗照抄它的
careDayWindow／patientScopedCacheKey 用法，見下方常數說明）。
*/
import { useCallback, useEffect, useMemo, useState } from 'react'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import { useBpRecords } from '../../../hooks/useBpRecords'
import type { PatientId } from '../../../types/ids'
import { useLatestRequest } from '../../../hooks/useLatestRequest'
import { readPreVisitSources, type PreVisitSourceStatuses } from '../../../lib/preVisitSources'
import { buildMedicalTrajectory, type TrajectoryEvent } from '../../../lib/medicalTrajectory'
import { reportWindow, REPORT_TIMEZONE } from '../../../lib/recordReport'
import type { BpRecord, PatientLabResult } from '../../../types/database'
import type { CareDueReminder } from '../../../lib/careDueReminders'
import type { PreVisitBriefWindow } from '../../../lib/preVisitBrief'

dayjs.extend(utc)
dayjs.extend(timezone)

// S2 的 R1 規則需要每筆調藥「前後 7 天」的血壓基線做比對，而調藥本身也可能落在報告視窗起點前 7 天
// （見 medicalTrajectory.ts 的視窗判斷），兩段 7 天疊加才是這裡要多抓的份量。
const BASELINE_LOOKBACK_EXTRA_DAYS = 14

export type { PreVisitSourceStatuses } from '../../../lib/preVisitSources'

const INITIAL_SOURCE_STATUS: PreVisitSourceStatuses = { medicationChanges: 'ok', timelineEntries: 'ok', dueReminders: 'ok', labResults: 'ok' }
const UNAVAILABLE_SOURCE_STATUS: PreVisitSourceStatuses = { medicationChanges: 'unavailable', timelineEntries: 'unavailable', dueReminders: 'unavailable', labResults: 'unavailable' }
const EMPTY_EVENTS: TrajectoryEvent[] = []
const EMPTY_DUE_REMINDERS: CareDueReminder[] = []
const EMPTY_LAB_RESULTS: PatientLabResult[] = []
const EMPTY_BASELINE_RECORDS: BpRecord[] = []

export interface UsePreVisitSourcesResult {
  // 這份資料目前實際歸屬的病人；載入中或切換尚未對齊時為 null，供呼叫端做同步歸屬驗證。
  patientId: PatientId | null
  events: TrajectoryEvent[]
  sourceStatus: PreVisitSourceStatuses
  // 只給 S2 的規則引擎使用；報告畫面與 CSV 一律只顯示 selectedDays，不得直接呈現這份陣列。
  baselineRecords: BpRecord[]
  // 刻意保留未過濾的原始清單（不是 buildMedicalTrajectory 已篩過 status === 'active' 與視窗的
  // due_reminder events）：S2 的 R2／R3 需要自己判斷「現在仍逾期未續開」，不能只看落在報告視窗內、
  // 且已經被篩過的到期提醒，否則會漏掉到期日在視窗之外但現在仍逾期的提醒。
  dueReminders: CareDueReminder[]
  // 落在報告視窗內的檢驗值，供 S4 的 R5 規則判讀是否超出該筆報告自己的參考值。
  labResults: PatientLabResult[]
  // 報告視窗本身（ISO 字串），供 buildPreVisitBrief 的 R6（量測涵蓋率）計算區間總天數用，
  // 呼叫端不必自己重算一次 reportWindow。
  window: PreVisitBriefWindow
  loading: boolean
  // readPreVisitSources 整批拋出例外（例如網路中斷未被子來源吞掉）時記錄於此；單一子來源失敗仍由 sourceStatus 標示 unavailable。
  error: unknown
  reload: () => void
}

const INITIAL_WINDOW: PreVisitBriefWindow = { start: '', end: '' }

interface PreVisitSourcesState {
  patientId: PatientId
  selectedDays: number
  events: TrajectoryEvent[]
  sourceStatus: PreVisitSourceStatuses
  dueReminders: CareDueReminder[]
  labResults: PatientLabResult[]
  window: PreVisitBriefWindow
  loading: boolean
  error: unknown
}

export function usePreVisitSources(patientId: PatientId, selectedDays: number): UsePreVisitSourcesResult {
  // 狀態與來源 patientId／selectedDays 綁在一起：切換對象或天數的那一次 render 在 effect 尚未執行前
  // 就能同步辨識資料過期並回傳空集合與 loading: true，避免任何 frame 出現上一位病人的資料。
  const [sourceState, setSourceState] = useState<PreVisitSourcesState | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const request = useLatestRequest()

  // 直接呼叫 useBpRecords(selectedDays + 14, ...)：它內部的 patientScopedCacheKey 把 days 編進 key，
  // 天數不同就是不同的快取鍵，天生跟 BloodPressureReportPanel 自己那份 useBpRecords(selectedDays, ...)
  // 分開儲存，不會互相覆蓋，也不需要另外重寫一份查詢與離線快取邏輯。
  const { records: baselineRecords, loading: baselineLoading } = useBpRecords(selectedDays + BASELINE_LOOKBACK_EXTRA_DAYS, patientId)

  useEffect(() => {
    const isCurrent = request.begin()
    // 切換對象、天數或重試時先清空為目前請求的 loading 狀態，避免舊病人的資料、視窗或錯誤態殘留。
    setSourceState({
      patientId,
      selectedDays,
      events: EMPTY_EVENTS,
      sourceStatus: INITIAL_SOURCE_STATUS,
      dueReminders: EMPTY_DUE_REMINDERS,
      labResults: EMPTY_LAB_RESULTS,
      window: INITIAL_WINDOW,
      loading: true,
      error: null,
    })
    const reportWindowValue = reportWindow(selectedDays, dayjs().tz(REPORT_TIMEZONE))
    const sinceIso = reportWindowValue.start.toISOString()
    const untilIso = reportWindowValue.end.toISOString()
    readPreVisitSources(patientId, sinceIso, untilIso)
      .then(sources => {
        if (!isCurrent()) return
        setSourceState({
          patientId,
          selectedDays,
          events: buildMedicalTrajectory({
            changeLogs: sources.medicationChanges.data,
            timelineEntries: sources.timelineEntries.data,
            dueReminders: sources.dueReminders.data,
            windowStart: sinceIso,
            windowEnd: untilIso,
          }),
          sourceStatus: {
            medicationChanges: sources.medicationChanges.status,
            timelineEntries: sources.timelineEntries.status,
            dueReminders: sources.dueReminders.status,
            labResults: sources.labResults.status,
          },
          dueReminders: sources.dueReminders.data,
          labResults: sources.labResults.data,
          window: { start: sinceIso, end: untilIso },
          loading: false,
          error: null,
        })
      })
      .catch(error => {
        if (!isCurrent()) return
        console.error('[pre-visit sources read error]', error)
        // 整批讀取拋錯時不能卡在 loading，也不能留空 ok 讓人誤以為沒有異動；標成 unavailable 並回傳 error 供呼叫端停用匯出。
        setSourceState({
          patientId,
          selectedDays,
          events: EMPTY_EVENTS,
          sourceStatus: UNAVAILABLE_SOURCE_STATUS,
          dueReminders: EMPTY_DUE_REMINDERS,
          labResults: EMPTY_LAB_RESULTS,
          window: { start: sinceIso, end: untilIso },
          loading: false,
          error,
        })
      })
    return () => { request.invalidate() }
  }, [patientId, selectedDays, reloadToken, request])

  const reload = useCallback(() => setReloadToken(token => token + 1), [])

  // useBpRecords 本身未回傳來源 patientId（由獨立任務維護），這裡額外依 record.patient_id 過濾，
  // 確保即使基線快取混入其他對象或過渡 frame 仍帶著舊紀錄，也不會流進規則引擎。
  const alignedBaselineRecords = useMemo(
    () => baselineRecords.filter(record => record.patient_id === patientId),
    [baselineRecords, patientId],
  )

  const isSourceCurrent = sourceState !== null && sourceState.patientId === patientId && sourceState.selectedDays === selectedDays
  const isReady = isSourceCurrent && !sourceState.loading && !baselineLoading

  if (!isReady) {
    return {
      patientId: null,
      events: EMPTY_EVENTS,
      sourceStatus: INITIAL_SOURCE_STATUS,
      baselineRecords: EMPTY_BASELINE_RECORDS,
      dueReminders: EMPTY_DUE_REMINDERS,
      labResults: EMPTY_LAB_RESULTS,
      window: INITIAL_WINDOW,
      loading: true,
      error: null,
      reload,
    }
  }

  return {
    patientId: sourceState.patientId,
    events: sourceState.events,
    sourceStatus: sourceState.sourceStatus,
    baselineRecords: alignedBaselineRecords,
    dueReminders: sourceState.dueReminders,
    labResults: sourceState.labResults,
    window: sourceState.window,
    loading: false,
    error: sourceState.error,
    reload,
  }
}
