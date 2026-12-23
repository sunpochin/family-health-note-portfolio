/*
檔案用途：只朗讀需求圖卡的固定詞句，處理本機語音、取消與晚到事件。
所在層：care-family hooks；不收錄音、不持久化、不呼叫遠端服務。
主要關聯：CommunicationBoard、communicationCards、Web Speech API。
*/
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Locale } from '../../../lib/i18n'
import { cardPhrase, selectLocalCardVoice, type CommunicationCardId } from '../components/communication/communicationCardData'

type SpeechStatus = 'idle' | 'speaking' | 'stopped' | 'finished' | 'failed'

function synthesis(): SpeechSynthesis | null {
  try {
    return typeof window !== 'undefined' && typeof window.SpeechSynthesisUtterance === 'function'
      ? window.speechSynthesis ?? null : null
  } catch { return null }
}

export function useCardSpeech(locale: Locale) {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([])
  const [status, setStatus] = useState<SpeechStatus>('idle')
  const active = useRef<{ engine: SpeechSynthesis; utterance: SpeechSynthesisUtterance } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const release = useCallback(() => {
    const previous = active.current
    // cancel 可能同步或延後觸發 error/end，必須先失效才能保護下一句的狀態。
    active.current = null
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
    if (previous) {
      previous.utterance.onend = null
      previous.utterance.onerror = null
      try { previous.engine.cancel() } catch { /* 不阻擋指圖與取消選取。 */ }
    }
  }, [])
  const stop = useCallback(() => { release(); setStatus('stopped') }, [release])
  const reset = useCallback(() => { release(); setStatus('idle') }, [release])

  useEffect(() => {
    const engine = synthesis()
    const refresh = () => {
      try { setVoices(engine?.getVoices() ?? []) } catch { setVoices([]) }
    }
    refresh()
    engine?.addEventListener('voiceschanged', refresh)
    const hide = () => { if (document.hidden) stop() }
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', stop)
    return () => {
      engine?.removeEventListener('voiceschanged', refresh)
      document.removeEventListener('visibilitychange', hide)
      window.removeEventListener('pagehide', stop)
      release()
    }
  }, [release, stop])

  // 語言改變不會自動播新句；必須先看新預覽，再親自按朗讀。
  useEffect(reset, [locale, reset])

  const speak = (id: CommunicationCardId) => {
    release()
    const engine = synthesis()
    const phrase = cardPhrase(id, locale)
    if (!engine || !phrase || document.hidden) { setStatus('failed'); return }
    try {
      // 點擊時重讀語音清單，避免清單更新後仍誤用舊的遠端或已移除語音。
      const voice = selectLocalCardVoice(engine.getVoices(), locale)
      if (!voice) { setVoices(engine.getVoices()); setStatus('failed'); return }
      const utterance = new window.SpeechSynthesisUtterance(phrase)
      utterance.voice = voice
      utterance.lang = voice.lang
      utterance.rate = 0.85
      active.current = { engine, utterance }
      const finish = (next: SpeechStatus) => {
        if (active.current?.utterance !== utterance) return
        release()
        setStatus(next)
      }
      utterance.onend = () => finish('finished')
      utterance.onerror = () => finish('failed')
      // 短句不應永遠停在「正在朗讀」；系統漏發事件時也能回到可重試的指圖模式。
      timer.current = setTimeout(() => finish('failed'), 20_000)
      setStatus('speaking')
      engine.speak(utterance)
    } catch { release(); setStatus('failed') }
  }

  return { status, available: Boolean(selectLocalCardVoice(voices, locale)), speak, stop, reset }
}
