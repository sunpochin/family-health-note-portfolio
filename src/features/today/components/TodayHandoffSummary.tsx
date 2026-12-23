/*
檔案用途：在今天頁按需展開三語交班摘要，讓家屬核對事實、未知與待協助。
所在層：today 畫面組合；關閉或切換身分即卸載摘要。
主要關聯：TodayPage、useTodayHandoff、HandoffSourceDetails、handoffCopy。
*/
import { useState } from 'react'
import { useI18n } from '../../../lib/i18n'
import { useTodayHandoff } from '../hooks/useTodayHandoff'
import { HandoffChangeItem, HandoffEntryItem, HandoffHelpItem, HandoffSourceSection, handoffTime } from './HandoffSourceDetails'
import { helpCopy } from '../../care-family/components/care-help/copy'
import { handoffCopy as copy } from './handoffCopy'

const buttonClass = 'min-h-11 rounded-xl border border-brand-200 px-3 py-2 font-bold text-brand-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-700 disabled:opacity-50'

type Props = { patientId: string; userId: string; onOpenHistory: () => void; onOpenHelp: () => void }

function HandoffContents({ patientId, userId, onOpenHistory, onOpenHelp }: Props) {
  const { text } = useI18n()
  const [previousDay, setPreviousDay] = useState(false)
  const state = useTodayHandoff(patientId, userId, previousDay)
  return <div className="mt-3 space-y-4" aria-live="polite">
    <div className="flex flex-wrap gap-2">
      <button type="button" className={buttonClass} aria-pressed={!previousDay} onClick={() => setPreviousDay(false)}>{text(copy.today)}</button>
      <button type="button" className={buttonClass} aria-pressed={previousDay} onClick={() => setPreviousDay(true)}>{text(copy.previous)}</button>
      <button type="button" className={buttonClass} disabled={state.status === 'loading'} onClick={() => { void state.refresh() }}>{text(copy.refresh)}</button>
    </div>
    <p className="text-sm text-slate-600">{state.date} · {text(copy.boundary)}</p>
    {state.checkedAt && <p className="text-sm text-slate-600">{text(copy.checkedAt)}: {handoffTime(state.checkedAt)}</p>}
    <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">{text(copy.limits)}</p>
    {state.status !== 'ready' && <p role={state.status === 'error' || state.status === 'forbidden' ? 'alert' : 'status'}>{text(copy[state.status])}</p>}
    {state.data && <>
      <HandoffSourceSection title={text(copy.changes)} source={state.data.changes}>
        <ul className="space-y-2">{state.data.changes.rows.map(row => <HandoffChangeItem key={row.id} row={row} />)}</ul>
      </HandoffSourceSection>
      <HandoffSourceSection title={text(copy.entries)} source={state.data.entries}>
        <ul className="space-y-2">{state.data.entries.rows.map(row => <HandoffEntryItem key={row.id} row={row} />)}</ul>
      </HandoffSourceSection>
      <button type="button" className={buttonClass} onClick={onOpenHistory}>{text(copy.historyPage)}</button>
      <p className="text-sm text-slate-600">{text(copy.helpNow)}</p>
      <HandoffSourceSection title={text(copy.help)} source={state.data.help} empty={text(helpCopy.empty)}>
        <ul className="space-y-2">{state.data.help.rows.map(row => <HandoffHelpItem key={row.id} row={row} />)}</ul>
      </HandoffSourceSection>
      <button type="button" className={buttonClass} onClick={onOpenHelp}>{text(copy.helpPage)}</button>
    </>}
  </div>
}

export function TodayHandoffSummary({ patientId, userId, onOpenHistory, onOpenHelp }: Props) {
  const { text } = useI18n()
  const [open, setOpen] = useState(false)
  return <section aria-label={text(copy.title)} className="mb-4 break-words rounded-3xl border border-brand-200 bg-white p-5 shadow-sm">
    <h2 className="text-lg font-black">{text(copy.title)}</h2>
    <p className="my-2 text-slate-700">{text(copy.intro)}</p>
    <button type="button" className={buttonClass} aria-expanded={open} onClick={() => setOpen(value => !value)}>{text(open ? copy.close : copy.open)}</button>
    {open && <HandoffContents key={`${patientId}:${userId}`} patientId={patientId} userId={userId} onOpenHistory={onOpenHistory} onOpenHelp={onOpenHelp} />}
  </section>
}
