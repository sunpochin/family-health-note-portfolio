/*
檔案用途：提供有來源的照顧偏好、當班事實與重新驗權後的交接列印。
所在層：care-family 頁面；設定頁傳入明確的 patient_id 與登入 UID。
主要關聯：useCareHandbook、handbook 元件、PrintSourceFooter、care-handbook-v2.md。
*/
import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { common, useI18n } from '../../../lib/i18n'
import type { HandbookSnapshot } from '../../../lib/careHandbookSnapshot'
import { PrintSourceFooter } from '../../../components/system/PrintSourceFooter'
import { useCareHandbook } from '../hooks/useCareHandbook'
import { HandbookPreferences } from '../components/handbook/HandbookPreferences'
import { HandbookMedication, handbookTime } from '../components/handbook/HandbookMedication'
import { HandbookFacts } from '../components/handbook/HandbookFacts'
import { handbookCopy as copy } from '../components/handbook/copy'

type Props = { patientId: string; patientName: string; userId?: string; demo?: boolean; onBack: () => void }

function HandbookHeading({ snapshot }: { snapshot: HandbookSnapshot }) {
  const { text } = useI18n()
  return <header className="space-y-1 break-words">
    <h1 className="text-xl font-black">{text(copy.title)}</h1>
    <p className="text-lg font-bold">{snapshot.preferences.patient_name}</p>
    <p className="text-sm text-slate-600">{text(copy.readAt)}：{handbookTime(snapshot.preferences.read_at)}</p>
    <p className="text-sm text-slate-600">{text(copy.day)}：{snapshot.careDate}</p>
  </header>
}

function ScopedHandbook({ patientId, patientName, userId = '', demo, onBack }: Props) {
  const { text } = useI18n()
  const { snapshot, loading, loadError, refresh, editorEpoch, submit, save } = useCareHandbook(patientId, userId, demo ? patientName : undefined)
  const [printSnapshot, setPrintSnapshot] = useState<HandbookSnapshot | null>(null)
  const [preparingPrint, setPreparingPrint] = useState(false)
  const alive = useRef(true)
  const printPermit = useRef(false)
  const printing = useRef(false)
  useEffect(() => {
    alive.current = true
    const before = () => {
      // Ctrl+P 沒有非同步驗權的機會；只有本頁按鈕剛取得的保存快照可以列印。
      if (!printPermit.current || !navigator.onLine) flushSync(() => setPrintSnapshot(null))
      printPermit.current = false
    }
    const after = () => { printPermit.current = false; setPrintSnapshot(null) }
    window.addEventListener('beforeprint', before); window.addEventListener('afterprint', after)
    return () => {
      alive.current = false; printPermit.current = false
      window.removeEventListener('beforeprint', before); window.removeEventListener('afterprint', after)
    }
  }, [])
  const print = async () => {
    if (printing.current) return
    printing.current = true; setPreparingPrint(true)
    try {
      const fresh = await refresh()
      if (!alive.current || !fresh || !navigator.onLine) return
      // 先完成 React 更新，瀏覽器才能取得完整唯讀文字；草稿元件不在列印樹中。
      printPermit.current = true
      flushSync(() => setPrintSnapshot(fresh))
      window.print()
    } finally {
      printPermit.current = false; printing.current = false
      if (alive.current) { setPrintSnapshot(null); setPreparingPrint(false) }
    }
  }
  const locked = loading || preparingPrint || save.status === 'saving'
  return <div className="mx-auto max-w-3xl space-y-4 p-4 text-slate-950">
    <div className="print-hidden">
      <div className="mb-4 flex flex-wrap gap-2">
        <button type="button" className="min-h-11 rounded-xl border border-slate-200 px-4 py-2" onClick={onBack}>{text(copy.back)}</button>
        <button type="button" disabled={locked} className="min-h-11 rounded-xl border border-slate-200 px-4 py-2 disabled:opacity-60" onClick={() => { void refresh() }}>{text(copy.reload)}</button>
        <button type="button" disabled={locked || !snapshot} className="min-h-11 rounded-xl bg-brand-700 px-4 py-2 font-bold text-white disabled:opacity-60" onClick={() => { void print() }}>{text(copy.print)}</button>
      </div>
      {loading && <p role="status">{text(common.loading)}</p>}
      {loadError && <p role="alert" className="text-danger-700">{text(loadError)}</p>}
      {snapshot && <>
        <HandbookHeading snapshot={snapshot} />
        <p className="mt-2 text-sm text-slate-600">{text(copy.printSaved)}</p>
        {demo && <p className="mt-2 text-sm text-slate-600">{text(copy.demo)}</p>}
        <HandbookPreferences key={editorEpoch} data={snapshot.preferences} locked={locked} onSubmit={submit} />
        {save.message && <p role={save.status === 'err' ? 'alert' : 'status'} className="mt-2 text-sm">{save.message}</p>}
        <HandbookMedication source={snapshot.medication} />
        <HandbookFacts snapshot={snapshot} />
      </>}
    </div>
    <div className="hidden care-handbook-print-only" data-testid="handbook-print">
      {printSnapshot ? <>
        <HandbookHeading snapshot={printSnapshot} />
        <p className="mt-2 text-sm">{text(copy.printSaved)}</p>
        <HandbookPreferences data={printSnapshot.preferences} />
        <HandbookMedication source={printSnapshot.medication} />
        <HandbookFacts snapshot={printSnapshot} />
        <PrintSourceFooter />
      </> : <p>{text(copy.printHint)}</p>}
    </div>
  </div>
}

export function CareHandbookPage(props: Props) {
  // 同一頁切病人或登入身分時直接卸載，舊的草稿、儲存回應與列印候選都不得沿用。
  return <ScopedHandbook key={`${props.patientId}:${props.userId ?? ''}:${Boolean(props.demo)}`} {...props} />
}
