/*
檔案用途：於血壓報告面板呈現單一人類照護對象的「個人 28 日基準觀察」中性觀察卡（#1480 Track A）。
所在層：src/features/vitals/components；純觀察級呈現元件（tone='ok'），不觸發通知、不使用危險紅橘配色。
主要關聯：usePersonalBpBaseline、src/lib/personalBpBaseline.ts、BloodPressureReportPanel.tsx。
*/
import { Icon } from '../../../components/ui/Icon'
import { common, type LocalizedText, useI18n } from '../../../lib/i18n'
import { PERSONAL_BP_BASELINE_SECTION_TITLE } from '../../../lib/personalBpBaseline'
import type { PatientId } from '../../../types/ids'
import { usePersonalBpBaseline } from '../hooks/usePersonalBpBaseline'

const COPY = {
  loading: {
    id: 'Memuat observasi patokan pribadi 28 hari…',
    zh: '正在載入個人 28 日基準觀察…',
    en: 'Loading 28-day personal baseline observation…',
  },
  foreignMismatchTitle: {
    id: 'Data patokan pribadi tidak sesuai pasien',
    zh: '個人基準線資料對象不一致',
    en: 'Personal baseline data mismatch',
  },
  foreignMismatchBody: {
    id: 'Sebagian catatan 28 hari bukan milik pasien ini sehingga perbandingan patokan disembunyikan. Silakan muat ulang.',
    zh: '部分 28 日血壓紀錄不屬於目前照護對象，已隱藏基準對照，請重新載入。',
    en: 'Some 28-day blood pressure records do not belong to the current care recipient, so baseline comparison is hidden. Please reload.',
  },
  readFailedTitle: {
    id: 'Patokan pribadi 28 hari belum dapat dimuat',
    zh: '個人 28 日基準暫時無法讀取',
    en: 'Could not load 28-day personal baseline',
  },
  offlineCachedNotice: {
    id: 'Menampilkan data cadangan 28 hari di perangkat; catatan terbaru mungkin belum masuk.',
    zh: '目前顯示的是本機快取的 28 日基準資料，可能尚未包含剛新增的紀錄。',
    en: 'Showing cached 28-day baseline data on this device; your newest reading may not be included yet.',
  },
  footnote: {
    id: 'Hanya dibandingkan dengan catatan 28 hari perawatan orang ini sendiri; tidak mengirim notifikasi darurat dan tidak menggantikan standar penilaian tekanan darah.',
    zh: '僅與本人近 28 個照護日紀錄對照，不觸發緊急通知、亦不取代血壓判讀標準。',
    en: 'Compared only against this person’s own past 28 care days; never triggers emergency alerts and does not replace blood pressure standards.',
  },
} satisfies Record<string, LocalizedText>

export function PersonalBpBaselineCard({
  patientId,
  isHumanPatient,
  refreshVersion = 0,
}: {
  patientId: PatientId
  isHumanPatient: boolean
  refreshVersion?: number
}) {
  const { text } = useI18n()
  const { loading, error, hasForeignRecord, isOfflineData, evaluation, refetch } = usePersonalBpBaseline(patientId, {
    enabled: isHumanPatient,
    refreshVersion,
  })

  // 寵物照護對象血壓常規於獸醫院量測，與就診前摘要（PreVisitBrief）一致對非人類對象隱藏。
  if (!isHumanPatient) return null

  if (loading) {
    return (
      <section
        aria-label={text(PERSONAL_BP_BASELINE_SECTION_TITLE)}
        className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
      >
        <p role="status" className="text-xs font-medium text-slate-500">
          {text(COPY.loading)}
        </p>
      </section>
    )
  }

  if (hasForeignRecord) {
    return (
      <div className="rounded-2xl border border-red-200 bg-red-50 p-3.5 text-xs text-red-800" role="alert">
        <p className="font-semibold">{text(COPY.foreignMismatchTitle)}</p>
        <p className="mt-0.5">{text(COPY.foreignMismatchBody)}</p>
        <button
          type="button"
          className="mt-1 inline-flex min-h-11 items-center font-semibold underline"
          onClick={() => { void refetch() }}
        >
          {text(common.retry)}
        </button>
      </div>
    )
  }

  if (error !== null || evaluation === null) {
    return (
      <div className="rounded-2xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900" role="alert">
        <p className="font-semibold">{text(COPY.readFailedTitle)}</p>
        {error && <p className="mt-0.5">{error}</p>}
        <button
          type="button"
          className="mt-1 inline-flex min-h-11 items-center font-semibold underline"
          onClick={() => { void refetch() }}
        >
          {text(common.retry)}
        </button>
      </div>
    )
  }

  // ADR-014 決策三：視覺嚴守觀察級 tone='ok'（白底 slate 邊框與中性灰底徽章），絕不套用危險／警告紅橘色票。
  return (
    <section
      aria-labelledby="personal-bp-baseline-title"
      data-tone={evaluation.tone}
      data-status={evaluation.status}
      className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon name="stethoscope" className="h-4 w-4 shrink-0 text-slate-700" />
          <h3 id="personal-bp-baseline-title" className="text-sm font-extrabold tracking-tight text-slate-900">
            {text(evaluation.title)}
          </h3>
        </div>
        <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-bold text-slate-700">
          {text(evaluation.badge)}
        </span>
      </div>
      <p className="mt-2 text-sm leading-relaxed text-slate-700">
        {text(evaluation.observation)}
      </p>
      {isOfflineData && (
        <div
          role="status"
          className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
        >
          <span className="flex items-center gap-1.5 font-medium">
            <Icon name="alert-triangle" className="h-4 w-4 shrink-0" />
            <span>{text(COPY.offlineCachedNotice)}</span>
          </span>
          <button
            type="button"
            className="inline-flex min-h-11 items-center font-semibold underline"
            onClick={() => { void refetch() }}
          >
            {text(common.retry)}
          </button>
        </div>
      )}
      <p className="mt-2 border-t border-slate-100 pt-2 text-xs text-slate-600">
        {text(COPY.footnote)}
      </p>
    </section>
  )
}
