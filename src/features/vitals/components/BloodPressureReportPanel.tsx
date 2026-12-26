/*
檔案用途：呈現單一照護對象的完整血壓報告——趨勢圖、統計卡片、逐筆報告與 CSV 匯出。
所在層：src/features/vitals/components；由血壓模組的「近期趨勢」與封存對象的唯讀歷史頁共用同一份內容。
主要關聯：useBpRecords、DashboardChart、DashboardStatsCards、ReportExportActions、RecordReport、readMedicationHistory、readMedicationDay。

為什麼合併成一個元件：原本這些內容集中在獨立的「報告」底部分頁，但趨勢圖與體溫圖其實
已經跟血壓、體溫模組自己的「近期趨勢」重複顯示。拆分後這裡只保留真正不重複的部分
（統計卡片、逐筆報告、CSV／GPT 匯出），並改成接受明確的 patientId，不再依賴全域對象狀態——
封存對象的唯讀歷史頁因此可以直接傳入已封存的 patientId，不需要讓它進入 activeSubject。

目前藥單改讀 readMedicationDay(patientId, 今天照護日) 而不是變更歷史：
醫師版報告需要「現在正在吃什麼」，變更紀錄只回答「藥單什麼時候改過」，兩者不能互相取代。
*/
import { useEffect, useMemo, useState } from 'react'
import { useBpRecords } from '../../../hooks/useBpRecords'
import { useLatestRequest } from '../../../hooks/useLatestRequest'
import { common, useI18n } from '../../../lib/i18n'
import { summarizeBpRecords } from '../../../lib/dashboardStats'
import { careDateKey } from '../../../lib/careDay'
import { readMedicationDay, readMedicationHistory, type MedicationPlanChangeLogView, type MedicationPlanView } from '../../../lib/medication/medications'
import { buildPreVisitBrief, type PreVisitBriefItem } from '../../../lib/preVisitBrief'
import type { PatientIdentity } from '../../../lib/auth'
import type { PatientId } from '../../../types/ids'
import { DashboardChart } from './DashboardChart'
import { DashboardStatsCards } from './DashboardStatsCards'
import { PersonalBpBaselineCard } from './PersonalBpBaselineCard'
import { RecordReport } from './RecordReport'
import { ReportExportActions } from './ReportExportActions'
import { usePreVisitSources } from '../hooks/usePreVisitSources'
import { useAddBriefToVisitQuestions } from '../hooks/useAddBriefToVisitQuestions'
import { isDemoPatientId } from '../../../lib/demoData'
import { BpStandardProvider, useBpEvaluator } from '../hooks/useBpEvaluator'
import { Icon } from '../../../components/ui/Icon'

interface PatientBoundListState<T> {
  patientId: PatientId
  data: T[]
  loading: boolean
  error: unknown
}

const EMPTY_MEDICATION_CHANGES: MedicationPlanChangeLogView[] = []
const EMPTY_CURRENT_MEDICATIONS: MedicationPlanView[] = []

/**
 * 這個面板自己掛一層 BpStandardProvider，不依賴 App.tsx 那一層。
 *
 * 封存對象的唯讀歷史頁會直接把已封存的 patientId 傳進來（見上方檔案說明），那個 id 刻意
 * **不**進入 activeSubject，所以 App 那一層的 Provider 綁的是另一位病人。巢狀的 Provider
 * 讓內層覆蓋外層，報告因此永遠對著自己那一位病人的標準判讀。
 */
export function BloodPressureReportPanel(props: {
  patientId: PatientId
  days: number
  subjectLabel: string
  careRecipientType?: PatientIdentity['careRecipientType']
  userEmail?: string
  // 照護閉環 T4（issue #948）：只有可寫的正式路徑（血壓模組的近期趨勢）開啟「加入問題清單」；
  // 封存對象的唯讀歷史頁不傳，維持唯讀。
  allowQuestionAdoption?: boolean
  // 成功加入問題清單後通知掛載端（門診頁要重新讀同頁的問題清單與「醫師說了什麼」）。
  onQuestionAdopted?: () => void
  // 同頁的輸入表單新增／修改／刪除血壓後遞增；面板展開時是另一份 useBpRecords，不帶這個值就會停在舊資料，
  // 剛量的那一筆不會出現在「每日紀錄」。唯讀路徑（封存歷史、門診頁）沒有同頁寫入，可省略。
  refreshVersion?: number
}) {
  return (
    <BpStandardProvider patientId={props.patientId}>
      {/* 以 patientId 作為 key，確保切換對象時整組內部 hook（含尚未改造的 useBpRecords）與 UI 篩選狀態一起歸零重建。 */}
      <BloodPressureReportPanelContent key={props.patientId} {...props} />
    </BpStandardProvider>
  )
}

function BloodPressureReportPanelContent({ patientId, days, subjectLabel, careRecipientType, userEmail, allowQuestionAdoption = false, onQuestionAdopted, refreshVersion = 0 }: {
  patientId: PatientId
  days: number
  subjectLabel: string
  careRecipientType?: PatientIdentity['careRecipientType']
  userEmail?: string
  allowQuestionAdoption?: boolean
  onQuestionAdopted?: () => void
  refreshVersion?: number
}) {
  const { text } = useI18n()
  const { records, loading, error, isOfflineData, cacheUpdatedAt, refetch } = useBpRecords(days, patientId, refreshVersion)
  const evaluator = useBpEvaluator()
  const medicationRequest = useLatestRequest()
  const [medicationReloadToken, setMedicationReloadToken] = useState(0)
  // 用藥狀態與來源 patientId 綁在同一個物件裡，切換對象的同一 render frame 即可同步排除舊病人資料，不依賴 effect 時機。
  const [medicationHistoryState, setMedicationHistoryState] = useState<PatientBoundListState<MedicationPlanChangeLogView> | null>(null)
  const [currentMedicationsState, setCurrentMedicationsState] = useState<PatientBoundListState<MedicationPlanView> | null>(null)
  const preVisitSources = usePreVisitSources(patientId, days)
  const {
    events: trajectoryEvents,
    sourceStatus: trajectorySourceStatus,
    baselineRecords,
    dueReminders,
    labResults,
    window: preVisitWindow,
  } = preVisitSources
  // 就診前摘要（S2）只服務人類病人——寵物用藥與提醒規則不同（規劃文件 §5.2 驗收條件「非人類病人隱藏」），
  // null 讓 RecordReport 完全不渲染這個區塊，而不是渲染一個永遠空白的區塊。這個限制對 S4 的 R5
  // （檢驗值規則）同樣適用：檢驗值白名單模組本身就人類限定（見 dailyCareModules.ts）。
  const isHumanPatient = !careRecipientType || careRecipientType === 'human'
  // 「加入問題清單」只在：可寫路徑、人類病人、已登入、非展示病人時啟用——展示模式的 patient_visit_questions
  // 沒有種子也對 anon 撤銷了寫入，硬打只會產生注定失敗的請求。
  const questionAdoptionEnabled = allowQuestionAdoption && isHumanPatient && Boolean(userEmail) && !isDemoPatientId(patientId)
  const briefAdoption = useAddBriefToVisitQuestions(patientId, { enabled: questionAdoptionEnabled, onAdded: onQuestionAdopted })

  const isEvaluatorReady = !evaluator.loading && evaluator.patientId === patientId
  const isPreVisitReady = !preVisitSources.loading && preVisitSources.patientId === patientId
  const isMedicationHistoryReady = medicationHistoryState !== null && medicationHistoryState.patientId === patientId && !medicationHistoryState.loading
  const isCurrentMedicationsReady = currentMedicationsState !== null && currentMedicationsState.patientId === patientId && !currentMedicationsState.loading
  const isPanelReady = !loading && isEvaluatorReady && isPreVisitReady && isMedicationHistoryReady && isCurrentMedicationsReady

  // useBpRecords 尚未回傳來源 patientId（獨立任務維護），這裡額外核對每筆 record.patient_id，
  // 避免未重掛或快取污染時把其他對象的血壓混進統計、報告與匯出。
  const hasForeignBpRecord = records.some(record => record.patient_id !== patientId)
  const alignedRecords = useMemo(
    () => records.filter(record => record.patient_id === patientId),
    [records, patientId],
  )
  const medicationChanges = isMedicationHistoryReady ? medicationHistoryState.data : EMPTY_MEDICATION_CHANGES
  const currentMedications = isCurrentMedicationsReady ? currentMedicationsState.data : EMPTY_CURRENT_MEDICATIONS
  const medicationHistoryError = medicationHistoryState?.patientId === patientId ? medicationHistoryState.error : null
  const currentMedicationsError = currentMedicationsState?.patientId === patientId ? currentMedicationsState.error : null
  const hasMedicationError = medicationHistoryError != null || currentMedicationsError != null
  const hasPreVisitError = preVisitSources.patientId === patientId && preVisitSources.error != null

  const preVisitBriefItems = useMemo<PreVisitBriefItem[] | null>(() => {
    if (!isHumanPatient || !isPanelReady || hasForeignBpRecord || !preVisitWindow.start || !preVisitWindow.end) return null
    return buildPreVisitBrief(alignedRecords, trajectoryEvents, preVisitWindow, {
      baselineRecords,
      dueReminders,
      sourceStatus: trajectorySourceStatus,
      labResults,
      standardResolver: evaluator.resolver,
    })
  }, [isHumanPatient, isPanelReady, hasForeignBpRecord, alignedRecords, trajectoryEvents, preVisitWindow, baselineRecords, dueReminders, trajectorySourceStatus, labResults, evaluator.resolver])

  useEffect(() => {
    const isCurrent = medicationRequest.begin()
    // 切換對象或重試當下立即重置為目前病人的 loading 態，確保不殘留舊病人的用藥清單或錯誤。
    setMedicationHistoryState({ patientId, data: EMPTY_MEDICATION_CHANGES, loading: true, error: null })
    setCurrentMedicationsState({ patientId, data: EMPTY_CURRENT_MEDICATIONS, loading: true, error: null })

    readMedicationHistory(patientId)
      .then(data => {
        if (!isCurrent()) return
        setMedicationHistoryState({ patientId, data, loading: false, error: null })
      })
      .catch(err => {
        console.error('[bp report medication history read error]', err)
        if (!isCurrent()) return
        setMedicationHistoryState({ patientId, data: EMPTY_MEDICATION_CHANGES, loading: false, error: err })
      })

    readMedicationDay(patientId, careDateKey())
      .then(day => {
        if (!isCurrent()) return
        setCurrentMedicationsState({ patientId, data: day.plans, loading: false, error: null })
      })
      .catch(err => {
        console.error('[bp report current medication read error]', err)
        if (!isCurrent()) return
        setCurrentMedicationsState({ patientId, data: EMPTY_CURRENT_MEDICATIONS, loading: false, error: err })
      })

    return () => { medicationRequest.invalidate() }
  }, [patientId, medicationReloadToken, medicationRequest])

  // Codex review（PR #905，P1）：判讀標準還沒讀到時，原本整頁照常渲染、判讀靜默退回一般成人標準；
  // 後來發現若不等 preVisitSources 與用藥清單，當新病人命中本地血壓快取時會把「新病人血壓＋舊病人用藥／摘要」
  // 混裝輸出給醫師或 GPT。必須等血壓、判讀標準、preVisitSources 與兩份用藥查詢全部對齊目前 patientId 且非 loading
  // 才渲染內容。讀取**失敗**則不擋畫面（空白報告更糟），改成明講 ＋ 可重試 ＋ 停用匯出，見下方。
  if (!isPanelReady) return <p role="status" className="text-sm text-slate-500">{text(common.loading)}</p>
  if (error) return <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
    {error}
    {/* 重試是報告讀取失敗時的主要恢復入口，保留 44px 觸控高度。 */}
    <button type="button" className="ml-3 inline-flex min-h-11 items-center font-semibold underline" onClick={refetch}>{text(common.retry)}</button>
  </p>

  const summary = summarizeBpRecords(alignedRecords, evaluator.resolver)
  // 任一關鍵來源（判讀標準、preVisitSources、用藥清單或血壓歸屬）異常時不得匯出：
  // CSV、GPT 摘要與結構化 JSON 會離開 app 進到醫師手上，不能帶著未對齊或不完整的內容出去。
  const canExport = Boolean(userEmail)
    && isPanelReady
    && !hasForeignBpRecord
    && evaluator.error == null
    && !hasPreVisitError
    && !hasMedicationError

  return (
    <div className="space-y-4">
      {hasForeignBpRecord && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800" role="alert">
          <p className="font-semibold">{text({ id: 'Data tekanan darah tidak sesuai pasien', zh: '血壓紀錄對象不一致', en: 'Blood pressure record mismatch' })}</p>
          <p className="mt-0.5">{text({ id: 'Sebagian catatan tekanan darah yang diterima bukan milik pasien ini, telah disembunyikan, dan ekspor dinonaktifkan. Silakan muat ulang.', zh: '部分讀到的血壓紀錄不屬於目前照護對象，已排除顯示並停用匯出，請重新載入。', en: 'Some loaded blood pressure records do not belong to the current care recipient. They were hidden and export is disabled; please reload.' })}</p>
          <button type="button" className="mt-1 inline-flex min-h-11 items-center font-semibold underline" onClick={refetch}>{text(common.retry)}</button>
        </div>
      )}

      {evaluator.error != null && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800" role="alert">
          <p className="font-semibold">{text({ id: 'Standar penilaian tidak terbaca', zh: '判讀標準讀取失敗', en: 'Could not read the interpretation standard' })}</p>
          <p className="mt-0.5">{text({ id: 'Warna dan hitungan di bawah sementara memakai standar dewasa umum, bukan target pasien ini. Ekspor dinonaktifkan sampai berhasil dibaca.', zh: '以下顏色與統計暫時以一般成人標準計算，不是這位照護對象的目標。讀取成功前停用匯出。', en: 'The colours and counts below temporarily use the general adult standard, not this person’s target. Export is disabled until it loads.' })}</p>
          {/* 判讀標準失敗時的重試會恢復血壓報告正確性，按鈕至少 44px 高。 */}
          <button type="button" className="mt-1 inline-flex min-h-11 items-center font-semibold underline" onClick={() => evaluator.reload()}>{text(common.retry)}</button>
        </div>
      )}

      {hasPreVisitError && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800" role="alert">
          <p className="font-semibold">{text({ id: 'Data sebelum kontrol tidak terbaca', zh: '就診前資料讀取失敗', en: 'Could not read pre-visit data' })}</p>
          <p className="mt-0.5">{text({ id: 'Riwayat medis terbaru dan ringkasan sebelum kontrol gagal dibaca sehingga tidak disertakan di bawah. Ekspor dinonaktifkan sampai berhasil dibaca.', zh: '無法讀取近期的醫療軌跡與就診前摘要資料，以下報告未含這些內容。讀取成功前停用匯出。', en: 'Recent medical trajectory and pre-visit summary data failed to load and are excluded below. Export is disabled until they load.' })}</p>
          <button type="button" className="mt-1 inline-flex min-h-11 items-center font-semibold underline" onClick={preVisitSources.reload}>{text(common.retry)}</button>
        </div>
      )}

      {hasMedicationError && (
        <div className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800" role="alert">
          <p className="font-semibold">{text({ id: 'Data obat tidak terbaca', zh: '用藥資料讀取失敗', en: 'Could not read medication data' })}</p>
          <p className="mt-0.5">{text({ id: 'Daftar obat saat ini atau riwayat perubahan obat gagal dibaca sehingga grafik dan laporan di bawah mungkin tidak lengkap. Ekspor dinonaktifkan sampai berhasil dibaca.', zh: '無法讀取目前藥單或藥單異動紀錄，以下圖表與報告可能未含完整用藥資訊。讀取成功前停用匯出。', en: 'Current medications or medication change history failed to load, so the chart and report below may be incomplete. Export is disabled until they load.' })}</p>
          <button type="button" className="mt-1 inline-flex min-h-11 items-center font-semibold underline" onClick={() => setMedicationReloadToken(token => token + 1)}>{text(common.retry)}</button>
        </div>
      )}

      {isOfflineData && (
        <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 text-xs text-amber-850 flex items-center gap-2" role="status">
          <Icon name="alert-triangle" className="h-5 w-5 shrink-0" />
          <div>
            <p className="font-semibold">{text({ id: 'Mode Offline', zh: '離線模式', en: 'Offline Mode' })}</p>
            <p className="mt-0.5 text-amber-600">{text({ id: 'Tidak ada internet. Menampilkan data cache.', zh: '目前無網路，顯示的是快取資料。', en: 'No internet connection. Showing cached data.' })}</p>
          </div>
        </div>
      )}

      {careRecipientType && careRecipientType !== 'human' && (
        <div className="rounded-xl bg-brand-50 border border-brand-200 p-3 text-xs text-slate-900 flex items-center gap-2">
          <Icon name="paw" className="h-5 w-5 shrink-0 text-brand-700" />
          <div>
            <p className="font-bold">{text({ id: 'Catatan Kesehatan Hewan', zh: '寵物健康與日常紀錄', en: 'Pet health and routine' })}</p>
            <p className="mt-0.5 text-slate-800">{text({ id: 'Tekanan darah hewan umumnya diukur di klinik veteriner. Gunakan aplikasi ini untuk memantau berat badan, jadwal obat, dan peristiwa kesehatan harian.', zh: '寵物血壓常規由獸醫師診所量測；家健錄為您聚焦體重變化、服藥紀錄與健康大事記。', en: 'Your pet’s blood pressure is routinely measured by your veterinarian’s office; your home health record keeps you focused on weight changes, medication records, and health memories.' })}</p>
          </div>
        </div>
      )}

      {/* 輸出工具列放在面板最上方（在錯誤／離線提示之後，讓使用者先看到資料狀態再按），
          不必捲過趨勢圖、統計卡與逐日明細才找得到「複製摘要」。 */}
      <ReportExportActions
        records={alignedRecords}
        subjectLabel={subjectLabel}
        selectedDays={days}
        canExport={canExport}
        isOfflineData={isOfflineData}
        cacheUpdatedAt={cacheUpdatedAt}
        trajectoryEvents={trajectoryEvents}
        trajectorySourceStatus={trajectorySourceStatus}
        preVisitBriefItems={preVisitBriefItems}
      />

      {alignedRecords.length === 0
        ? <p className="text-sm text-slate-500">{text({ id: 'Belum ada catatan tekanan darah pada rentang ini.', zh: '這個區間還沒有血壓紀錄。', en: 'No blood pressure records in this range yet.' })}</p>
        : <DashboardChart
            records={alignedRecords}
            days={days}
            subjectLabel={subjectLabel}
            isOfflineData={isOfflineData}
            medicationChanges={medicationChanges}
          />}

      <DashboardStatsCards summary={summary} />

      <PersonalBpBaselineCard
        key={patientId}
        patientId={patientId}
        isHumanPatient={isHumanPatient}
        refreshVersion={refreshVersion}
      />

      <RecordReport
        records={alignedRecords}
        subjectLabel={subjectLabel}
        selectedDays={days}
        isOfflineData={isOfflineData}
        cacheUpdatedAt={cacheUpdatedAt}
        currentMedications={currentMedications}
        trajectoryEvents={trajectoryEvents}
        trajectorySourceStatus={trajectorySourceStatus}
        preVisitBriefItems={preVisitBriefItems}
        briefAdoption={questionAdoptionEnabled ? briefAdoption : undefined}
      />
    </div>
  )
}
