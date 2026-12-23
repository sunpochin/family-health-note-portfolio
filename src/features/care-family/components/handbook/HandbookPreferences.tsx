/*
檔案用途：顯示有來源的照顧偏好與可撤銷的編輯草稿，紙本只讀保存值。
所在層：care-family/handbook；不自行推定寫入權限。
主要關聯：CareHandbookPage、useCareHandbook、careHandbook、copy。
*/
import { useId, useState } from 'react'
import dayjs from 'dayjs'
import { HANDBOOK_CATEGORIES, HANDBOOK_SOURCES, emptyPreference, validPreference, type HandbookPreferences as Preferences, type PreferenceDraft, type HandbookCategory, type HandbookOrigin } from '../../../../lib/careHandbook'
import { useI18n } from '../../../../lib/i18n'
import { handbookCopy as copy, categoryCopy, sourceCopy } from './copy'

export function HandbookPreferences({ data, locked = false, onSubmit }: {
  data: Preferences; locked?: boolean; onSubmit?: (draft: PreferenceDraft, remove?: boolean) => Promise<boolean>
}) {
  const { text } = useI18n()
  const fieldId = useId()
  const [draft, setDraft] = useState<PreferenceDraft | null>(null)
  const [invalid, setInvalid] = useState(false)
  const editable = Boolean(data.can_record && onSubmit)
  const submit = async (remove = false) => {
    if (!draft || !onSubmit || locked) return
    if (!remove && !validPreference(draft)) { setInvalid(true); return }
    if (remove && !window.confirm(text(copy.confirmRemove))) return
    if (await onSubmit(draft, remove)) { setDraft(null); setInvalid(false) }
  }
  return <section className="mt-5" aria-label={text(copy.preferences)}>
    <h2 className="text-lg font-bold">{text(copy.preferences)}</h2>
    <p className="mt-1 text-sm text-slate-600">{text(copy.preferenceHelp)}</p>
    {onSubmit && !data.can_record && <p className="mt-2 text-sm text-slate-600">{text(copy.readonly)}</p>}
    <div className="mt-3 space-y-3">
      {HANDBOOK_CATEGORIES.map(category => <section key={category} className="care-handbook-section care-handbook-preferences rounded-2xl border border-slate-200 bg-white p-4">
        <h3 className="font-bold">{text(categoryCopy[category])}</h3>
        {data.preferences.filter(p => p.category === category).length === 0 && <p className="mt-2 text-sm text-slate-600">{text(copy.unknown)}</p>}
        {/* 本人意願排前面，但不刪除不同來源；衝突要交給照護者核對，不能由系統裁決。 */}
        {[...data.preferences].filter(p => p.category === category).sort((a, b) => Number(b.source === 'self') - Number(a.source === 'self')).map(preference => <article key={preference.id} className="mt-3 break-words">
          <p className="whitespace-pre-wrap">{preference.content}</p>
          <p className="mt-1 text-sm text-slate-600">{text(copy.source)}：{text(sourceCopy[preference.source])}{preference.source_note ? ` · ${preference.source_note}` : ''}</p>
          <p className="text-sm text-slate-600">{text(copy.updated)}：{dayjs(preference.updated_at).tz('Asia/Taipei').format('YYYY-MM-DD HH:mm')}</p>
          {editable && <button type="button" disabled={locked} className="print-hidden mt-1 min-h-11 rounded-xl px-3 text-sm font-bold text-brand-700 focus-visible:ring-2 focus-visible:ring-brand-700 disabled:opacity-60" onClick={() => { setDraft({ ...preference }); setInvalid(false) }}>{text(copy.edit)}</button>}
        </article>)}
      </section>)}
    </div>
    {editable && <button type="button" disabled={locked} className="print-hidden mt-3 min-h-11 rounded-xl bg-brand-700 px-4 py-2 font-bold text-white disabled:opacity-60" onClick={() => { setDraft(emptyPreference()); setInvalid(false) }}>{text(copy.add)}</button>}
    {editable && draft && <form className="print-hidden mt-4 space-y-3 rounded-2xl border border-slate-200 bg-white p-4" onSubmit={event => { event.preventDefault(); void submit() }}>
      {/* 標籤獨立於欄位，避免文字內容與選項混入輔助工具讀到的欄位名稱。 */}
      <div>
        <label htmlFor={`${fieldId}-category`} className="block text-sm font-bold">{text(copy.category)}</label>
        <select id={`${fieldId}-category`} className="mt-1 min-h-11 w-full rounded-xl border-2 border-control-border px-3" value={draft.category} disabled={locked} onChange={event => setDraft({ ...draft, category: event.target.value as HandbookCategory })}>
          {HANDBOOK_CATEGORIES.map(category => <option key={category} value={category}>{text(categoryCopy[category])}</option>)}
        </select>
      </div>
      <div>
        <label htmlFor={`${fieldId}-content`} className="block text-sm font-bold">{text(copy.content)}</label>
        <textarea id={`${fieldId}-content`} className="mt-1 min-h-32 w-full rounded-xl border-2 border-control-border p-3" value={draft.content} disabled={locked} required maxLength={2000} onChange={event => setDraft({ ...draft, content: event.target.value })} />
      </div>
      <div>
        <label htmlFor={`${fieldId}-source`} className="block text-sm font-bold">{text(copy.source)}</label>
        <select id={`${fieldId}-source`} className="mt-1 min-h-11 w-full rounded-xl border-2 border-control-border px-3" value={draft.source} disabled={locked} onChange={event => setDraft({ ...draft, source: event.target.value as HandbookOrigin })}>
          {HANDBOOK_SOURCES.map(source => <option key={source} value={source}>{text(sourceCopy[source])}</option>)}
        </select>
      </div>
      <div>
        <label htmlFor={`${fieldId}-note`} className="block text-sm font-bold">{text(copy.sourceNote)}</label>
        <input id={`${fieldId}-note`} className="mt-1 min-h-11 w-full rounded-xl border-2 border-control-border px-3" value={draft.source_note} disabled={locked} maxLength={240} onChange={event => setDraft({ ...draft, source_note: event.target.value })} />
      </div>
      {invalid && <p role="alert" className="text-sm text-danger-700">{text(copy.invalid)}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={locked} className="min-h-11 rounded-xl bg-brand-700 px-4 py-2 font-bold text-white disabled:opacity-60">{text(copy.save)}</button>
        <button type="button" disabled={locked} className="min-h-11 rounded-xl border border-slate-200 px-4 py-2" onClick={() => { setDraft(null); setInvalid(false) }}>{text(copy.cancel)}</button>
        {draft.revision !== null && <button type="button" disabled={locked} className="min-h-11 rounded-xl px-4 py-2 text-danger-700" onClick={() => { void submit(true) }}>{text(copy.remove)}</button>}
      </div>
    </form>}
  </section>
}
