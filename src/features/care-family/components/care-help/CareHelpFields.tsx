/*
檔案用途：求助新增與更正共用的三個輸入欄位。
所在層：care-family 畫面元件；不直接存取資料庫。
主要關聯：CareHelpPanel、CareHelpCard、careHelp.ts。
*/
import { useId } from 'react'
import { CARE_HELP_KINDS, type CareHelpDraft, type CareHelpKind } from '../../../../lib/careHelp'
import { useI18n } from '../../../../lib/i18n'
import { helpCopy, helpKinds } from './copy'


export function localCareHelpTime(value: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  // datetime-local 不含時區；先扣掉時差，避免編輯時把原本的本地時刻誤當成 UTC。
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 16)
}

export function CareHelpFields({ draft, onChange, disabled }: { draft: CareHelpDraft; onChange: (draft: CareHelpDraft) => void; disabled: boolean }) {
  const { text } = useI18n()
  const id = useId()
  return <fieldset disabled={disabled} className="space-y-3">
    <div><label className="mb-1 block font-bold" htmlFor={`${id}-kind`}>{text(helpCopy.type)}</label>
      <select id={`${id}-kind`} className="min-h-11 w-full rounded-xl border-2 border-control-border bg-white px-3 py-2 text-base text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-700" value={draft.kind} onChange={event => onChange({ ...draft, kind: event.target.value as CareHelpKind })}>
        {CARE_HELP_KINDS.map(kind => <option key={kind} value={kind}>{text(helpKinds[kind])}</option>)}
      </select>
    </div>
    {/* 明確最小高度與高對比外框，讓手機輸入區不依賴瀏覽器的 rows／預設邊框。 */}
    <div><label className="mb-1 block font-bold" htmlFor={`${id}-details`}>{text(helpCopy.details)}</label>
      <textarea id={`${id}-details`} className="min-h-24 w-full rounded-xl border-2 border-control-border bg-white px-3 py-2 text-base text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-700" maxLength={500} required placeholder={text(helpCopy.placeholder)} value={draft.details} onChange={event => onChange({ ...draft, details: event.target.value })} />
    </div>
    <div><label className="mb-1 block font-bold" htmlFor={`${id}-time`}>{text(helpCopy.neededAt)}</label>
      <input id={`${id}-time`} className="min-h-11 w-full rounded-xl border-2 border-control-border bg-white px-3 py-2 text-base text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-700" type="datetime-local" value={draft.neededAt} onChange={event => onChange({ ...draft, neededAt: event.target.value })} />
    </div>
  </fieldset>
}
