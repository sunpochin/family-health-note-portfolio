/*
檔案用途：讓長輩以大字圖卡面對面表達需求，先預覽、再手動朗讀。
所在層：care-family 呈現元件；選取與語言只存在本次開啟的記憶體。
主要關聯：CommunicationCards、communicationCards、useCardSpeech。
*/
import { useId, useState } from 'react'
import { Icon } from '../../../../components/ui/Icon'
import { useI18n, type Locale } from '../../../../lib/i18n'
import { useCardSpeech } from '../../hooks/useCardSpeech'
import { CARD_LANGUAGES, CARD_LANGUAGE_NAMES, CARD_LANGUAGE_TAGS, COMMUNICATION_CARDS, cardCopy as copy, type CommunicationCardId } from './communicationCardData'

export function CommunicationBoard() {
  const { locale, text } = useI18n()
  const [displayLanguage, setDisplayLanguage] = useState<Locale>(locale)
  const [speechLanguage, setSpeechLanguage] = useState<Locale>(locale)
  const [selected, setSelected] = useState<CommunicationCardId | null>(null)
  const speech = useCardSpeech(speechLanguage)
  const id = useId()
  const card = COMMUNICATION_CARDS.find(item => item.id === selected)
  const choose = (next: CommunicationCardId | null) => {
    // 誤觸取消或改選都立即停聲，不把前一張的晚到聲音當成新需求。
    speech.reset()
    setSelected(next)
  }

  return (
    <div className="space-y-4">
      <p className="text-lg text-ink">{text(copy.instruction)}</p>
      <p className="text-base text-ink-muted">{text(copy.boundary)}</p>
      {/* 沿用統一的高對比欄位邊框，讓低視力使用者也能辨認可切換語言的位置。 */}
      <div className="grid gap-3 sm:grid-cols-2">
        <label htmlFor={`${id}-display`} className="block min-w-0 text-base font-bold text-ink">
          {text(copy.displayLanguage)}
          <select id={`${id}-display`} value={displayLanguage} onChange={event => { speech.reset(); setDisplayLanguage(event.target.value as Locale) }} className="mt-1 min-h-12 w-full rounded-xl border-2 border-control-border bg-white px-3 text-base focus-visible:outline-2 focus-visible:outline-brand-700">
            {CARD_LANGUAGES.map(language => <option key={language} value={language}>{text(CARD_LANGUAGE_NAMES[language])}</option>)}
          </select>
        </label>
        <label htmlFor={`${id}-speech`} className="block min-w-0 text-base font-bold text-ink">
          {text(copy.speechLanguage)}
          <select id={`${id}-speech`} value={speechLanguage} onChange={event => { speech.reset(); setSpeechLanguage(event.target.value as Locale) }} className="mt-1 min-h-12 w-full rounded-xl border-2 border-control-border bg-white px-3 text-base focus-visible:outline-2 focus-visible:outline-brand-700">
            {CARD_LANGUAGES.map(language => <option key={language} value={language}>{text(CARD_LANGUAGE_NAMES[language])}</option>)}
          </select>
        </label>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" lang={CARD_LANGUAGE_TAGS[displayLanguage]}>
        {COMMUNICATION_CARDS.map(item => (
          <button key={item.id} type="button" aria-pressed={selected === item.id} onClick={() => choose(item.id)} className={`flex min-h-36 min-w-0 flex-col items-center justify-center gap-2 rounded-2xl border-2 p-3 text-center text-2xl font-bold leading-snug focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700 ${selected === item.id ? 'border-brand-700 bg-brand-50 text-ink' : 'border-slate-500 bg-white text-ink'}`}>
            <Icon name={item.icon} className="h-12 w-12 shrink-0" />
            <span className="break-words">{item.label[displayLanguage]}</span>
            {selected === item.id && <span className="flex items-center gap-1 text-base"><Icon name="check-circle" className="h-5 w-5" />{copy.selected[displayLanguage]}</span>}
          </button>
        ))}
      </div>
      <div aria-live="polite" aria-atomic="true" className="rounded-2xl border-2 border-brand-700 bg-brand-50 p-4 text-ink">
        {card ? <>
          <p className="text-base font-bold" lang={CARD_LANGUAGE_TAGS[displayLanguage]}>{copy.selected[displayLanguage]}</p>
          <p className="mt-2 text-3xl font-black leading-snug" lang={CARD_LANGUAGE_TAGS[displayLanguage]}>{card.phrase[displayLanguage]}</p>
          <p className="mt-4 text-base font-bold">{text(copy.preview)}</p>
          <p className="mt-1 text-2xl font-bold" lang={CARD_LANGUAGE_TAGS[speechLanguage]}>{card.phrase[speechLanguage]}</p>
        </> : <p className="text-xl font-bold">{text(copy.none)}</p>}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <button type="button" onClick={() => choose(null)} disabled={!card} className="min-h-14 rounded-xl border-2 border-slate-500 bg-white px-4 py-3 text-lg font-bold text-ink disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-brand-700">{text(copy.clear)}</button>
        <button type="button" onClick={() => { if (selected) speech.speak(selected) }} disabled={!card || !speech.available || speech.status === 'speaking'} className="min-h-14 rounded-xl bg-brand-700 px-4 py-3 text-lg font-bold text-white disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700">{text(copy.play)}</button>
        <button type="button" onClick={speech.stop} disabled={speech.status !== 'speaking'} className="min-h-14 rounded-xl border-2 border-slate-500 bg-white px-4 py-3 text-lg font-bold text-ink disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-brand-700">{text(copy.stop)}</button>
      </div>
      <p role="status" className="text-base font-bold text-ink">{!speech.available ? text(copy.unavailable) : speech.status === 'idle' ? '' : text(copy[speech.status])}</p>
      <p className="text-base text-ink-muted">{text(copy.privacy)}</p>
    </div>
  )
}
