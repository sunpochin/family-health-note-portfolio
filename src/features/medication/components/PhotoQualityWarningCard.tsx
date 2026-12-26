/*
檔案用途：藥袋拍照在送出 AI 辨識前被本機品質預檢攔截時，顯示三語重拍建議與「仍然送出」逃生門的純函式警示卡。
所在層：src/features/medication/components；純展示函式，不持有狀態或發起網路請求。
主要關聯：MedicationAiDraftSection.tsx（於 !demo && qualityWarning && !isProcessing 時直接呼叫渲染）、
src/lib/medication/medicationPhotoQuality.ts（PhotoQualityIssue 列舉）。
*/
import { Icon } from '../../../components/ui/Icon'
import type { LocalizedText } from '../../../lib/i18n'
import type { PhotoQualityIssue } from '../../../lib/medication/medicationPhotoQuality'

const ISSUE_MESSAGES: Record<PhotoQualityIssue, LocalizedText> = {
  too_blurry: {
    id: 'Foto terlihat buram atau tidak fokus sehingga nama dan dosis obat sulit dibaca.',
    zh: '畫面偏模糊或失焦，藥名與劑量可能難以辨識。',
    en: 'The photo looks blurry or out of focus, so drug names and doses may be hard to read.',
  },
  too_dark: {
    id: 'Foto terlalu gelap. Nyalakan lampu atau pindah ke tempat yang lebih terang.',
    zh: '光線偏暗，建議開燈或移至明亮處再拍。',
    en: 'The lighting is too dark; turn on a light or move to a brighter spot.',
  },
  too_bright: {
    id: 'Foto terlalu silau atau memantulkan cahaya. Ubah sudut agar tulisan tetap jelas.',
    zh: '畫面反光或過亮，建議調整角度避開反光。',
    en: 'Glare or overexposure may hide text; adjust the angle to avoid reflections.',
  },
  low_resolution: {
    id: 'Resolusi foto terlalu rendah. Dekatkan kamera ke kemasan obat lalu foto ulang.',
    zh: '照片解析度過低，建議靠近藥袋重新拍攝。',
    en: 'The photo resolution is too low; move closer to the package and retake.',
  },
}

const WARNING_TITLE: LocalizedText = {
  id: 'Foto mungkin kurang jelas — sebaiknya foto ulang agar kuota AI tidak terbuang',
  zh: '照片可能不夠清楚，建議重拍以節省 AI 次數',
  en: 'Photo may be hard to read — retake to save your AI scans',
}

const QUOTA_SAFE_NOTE: LocalizedText = {
  id: 'Permintaan belum dikirim dan kuota AI hari ini belum terpakai.',
  zh: '尚未送出辨識，也尚未扣除今日 AI 辨識次數。',
  en: 'Nothing was sent yet, and no AI scan quota has been used.',
}

// 刻意採用純函式（不使用 React hooks），讓 MedicationAiDraftSection 直接呼叫渲染時，
// tests/unit/helpers/elementTree.ts 能攤平並斷言所有按鈕與三語文案，比照 DraftField 慣例。
export function PhotoQualityWarningCard({
  issues,
  text,
  onRetakeCamera,
  onChooseLibrary,
  onProceedAnyway,
}: {
  issues: PhotoQualityIssue[]
  text: (value: LocalizedText) => string
  onRetakeCamera: () => void
  onChooseLibrary: () => void
  onProceedAnyway: () => void
}) {
  return (
    <div role="alert" className="space-y-3 rounded-2xl border-2 border-amber-400 bg-amber-50 p-4 shadow-sm">
      <div className="space-y-1">
        <p className="flex items-start gap-2 text-sm font-black text-amber-950">
          <Icon name="alert-triangle" className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
          <span>{text(WARNING_TITLE)}</span>
        </p>
        <p className="text-xs font-bold text-emerald-900">{text(QUOTA_SAFE_NOTE)}</p>
      </div>
      <ul className="list-disc space-y-1 pl-5 text-xs font-semibold text-amber-900">
        {issues.map(issue => (
          <li key={issue}>{text(ISSUE_MESSAGES[issue])}</li>
        ))}
      </ul>
      <div className="grid gap-2 sm:grid-cols-3">
        <button
          type="button"
          onClick={onRetakeCamera}
          className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl bg-brand-700 px-3 py-2 text-xs font-bold text-white transition-colors hover:bg-emerald-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-700"
        >
          <Icon name="camera" className="h-4 w-4 shrink-0" />
          {text({ id: 'Foto ulang', zh: '重新拍照', en: 'Retake photo' })}
        </button>
        <button
          type="button"
          onClick={onChooseLibrary}
          className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-800 transition-colors hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-700"
        >
          <Icon name="image" className="h-4 w-4 shrink-0" />
          {text({ id: 'Pilih foto lain', zh: '重選照片', en: 'Choose another' })}
        </button>
        <button
          type="button"
          onClick={onProceedAnyway}
          className="inline-flex min-h-11 items-center justify-center rounded-xl border border-amber-500 bg-white px-3 py-2 text-xs font-bold text-amber-950 transition-colors hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-700"
        >
          {text({ id: 'Tetap kirim', zh: '仍然送出辨識', en: 'Send anyway' })}
        </button>
      </div>
    </div>
  )
}
