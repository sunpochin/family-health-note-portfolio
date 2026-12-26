/*
檔案用途：將血壓原始紀錄整理成每日列表與結構化報告（含列印版面）；CSV／GPT 輸出按鈕已拆到 ReportExportActions，放在面板頂端好按。
所在層：src/components；由血壓模組的近期趨勢與封存對象唯讀歷史頁共用的報告內容元件。
主要關聯：由 BloodPressureReportPanel 傳入紀錄，使用 lib/recordReport 計算模型，並以 VitalReading 與 PulseReading 呈現固定生命徵象樣式。
*/
import { MedicationHoldSummary } from '../../medication/components/MedicationHoldSummary'
import { useMemo, useState, type ReactNode } from 'react'
import dayjs from 'dayjs'
import 'dayjs/locale/id'
import 'dayjs/locale/zh-tw'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import type { BpRecord } from '../../../types/database'
import { Icon } from '../../../components/ui/Icon'
import { ALERT_BAR_CLASS, ALERT_ICON, ALERT_SOFT_CHIP_CLASS, alertLabelText, alertTone } from '../../../lib/alertPresentation'
import { useBpEvaluator, type StandardAwareEvaluation } from '../hooks/useBpEvaluator'
import { countHighBpAlerts, countLowBpAlerts, SESSION_LABELS } from '../../../lib/dashboardStats'
import { buildRecordReportModel, bpStandardsUsed, reportWindow, REPORT_TIMEZONE } from '../../../lib/recordReport'
import { formatDoseAmountLocalized, formatMedicationDisplayName, type MedicationPlanView } from '../../../lib/medication/medications'
import { compareMedicationSlots, medicationSlotText } from '../../../lib/medication/medicationSchedule'
import { PulseReading, VitalReading } from './VitalReading'
import { TrajectorySection } from './TrajectorySection'
import { PreVisitBriefSection } from './PreVisitBriefSection'
import { type LocalizedText, useI18n } from '../../../lib/i18n'
import { CARE_DAY_START_HOUR } from '../../../lib/careDay'
import { PrintSourceFooter } from '../../../components/system/PrintSourceFooter'
import type { TrajectoryEvent } from '../../../lib/medicalTrajectory'
import type { PreVisitSourceStatuses } from '../../../lib/preVisitSources'
import type { PreVisitBriefItem } from '../../../lib/preVisitBrief'
import type { PreVisitBriefAdoption } from '../hooks/useAddBriefToVisitQuestions'

// 元件可能被測試或 lazy-load 單獨載入，不能依賴 recordReport 的副作用先註冊 .tz()。
dayjs.extend(utc)
dayjs.extend(timezone)

type RecordFilter = 'all' | 'flagged'

const DEFAULT_TRAJECTORY_SOURCE_STATUS: PreVisitSourceStatuses = { medicationChanges: 'ok', timelineEntries: 'ok', dueReminders: 'ok' }

export function RecordReport({ records, subjectLabel, selectedDays, isOfflineData, cacheUpdatedAt, currentMedications = [], trajectoryEvents = [], trajectorySourceStatus = DEFAULT_TRAJECTORY_SOURCE_STATUS, preVisitBriefItems = null, briefAdoption }: {
  records: BpRecord[]
  subjectLabel: string
  selectedDays: number
  isOfflineData: boolean
  cacheUpdatedAt: string | null
  currentMedications?: MedicationPlanView[]
  trajectoryEvents?: TrajectoryEvent[]
  trajectorySourceStatus?: PreVisitSourceStatuses
  // null＝隱藏就診前摘要（例如非人類病人）；陣列（含空陣列）＝依規則引擎結果呈現，見 PreVisitBriefSection。
  preVisitBriefItems?: PreVisitBriefItem[] | null
  // 照護閉環 T4（issue #948）：帶入時每個有提問的摘要項目顯示「加入問題清單」按鈕；唯讀路徑省略。
  briefAdoption?: PreVisitBriefAdoption
}) {
  const { locale, text } = useI18n()
  const evaluator = useBpEvaluator()
  const [filter, setFilter] = useState<RecordFilter>('all')
  const model = useMemo(() => buildRecordReportModel(records, evaluator.resolver), [records, evaluator.resolver])
  // 定期藥依時段分組方便對照藥袋；「需要時」藥效不固定時段，另外整段列出，不能混進固定時段分組誤導成規律服藥。
  const scheduledMedicationGroups = useMemo(() => {
    const groups = new Map<string, MedicationPlanView[]>()
    for (const plan of currentMedications) {
      if (plan.as_needed) continue
      groups.set(plan.schedule_slot, [...(groups.get(plan.schedule_slot) ?? []), plan])
    }
    return [...groups.entries()].sort(([left], [right]) => compareMedicationSlots(left, right))
  }, [currentMedications])
  const asNeededMedications = useMemo(() => currentMedications.filter(plan => plan.as_needed), [currentMedications])
  const generatedAt = dayjs().tz(REPORT_TIMEZONE)
  const selectedWindow = reportWindow(selectedDays, generatedAt)
  const periodLabel = `${selectedWindow.start.format('YYYY/MM/DD')} 04:00 – ${selectedWindow.end.format('YYYY/MM/DD')} ${String(CARE_DAY_START_HOUR).padStart(2, '0')}:00`
  const measurementPeriodLabel = model.startAt && model.endAt
    ? `${dayjs(model.startAt).tz(REPORT_TIMEZONE).format('YYYY/MM/DD HH:mm')} – ${dayjs(model.endAt).tz(REPORT_TIMEZONE).format('YYYY/MM/DD HH:mm')}`
    : '—'
  // R5：報告表頭要說出這份報告依據哪一（幾）份標準。跨越標準變更日時會列出兩份，
  // 不是只印現在那一份——醫師看到「偏高」必須知道是對著哪一組目標講的。
  const standardsUsed = bpStandardsUsed(model.chronological, evaluator.resolver)
  const hasRecords = records.length > 0
  const average = model.summary.avgSystolic == null || model.summary.avgDiastolic == null
    ? '—'
    : <VitalReading systolic={model.summary.avgSystolic} diastolic={model.summary.avgDiastolic} showPulse={false} showUnits={false} />
  const morningAverage = model.morningSummary.avgSystolic == null || model.morningSummary.avgDiastolic == null
    ? '—'
    : <VitalReading systolic={model.morningSummary.avgSystolic} diastolic={model.morningSummary.avgDiastolic} showPulse={false} showUnits={false} />
  const eveningAverage = model.eveningSummary.avgSystolic == null || model.eveningSummary.avgDiastolic == null
    ? '—'
    : <VitalReading systolic={model.eveningSummary.avgSystolic} diastolic={model.eveningSummary.avgDiastolic} showPulse={false} showUnits={false} />

  return (
    <div className="space-y-4 record-report-container">
      {/* 依據照護使用者需求，將「每日紀錄」（Detail harian）獨立為最上方的專屬卡片區塊，與「結構化報告」（Untuk dokter & GPT）拆開，讓看護與家屬在進入頁面時能優先瀏覽與對照逐筆血壓明細。 */}
      <section className="daily-records-section rounded-3xl border border-slate-200 bg-white p-4 shadow-[0_8px_30px_rgba(15,23,42,0.06)]" aria-labelledby="daily-records-title">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            {/* 繁體中文註解：Dashboard 已用 h1，明細與日期依序降為 h2/h3，讓讀屏器不會跳過層級。 */}
            <h2 id="daily-records-title" className="text-base font-extrabold tracking-tight text-slate-950">{text({ id: 'Detail harian', zh: '每日紀錄', en: 'Daily Record' })}</h2>
          </div>
          {/* 繁體中文註解：篩選鈕群組的底色是 slate-100，未選中按鈕的字若用 slate-500 只有 4.35:1，低於 WCAG AA 要求的 4.5:1（slate-500 在白底 4.76、slate-50 底 4.55 才過，換到 slate-100 就掉下去）。所以未選中改 slate-600（實測約 6.9:1）；選中的白底按鈕維持 slate-950。只改色階，不動篩選邏輯與文案。 */}
          <div className="print-hidden inline-flex self-start rounded-lg bg-slate-100 p-1" aria-label={text({ id: 'Saring catatan', zh: '篩選紀錄', en: 'Filter records' })}>
            {([
              ['all', text({ id: `Semua ${model.summary.recordCount}`, zh: `全部 ${model.summary.recordCount}`, en: `All ${model.summary.recordCount}` })],
              ['flagged', text({ id: `Perlu dilihat ${model.flaggedCount}`, zh: `需留意 ${model.flaggedCount}`, en: `${model.flaggedCount} need attention` })],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={filter === value}
                onClick={() => setFilter(value)}
                className={`min-h-11 rounded-lg px-3 text-xs print:text-[11px] font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-700 ${filter === value ? 'bg-white text-slate-950 shadow-sm' : 'text-slate-600'}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {!hasRecords && (
          <div className="mt-4 rounded-xl border border-dashed border-slate-300 px-4 py-8 text-center">
            <p className="text-sm font-semibold text-slate-700">{text({ id: 'Belum ada data', zh: '目前沒有資料', en: 'No data available' })}</p>
            <p className="mt-1 text-xs text-slate-500">{text({ id: 'Pilih rentang lain atau tambah catatan.', zh: '請切換區間或新增紀錄。', en: 'Select another range or add records.' })}</p>
          </div>
        )}

        {hasRecords && filter === 'flagged' && model.flaggedCount === 0 && (
          <p className="mt-4 rounded-xl bg-emerald-50 px-4 py-5 text-center text-sm font-semibold text-emerald-800">
            {text({ id: 'Tidak ada catatan yang ditandai', zh: '此期間沒有系統標記紀錄', en: 'There are no system flag records for this period' })}
          </p>
        )}

        <div className="mt-3 space-y-3">
          {model.dailyGroups.map(group => (
            <article key={group.date} className={`record-day overflow-hidden rounded-xl border border-slate-200 ${filter === 'flagged' && group.flaggedCount === 0 ? 'record-filter-hidden' : ''}`} aria-labelledby={`day-${group.date}`}>
              <div className="flex items-center justify-between gap-3 bg-slate-50 px-3 py-2.5">
                <div>
                  <h3 id={`day-${group.date}`} className="text-xs font-extrabold text-slate-900">
                    {/* 星期與月份名稱要跟著三個 locale 各自格式化；英文過去落到印尼文（例如「Jum」）。 */}
                    {dayjs.tz(`${group.date} 04:00:00`, REPORT_TIMEZONE).locale(locale === 'zh' ? 'zh-tw' : locale === 'id' ? 'id' : 'en').format(locale === 'zh' ? 'YYYY/MM/DD（ddd）' : 'ddd, DD MMM YYYY')}
                  </h3>
                  <p className="mt-0.5 text-xs print:text-[10px] text-slate-500">{text({ id: `${group.summary.recordCount} catatan`, zh: `${group.summary.recordCount} 筆紀錄`, en: `${group.summary.recordCount} records` })}</p>
                </div>
                <div className="text-right">
                  <p className="text-xs print:text-[10px] text-slate-500">{text({ id: 'Rata-rata', zh: '當日平均', en: 'Average for the day' })}</p>
                  {group.summary.avgSystolic != null && group.summary.avgDiastolic != null && <VitalReading systolic={group.summary.avgSystolic} diastolic={group.summary.avgDiastolic} showPulse={false} className="text-sm font-extrabold text-slate-900" />}
                </div>
              </div>
              {/* 繁體中文註解（issue #1162）：這一列欄位標題與下方明細列的單位字（mmHg／bpm）原本是 slate-400，
                  白底只有約 2.6:1，sm 以上與列印頁都看得到；統一改 slate-500（白底 4.76:1）。 */}
              <div className="hidden grid-cols-[minmax(7rem,0.8fr)_minmax(6rem,0.7fr)_minmax(5rem,0.5fr)_minmax(10rem,1.6fr)] gap-3 border-y border-slate-100 px-3 py-2 text-xs print:text-[10px] font-bold uppercase tracking-wide text-slate-500 sm:grid">
                <span>{text({ id: 'Waktu', zh: '時間', en: 'Time' })}</span><span>{text({ id: 'Tekanan', zh: '血壓', en: 'Blood pressure' })}</span><span>{text({ id: 'Pulse', zh: '心跳', en: 'Heart rate' })}</span><span>{text({ id: 'Tanda sistem', zh: '系統提示', en: 'System note' })}</span>
              </div>
              <ul className="divide-y divide-slate-100">
                {group.records.map(record => (
                  <RecordRow
                    key={record.id}
                    record={record}
                    hiddenOnScreen={filter === 'flagged' && evaluator.evaluateAt(record.systolic, record.diastolic, record.pulse, record.measured_at).level === 'normal'}
                  />
                ))}
              </ul>
            </article>
          ))}
        </div>
      </section>

      {/* 結構化報告卡片獨立收納醫師與 GPT 匯出選項、時段平均與極值統計 */}
      <section className="record-report rounded-3xl border border-slate-200 bg-white p-4 shadow-[0_8px_30px_rgba(15,23,42,0.06)]" aria-labelledby="record-report-title">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <p className="text-xs print:text-[10px] font-bold uppercase tracking-[0.16em] text-brand-700">{text({ id: 'Laporan terstruktur', zh: '結構化報告', en: 'Structured report' })}</p>
            <h2 id="record-report-title" className="mt-1 text-lg font-extrabold tracking-tight text-slate-950">{text({ id: 'Untuk dokter & GPT', zh: '醫師與 GPT 版', en: 'For doctor & GPT' })}</h2>
            <p className="mt-1 text-xs text-slate-500">{subjectLabel} · {periodLabel} · {REPORT_TIMEZONE} (UTC+8)</p>
            <p className="mt-1 text-xs print:text-[11px] text-slate-500">{text({ id: 'Data tersedia:', zh: '實際首末筆：', en: 'Actual first and last strokes:' })}{measurementPeriodLabel}</p>
            {/*
              R5：印出「偏高／正常」的地方必須同時印出依據哪一份標準。
              這一行是整份報告最容易被漏掉、後果最嚴重的一行——醫師看到「偏高」卻不知道判讀基準是
              110–120 還是一般成人的 135/85，會做出不同的處置決定。
              standardsUsed 逐筆解析後去重，所以跨越標準變更日的報告會印出兩份而不是一份。
            */}
            {standardsUsed.length > 0 && (
              <p className="mt-1 text-xs print:text-[11px] font-semibold text-slate-600">
                {text({ id: 'Standar penilaian:', zh: '判讀標準：', en: 'Interpretation standard:' })}{' '}
                {standardsUsed.map(label => text(label)).join(text({ id: ' dan ', zh: '、', en: ' and ' }))}
              </p>
            )}
          </div>
          <div className="record-report-print-only hidden text-right text-xs text-slate-500">
            <p className="font-semibold text-slate-800">{text({ id: 'Catatan tekanan darah rumah', zh: '居家血壓紀錄', en: 'Home Blood Pressure Record' })}</p>
            <p>{text({ id: 'Dibuat:', zh: '產生時間：', en: 'Generated: ' })}{dayjs().tz(REPORT_TIMEZONE).format('YYYY/MM/DD HH:mm')}</p>
          </div>
        </div>

        {isOfflineData && (
          <div className="mt-3 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs print:text-[11px] leading-relaxed text-amber-900" role="status">
            <p className="font-bold">{text({ id: 'Data cache offline', zh: '離線快取資料', en: 'Offline cached data' })}</p>
            <p>
              {text({ id: 'Terakhir sinkron:', zh: '最後同步：', en: 'Last synced:' })}{cacheUpdatedAt ? dayjs(cacheUpdatedAt).tz(REPORT_TIMEZONE).format('YYYY/MM/DD HH:mm:ss') : text({ id: 'Tidak diketahui', zh: '未知', en: 'None known.' })}。{text({ id: 'Data mungkin bukan yang terbaru.', zh: '內容可能不是最新資料。', en: 'Content may not be up-to-date.' })}
            </p>
          </div>
        )}

        <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-4">
          <SummaryCard label={text({ id: 'Rata-rata', zh: '逐筆平均', en: 'Average' })} value={average} detail={<><PulseReading pulse={model.summary.avgPulse} className="text-xs print:text-[10px]" /> · n={model.summary.recordCount}</>} />
          <SummaryCard label={text({ id: 'Pagi', zh: '早上平均', en: 'Morning average' })} value={morningAverage} detail={`n=${model.morningSummary.recordCount}`} />
          <SummaryCard label={text({ id: 'Malam', zh: '晚間平均', en: 'Evening Average' })} value={eveningAverage} detail={`n=${model.eveningSummary.recordCount}`} />
          <SummaryCard
            label={text({ id: 'Perlu dilihat', zh: '需留意', en: 'Needs attention' })}
            value={String(model.flaggedCount)}
            // 統一透過 dashboardStats helper 納入 off-target／below-target，避免需留意總數與 ↑↓ 明細自相矛盾。
            detail={`↑ ${countHighBpAlerts(model.summary.alertCounts)} · ↓ ${countLowBpAlerts(model.summary.alertCounts)} · ♥ ${model.summary.pulseWarningCount}`}
            tone={model.flaggedCount > 0 ? 'amber' : 'emerald'}
          />
        </div>
        <p className="mt-2 text-xs print:text-[10px] leading-relaxed text-slate-500">
          {text({ id: `Rata-rata dihitung per catatan; sesi diperkirakan dari waktu ukur; data tersedia pada ${model.daysWithRecords}/${selectedDays} hari terpilih.`, zh: `平均按每筆紀錄計算；時段由量測時間推算；選取期間有 ${model.daysWithRecords}/${selectedDays} 天有紀錄。`, en: `Averages use each record; sessions are estimated from measurement times; data is available on ${model.daysWithRecords} of ${selectedDays} selected days.` })}
        </p>

        {hasRecords && (
          <div className="mt-4 grid gap-2 sm:grid-cols-2" aria-label={text({ id: 'Nilai ekstrem', zh: '極值事件', en: 'Extreme event' })}>
            <ExtremeReading label={text({ id: 'Sistolik tertinggi', zh: '最高收縮壓', en: 'Highest systolic' })} record={model.highestSystolic} />
            <ExtremeReading label={text({ id: 'Diastolik terendah', zh: '最低舒張壓', en: 'Lowest diastolic' })} record={model.lowestDiastolic} />
          </div>
        )}

        <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3">
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs font-bold text-slate-800">{text({ id: 'Waktu ukur', zh: '量測時段分布', en: 'Measurement time distribution' })}</p>
            <p className="text-xs print:text-[10px] text-slate-500">n={model.summary.recordCount}</p>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-5">
            {(['pagi', 'siang', 'malam1', 'malam2', 'malam3'] as const).map(session => (
              <div key={session} className="rounded-lg bg-white px-2 py-2 text-center ring-1 ring-inset ring-slate-200 last:col-span-2 sm:last:col-span-1">
                <p className="text-xs print:text-[10px] text-slate-500">{text(SESSION_LABELS[session])}</p>
                <p className="mt-0.5 text-sm font-extrabold tabular-nums text-slate-900">{model.summary.sessionCounts[session]}</p>
              </div>
            ))}
          </div>
        </div>

        {/* 就診當下最有用的是「現在正在吃什麼」；跟血壓數據放在同一份可列印報告，看診時不用切換分頁。 */}
        {currentMedications.length > 0 && (
          <div className="mt-4 rounded-xl border border-slate-200 bg-white p-3" aria-labelledby="current-medications-title">
            <p id="current-medications-title" className="text-xs print:text-[10px] font-bold uppercase tracking-[0.16em] text-brand-700">{text({ id: 'Daftar obat saat ini', zh: '目前藥單', en: 'Current medications' })}</p>
            <div className="mt-2 space-y-2">
              {scheduledMedicationGroups.map(([slot, plans]) => (
                <div key={slot}>
                  <p className="text-xs print:text-[10px] font-bold text-slate-500">{text(medicationSlotText(slot))}</p>
                  <ul className="mt-1 space-y-0.5">
                    {plans.map(plan => (
                      <li key={plan.id} className="text-xs print:text-[11px] text-slate-800">
                        {formatMedicationDisplayName(plan.medication, locale)} · {formatDoseAmountLocalized(plan.dose_amount, plan.medication.dosage_form, locale)}
                        {plan.dose_count > 1 ? ` × ${plan.dose_count}` : ''}
                        {/* 報告只列醫囑，不以某次血壓代替當次服藥確認。 */}
                        <MedicationHoldSummary rule={plan.holdRule} />
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              {asNeededMedications.length > 0 && (
                <div>
                  <p className="text-xs print:text-[10px] font-bold text-slate-500">{text({ id: 'Bila perlu', zh: '需要時服用', en: 'As needed' })}</p>
                  <ul className="mt-1 space-y-0.5">
                    {asNeededMedications.map(plan => (
                      <li key={plan.id} className="text-xs print:text-[11px] text-slate-800">
                        {formatMedicationDisplayName(plan.medication, locale)} · {formatDoseAmountLocalized(plan.dose_amount, plan.medication.dosage_form, locale)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 放在「目前藥單」之後、「資料限制」之前：就診前夕最有用的順序是先看現在吃什麼，
            再看這段期間改了什麼，最後才是這份報告本身的限制（issue #684，S1）。 */}
        <TrajectorySection events={trajectoryEvents} sourceStatus={trajectorySourceStatus} />

        {/* 放在「近期醫療軌跡」之後、「資料限制」之前：先看歷史脈絡，再看規則引擎整理出的對照與提問
            （issue #686，S2）。preVisitBriefItems 為 null 時完全不渲染，用於非人類病人隱藏此區塊。 */}
        {preVisitBriefItems !== null && <PreVisitBriefSection items={preVisitBriefItems} sourceStatus={trajectorySourceStatus} adoption={briefAdoption} />}

        <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-3 text-xs print:text-[11px] leading-relaxed text-amber-900">
          <p className="font-bold">{text({ id: 'Batas data', zh: '資料限制', en: 'Data limits' })}</p>
          <p className="mt-1">{text({ id: 'Hanya berisi tekanan darah, denyut, dan waktu. Tidak memuat gejala, posisi, alat, waktu obat, atau pasangan pengukuran yang terkonfirmasi.', zh: '僅含血壓、心跳與時間；不含症狀、姿勢、裝置、服藥時間或可確認的雙次量測配對。', en: 'Blood pressure, heartbeat, and time only; no symptoms, posture, device, medication time, or identifiable double-measurement pairing.' })}</p>
          <p className="mt-1 font-semibold">{text({ id: 'Tanda sistem bukan diagnosis. Jangan ubah obat tanpa dokter.', zh: '系統提示不是診斷，請勿自行調藥。', en: 'System alerts are not diagnoses. Do not adjust medication without a doctor.' })}</p>
        </div>
        <PrintSourceFooter />
      </section>
    </div>
  )
}

function SummaryCard({ label, value, detail, tone = 'slate' }: {
  label: string
  value: ReactNode
  detail: ReactNode
  tone?: 'slate' | 'amber' | 'emerald'
}) {
  const styles = tone === 'amber'
    ? 'border-amber-200 bg-amber-50 text-amber-950'
    : tone === 'emerald'
      ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
      : 'border-slate-200 bg-slate-50 text-slate-950'
  return (
    <div className={`rounded-xl border p-3 ${styles}`}>
      <p className="text-xs print:text-[10px] font-bold text-current opacity-65">{label}</p>
      <div className="mt-1 text-xl font-black tabular-nums">{value}</div>
      <div className="mt-1 text-xs print:text-[10px] font-semibold opacity-70">{detail}</div>
    </div>
  )
}

function ExtremeReading({ label, record }: { label: string; record: BpRecord | null }) {
  if (!record) return null
  return (
    <div className="rounded-xl border border-slate-200 px-3 py-3">
      <p className="text-xs print:text-[10px] font-bold text-slate-500">{label}</p>
      <VitalReading systolic={record.systolic} diastolic={record.diastolic} pulse={record.pulse} className="mt-1 text-lg font-black text-slate-950" unitClassName="text-slate-500" />
      <p className="mt-1 text-xs print:text-[10px] text-slate-500">{dayjs(record.measured_at).tz(REPORT_TIMEZONE).format('YYYY/MM/DD HH:mm')}</p>
    </div>
  )
}

function compactRecordStatus(evaluation: StandardAwareEvaluation): LocalizedText {
  const labels: Record<string, LocalizedText> = {
    danger_high: { id: 'Darurat', zh: '極高危險', en: 'Extremely High Hazard' },
    cukup_tinggi: { id: 'Tinggi', zh: '明顯偏高', en: 'Significantly higher' },
    tinggi: { id: 'Tinggi', zh: '偏高', en: 'Somewhat high' },
    observasi: { id: 'Awasi', zh: '偏高觀察', en: 'Over-observation' },
    danger_low: { id: 'Sangat rendah', zh: '明顯偏低', en: 'Significantly low' },
    warning_low: { id: 'Rendah', zh: '偏低', en: 'Somewhat low' },
    diastolic_low: { id: 'N · D rendah', zh: '正常・低壓低', en: 'Normal/Low Low Pressure' },
    normal_low: { id: 'N · rendah', zh: '正常・偏低', en: 'Normal/Low' },
    normal: { id: 'Normal', zh: '正常', en: 'Normal' },
    normal_default: { id: 'Normal', zh: '正常', en: 'Normal' },
    // 目標制模板的四個新等級。手機欄位只有一行，所以縮到最短但保留「往哪一邊」這個可行動訊息，
    // 不能只留顏色——灰階列印與紅綠色盲下顏色本來就傳不到。
    on_target: { id: 'Sesuai target', zh: '在目標內', en: 'On target' },
    off_target: { id: 'Di atas target', zh: '超出目標', en: 'Above target' },
    below_target: { id: 'Di bawah target', zh: '低於目標', en: 'Below target' },
    diastolic_below_ref: { id: 'D di bawah acuan', zh: '低壓低於參考', en: 'D below reference' },
  }
  // 沒有縮寫的規則 key 退回完整標籤；完整標籤帶推播用的 emoji，畫面上要剝掉（issue #1153）。
  const base = labels[evaluation.bpRule.key] ?? alertLabelText(evaluation.labels)

  // 手機欄位必須同列，將規則名稱縮短但保留「偏高／偏低／心跳快」等可行動訊息，不能只留下顏色或省略風險。
  if (!evaluation.pulseWarning) return base
  return {
    id: `${base.id} · Nadi↑`,
    zh: `${base.zh}・心跳快`, en: `${base.en} · Fast heartbeat`,
  }
}

function RecordRow({ record, hiddenOnScreen }: { record: BpRecord; hiddenOnScreen: boolean }) {
  const { text } = useI18n()
  const evaluator = useBpEvaluator()
  // 每一列都用**它自己的** measured_at 解析標準，所以跨越標準變更日的那一天，
  // 同一份報告裡上下兩列可以合法地依不同標準判讀——那正是生效日期化的目的。
  const evaluation = evaluator.evaluateAt(record.systolic, record.diastolic, record.pulse, record.measured_at)
  const compactStatus = compactRecordStatus(evaluation)
  const statusLabel = alertLabelText(evaluation.labels)
  const tone = alertTone(evaluation)
  // 紙本走淺底（實心深紅會吃墨、家用印表機容易糊成一塊黑），但保留同一組左側色條，
  // 四階的視覺階梯在灰階列印下仍然成立。
  const statusStyle = `${ALERT_SOFT_CHIP_CLASS[tone]} ${ALERT_BAR_CLASS[tone]}`

  // 手機欄寬：時間 2.75rem 放得下「00:00」再留間距，不再跟收縮壓黏在一起；血壓 4.5rem 容納「180/110」；
  // 心跳至少 2rem、間距 1.5、標籤 px-1 是擠出來的空間，讓四字中文標籤（偏高觀察）不會從字中間斷行。
  // 心跳欄用 max-content 而非固定寬：三位數心跳（≥100，正是要看清楚的異常值）會比 2rem 寬，固定寬會壓到狀態標籤；
  // 每列是獨立 grid，只有那一列的狀態標籤往右讓幾 px，時間與血壓欄仍上下對齊。
  return (
    <li className={`record-row grid grid-cols-[2.75rem_4.5rem_minmax(2rem,max-content)_minmax(0,1fr)] items-center gap-x-1.5 px-2.5 py-2 sm:grid-cols-[minmax(7rem,0.8fr)_minmax(6rem,0.7fr)_minmax(5rem,0.5fr)_minmax(10rem,1.6fr)] sm:gap-3 sm:px-3 sm:py-3 ${hiddenOnScreen ? 'record-filter-hidden' : ''}`}>
      <div className="whitespace-nowrap">
        <time className="text-sm font-extrabold tabular-nums text-slate-950" dateTime={record.measured_at}>
          {dayjs(record.measured_at).tz(REPORT_TIMEZONE).format('HH:mm')}
        </time>
      </div>
      <VitalReading systolic={record.systolic} diastolic={record.diastolic} showPulse={false} showUnits={false} className="whitespace-nowrap text-sm font-black text-slate-950 sm:text-sm" unitClassName="text-slate-500" />
      {/* 375px 手機上這一列只有約 245px：「bpm」單位會把心跳欄撐到 56px、擠壓到狀態標籤。手機版藏單位，
          ♥ 圖示與紫色已標明是心跳（讀屏器仍會念「心跳」）；sm 以上與列印頁寬足夠，照常顯示 bpm。 */}
      <PulseReading pulse={record.pulse} className="whitespace-nowrap text-xs print:text-[11px] font-bold text-slate-950" unitClassName="hidden text-slate-500 sm:inline" />
      {/* 狀態是照護者判斷下一步的主要線索，因此維持至少 12px；允許換行避免印尼文長標籤造成手機水平溢出。 */}
      {/* issue #1153：emoji 換成 SVG 圖示（inline-block＋align 讓它跟換行後的第一行文字對齊），
          完整標籤的 emoji 留給推播，畫面與 aria-label 都用剝掉 emoji 的文字，讀屏器不會念出「紅色圓圈」。 */}
      <span aria-label={text(statusLabel)} className={`min-w-0 whitespace-normal rounded-md px-1 py-1 text-xs print:text-[10px] font-bold leading-tight ${statusStyle} sm:justify-self-start sm:px-2 sm:leading-snug`}>
        <Icon name={ALERT_ICON[tone]} className="mr-0.5 inline-block h-3.5 w-3.5 shrink-0 align-[-0.2em]" />
        <span className="sm:hidden">{text(compactStatus)}</span>
        <span className="hidden sm:inline">{text(statusLabel)}</span>
      </span>
    </li>
  )
}
