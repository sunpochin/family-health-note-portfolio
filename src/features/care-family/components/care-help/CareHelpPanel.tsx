/*
檔案用途：今天頁的求助入口、家人接手看板與不依賴網路結果的緊急電話入口。
所在層：care-family 畫面組合；病人與登入者改變時卸載舊資料、草稿和在途請求。
主要關聯：TodayPage、useCareHelp、CareHelpCard、CareHelpFields。
*/
import { useState } from 'react'
import { emptyCareHelpDraft, makeCareHelpCommand, type CareHelpCommand } from '../../../../lib/careHelp'
import { useI18n } from '../../../../lib/i18n'
import { useCareHelp } from '../../hooks/useCareHelp'
import { CareHelpCard } from './CareHelpCard'
import { CareHelpFields } from './CareHelpFields'
import { CareHelpButton } from './CareHelpButton'
import { helpCopy } from './copy'

function CareHelpCreate({ patientId, locked, run, invalid }: { patientId: string; locked: boolean; run: (command: CareHelpCommand, onSuccess: () => void) => void; invalid: () => void }) {
  const { text } = useI18n()
  const [creating, setCreating] = useState(false)
  const [draft, setDraft] = useState(emptyCareHelpDraft)
  return <div className="space-y-3">
    <CareHelpButton type="button" primary disabled={locked} onClick={() => setCreating(true)}>{text(helpCopy.create)}</CareHelpButton>
    {creating && <form className="space-y-3 rounded-2xl border border-brand-200 bg-brand-50 p-4" onSubmit={event => {
      event.preventDefault()
      try { run(makeCareHelpCommand(patientId, 'create', undefined, draft), () => { setCreating(false); setDraft(emptyCareHelpDraft()) }) } catch { invalid() }
    }}>
      <CareHelpFields draft={draft} onChange={setDraft} disabled={locked} />
      <div className="flex flex-wrap gap-2"><CareHelpButton type="submit" primary disabled={locked}>{text(helpCopy.submit)}</CareHelpButton>
        <CareHelpButton type="button" disabled={locked} onClick={() => setCreating(false)}>{text(helpCopy.close)}</CareHelpButton></div>
    </form>}
  </div>
}

function CareHelpBoard({ patientId, userId, canRecord }: { patientId: string; userId: string; canRecord: boolean }) {
  const { text } = useI18n()
  const state = useCareHelp(patientId, userId)
  const writable = canRecord && Boolean(state.board?.can_record)
  const active = state.board?.requests.filter(request => request.status === 'open' || request.status === 'claimed') ?? []
  const closed = state.board?.requests.filter(request => request.status === 'completed' || request.status === 'cancelled') ?? []
  const card = (request: NonNullable<typeof state.board>['requests'][number]) => <CareHelpCard key={`${request.id}:${writable}`} request={request} userId={userId} canRecord={writable} locked={state.locked} onRun={state.run} onInvalid={state.invalid} />
  return <div className="mt-4 space-y-4">
    <div className="flex flex-wrap gap-2">
      <CareHelpButton type="button" disabled={state.loading || state.save.status === 'saving'} onClick={() => { void state.refresh() }}>{text(helpCopy.refresh)}</CareHelpButton>
    </div>
    {state.loading && <p role="status" className="text-sm text-slate-600">{text(helpCopy.loading)}</p>}
    {state.loadError && <p role="alert" className="rounded-xl bg-red-50 p-3 text-red-800">{text(state.loadError)}</p>}
    {state.save.status === 'saving' && <p role="status">{text(helpCopy.saving)}</p>}
    {state.feedback && state.save.status !== 'idle' && <p role={state.save.status === 'err' ? 'alert' : 'status'} className="rounded-xl bg-slate-100 p-3">{text(state.feedback)}</p>}
    {state.unknownResult && <CareHelpButton type="button" primary disabled={state.save.status === 'saving'} onClick={state.retry}>{text(helpCopy.retry)}</CareHelpButton>}
    {state.board && <>
      {!writable && <p className="text-sm text-slate-600">{text(helpCopy.readOnly)}</p>}
      {/* 讀取失敗或撤權便卸載表單，避免重新取得權限後又露出舊草稿。 */}
      {writable && <CareHelpCreate patientId={patientId} locked={state.locked} run={state.run} invalid={state.invalid} />}
      {active.length === 0 && <p className="text-slate-600">{text(helpCopy.empty)}</p>}
      {active.map(card)}
      {closed.length > 0 && <details><summary className="min-h-11 cursor-pointer py-3 font-bold">{text(helpCopy.closed)} ({closed.length})</summary><div className="space-y-3">{closed.map(card)}</div></details>}
    </>}
  </div>
}

export function CareHelpPanel({ patientId, userId = '', canRecord = false, demo = false }: { patientId: string; userId?: string; canRecord?: boolean; demo?: boolean }) {
  const { text } = useI18n()
  return <section className="mb-4 rounded-3xl border border-slate-200 bg-white p-5 shadow-sm" aria-label={text(helpCopy.title)}>
    <h2 className="text-lg font-black text-slate-900">{text(helpCopy.title)}</h2>
    <p className="mt-2">{text(helpCopy.intro)}</p>
    {/* 緊急電話不依賴看板讀取、登入或送出狀態，避免把等待家人回覆當成緊急處置。 */}
    <a className="mt-3 inline-flex min-h-11 items-center rounded-xl border border-red-200 px-3 py-2 font-bold text-red-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-700" href="tel:119">{text(helpCopy.emergency)}</a>
    <p className="mt-1 text-sm text-slate-600">{text(helpCopy.emergencyHint)}</p>
    <p className="mt-3 text-sm text-slate-600">{text(helpCopy.noNotification)}</p>
    {demo || !userId ? <p className="mt-4 text-slate-600">{text(helpCopy.demo)}</p>
      : <CareHelpBoard key={`${patientId}:${userId}`} patientId={patientId} userId={userId} canRecord={canRecord} />}
  </section>
}
