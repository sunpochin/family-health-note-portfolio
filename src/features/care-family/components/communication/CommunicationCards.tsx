/*
檔案用途：每日照護的需求圖卡入口，以身分與病人切換銷毀暫存選取及朗讀。
所在層：care-family 元件；沿用呼叫端已選定的照護對象，不新增授權或資料存取。
主要關聯：DailyCarePage、CommunicationBoard；收起時卸載並停止語音。
*/
import { useId, useRef, useState } from 'react'
import { Icon } from '../../../../components/ui/Icon'
import { useI18n } from '../../../../lib/i18n'
import { CommunicationBoard } from './CommunicationBoard'
import { cardCopy as copy } from './communicationCardData'

export function CommunicationCards({ patientId, userScope }: { patientId: string; userScope: string }) {
  // key 在邊界而非 effect 才能避免切換後第一幀顯示前一位的需求；不把身分送進朗讀層。
  return <CommunicationEntry key={`${userScope}:${patientId}`} />
}

function CommunicationEntry() {
  const { locale, text } = useI18n()
  const [open, setOpen] = useState(false)
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  return <section aria-label={text(copy.entry)} className="rounded-2xl border border-slate-300 bg-white p-4">
    <button ref={trigger} type="button" aria-expanded={open} aria-controls={`${id}-board`} onClick={() => setOpen(!open)} className="flex min-h-14 w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-xl font-bold text-brand-700 focus-visible:outline-2 focus-visible:outline-brand-700">
      <Icon name="message-circle" className="h-8 w-8 shrink-0" />{text(copy.entry)}
    </button>
    {open && <div id={`${id}-board`} className="mt-3 space-y-4">
      {/* 切換 App 語言代表換人操作；清除暫存需求並停止朗讀，不保留另一位的上下文。 */}
      <CommunicationBoard key={locale} />
      <button type="button" onClick={() => { setOpen(false); trigger.current?.focus() }} className="min-h-14 w-full rounded-xl border-2 border-slate-500 bg-white px-4 py-3 text-lg font-bold text-ink focus-visible:outline-2 focus-visible:outline-brand-700">{text(copy.close)}</button>
    </div>}
  </section>
}
