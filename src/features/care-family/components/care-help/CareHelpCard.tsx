/*
檔案用途：呈現一件求助、接手者與結果，提供保留歷史的補充、更正及結案。
所在層：care-family 畫面元件；實際權限與狀態轉移由 RPC 驗證。
主要關聯：CareHelpPanel、CareHelpFields、useCareHelp。
*/
import { useId, useState } from 'react'
import { makeCareHelpCommand, type CareHelpAction, type CareHelpCommand, type CareHelpDraft, type CareHelpRequest } from '../../../../lib/careHelp'
import { useI18n } from '../../../../lib/i18n'
import { CareHelpFields, localCareHelpTime } from './CareHelpFields'
import { CareHelpButton } from './CareHelpButton'
import { helpActions, helpCopy, helpKinds, helpStatuses } from './copy'

export function CareHelpCard({ request, userId, canRecord, locked, onRun, onInvalid }: {
  request: CareHelpRequest; userId: string; canRecord: boolean; locked: boolean
  onRun: (command: CareHelpCommand, onSuccess: () => void) => void; onInvalid: () => void
}) {
  const { text, locale } = useI18n()
  const noteId = useId()
  const [note, setNote] = useState('')
  const [editTarget, setEditTarget] = useState<CareHelpRequest | null>(null)
  const [draft, setDraft] = useState<CareHelpDraft>({ kind: request.kind, details: request.details, neededAt: localCareHelpTime(request.needed_at) })
  const closed = request.status === 'completed' || request.status === 'cancelled'
  const canClaim = request.status === 'open' || (request.status === 'claimed' && !request.assignee_available)
  const canComplete = request.status === 'claimed' && (request.claimed_by === userId || request.created_by === userId)
  const actor = (uid: string | null, name: string | null) => uid === userId ? text(helpCopy.you) : name ?? text(uid ? helpCopy.member : helpCopy.formerMember)
  const time = (value: string) => new Intl.DateTimeFormat(locale === 'zh' ? 'zh-TW' : locale === 'id' ? 'id-ID' : 'en', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value))
  const act = (action: CareHelpAction) => {
    try {
      const command = makeCareHelpCommand(request.patient_id, action, action === 'edit' ? editTarget ?? request : request, action === 'edit' ? draft : undefined, ['reply', 'complete', 'cancel', 'reopen'].includes(action) ? note : undefined)
      onRun(command, () => { setNote(''); if (action === 'edit') setEditTarget(null) })
    } catch { onInvalid() }
  }
  return <article className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4" aria-label={request.details}>
    <div className="flex flex-wrap items-start justify-between gap-2">
      <h3 className="font-black text-slate-900">{text(helpKinds[request.kind])}</h3>
      <span className="rounded-lg bg-slate-100 px-2 py-1 text-sm font-bold">{text(helpStatuses[request.status])}</span>
    </div>
    <p className="whitespace-pre-wrap break-words text-base">{request.details}</p>
    {request.needed_at && <p className="text-sm">{text(helpCopy.neededAt)}: {time(request.needed_at)}</p>}
    <p className="text-sm text-slate-600">{text(helpCopy.creator)}: {actor(request.created_by, request.creator_name)} · {time(request.created_at)}</p>
    {/* 未經接手就取消的事項沒有前接手者，不能把空 UID 誤稱為已離開的成員。 */}
    {(request.claimed_by || request.status === 'claimed' || request.status === 'completed') && <p className="text-sm font-bold">{text(helpCopy.assignee)}: {actor(request.claimed_by, request.assignee_name)}</p>}
    {request.status === 'claimed' && !request.assignee_available && <p className="text-sm font-bold text-amber-800">{text(helpCopy.reassign)}</p>}
    {request.history.filter(event => event.note).slice(-1).map(event => <div key={event.command_id} className="rounded-xl bg-slate-50 p-3">
      <p className="whitespace-pre-wrap break-words">{event.note}</p>
      <p className="mt-1 text-sm text-slate-600">{actor(event.actor_user_id, event.actor_name)} · {time(event.happened_at)}</p>
    </div>)}
    {canRecord && <>
      <div className="flex flex-wrap gap-2">
        {canClaim && <CareHelpButton type="button" primary disabled={locked} onClick={() => act('claim')}>{text(helpActions.claim)}</CareHelpButton>}
        {request.status === 'claimed' && request.claimed_by === userId && <CareHelpButton type="button" disabled={locked} onClick={() => act('release')}>{text(helpActions.release)}</CareHelpButton>}
        <CareHelpButton type="button" disabled={locked} onClick={() => {
          // 更正綁定「開始編輯時」的版本，背景刷新不能替使用者默默接受別人的修改。
          setEditTarget(request); setDraft({ kind: request.kind, details: request.details, neededAt: localCareHelpTime(request.needed_at) })
        }}>{text(helpActions.edit)}</CareHelpButton>
      </div>
      {editTarget && <form className="space-y-3 rounded-xl bg-slate-50 p-3" onSubmit={event => { event.preventDefault(); act('edit') }}>
        <CareHelpFields draft={draft} onChange={setDraft} disabled={locked} />
        <div className="flex flex-wrap gap-2"><CareHelpButton type="submit" primary disabled={locked}>{text(helpCopy.saveEdit)}</CareHelpButton>
          <CareHelpButton type="button" disabled={locked} onClick={() => setEditTarget(null)}>{text(helpCopy.close)}</CareHelpButton></div>
      </form>}
      <div className="space-y-2">
        <label className="block font-bold" htmlFor={noteId}>{text(helpCopy.note)}</label>
        <textarea id={noteId} maxLength={500} disabled={locked} className="min-h-20 w-full rounded-xl border-2 border-control-border bg-white px-3 py-2 text-base text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-700" value={note} onChange={event => setNote(event.target.value)} />
        <div className="flex flex-wrap gap-2">
          <CareHelpButton type="button" disabled={locked || !note.trim()} onClick={() => act('reply')}>{text(helpActions.reply)}</CareHelpButton>
          {canComplete && <CareHelpButton type="button" primary disabled={locked || !note.trim()} onClick={() => act('complete')}>{text(helpActions.complete)}</CareHelpButton>}
          <CareHelpButton type="button" disabled={locked || !note.trim()} onClick={() => act(closed ? 'reopen' : 'cancel')}>{text(helpActions[closed ? 'reopen' : 'cancel'])}</CareHelpButton>
        </div>
      </div>
    </>}
    <details className="text-sm"><summary className="min-h-11 cursor-pointer py-3 font-bold">{text(helpCopy.history)}</summary>
      <ol className="space-y-3 border-l-2 border-slate-200 pl-3">
        {request.history.map(event => <li key={event.command_id}>
          <p className="font-bold">{text(helpActions[event.action])} · {actor(event.actor_user_id, event.actor_name)}</p>
          <p>{time(event.happened_at)} · {text(helpStatuses[event.status])}</p>
          {(event.action === 'create' || event.action === 'edit') && <p className="whitespace-pre-wrap break-words">{text(helpKinds[event.kind])}: {event.details}{event.needed_at ? ` · ${time(event.needed_at)}` : ''}</p>}
          {event.note && <p className="whitespace-pre-wrap break-words">{event.note}</p>}
        </li>)}
      </ol>
    </details>
  </article>
}
