/*
檔案用途：驗證圖卡朗讀的取消、晚到事件、無語音及生命週期退路。
所在層：Bun hook tests；假語音引擎完全不發聲，不冒充實機語音驗收。
主要關聯：useCardSpeech、reactHookHarness、communicationCards.spec.ts。
*/
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import type { Locale } from '../../src/lib/i18n'

installReactHookHarness()
const { useCardSpeech } = await import('../../src/features/care-family/hooks/useCardSpeech')
const originalWindow = globalThis.window
const originalDocument = globalThis.document
class FakeUtterance {
  voice: SpeechSynthesisVoice | null = null
  lang = ''
  rate = 1
  onend: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(public text: string) {}
}
class FakeEngine extends EventTarget {
  voices = ['zh-TW', 'id-ID', 'en-US'].map(lang => ({ lang, localService: true, default: true }))
  spoken: FakeUtterance[] = []
  cancellations = 0
  throws = false
  getVoices() { return this.voices }
  speak(utterance: FakeUtterance) { if (this.throws) throw new Error('fixture'); this.spoken.push(utterance) }
  cancel() { this.cancellations++; this.spoken.at(-1)?.onerror?.() }
}
class FakeDocument extends EventTarget { hidden = false }
let engine: FakeEngine
let doc: FakeDocument
let browser: EventTarget

beforeEach(() => {
  engine = new FakeEngine()
  doc = new FakeDocument()
  browser = Object.assign(new EventTarget(), { speechSynthesis: engine, SpeechSynthesisUtterance: FakeUtterance })
  globalThis.document = doc as unknown as Document
  globalThis.window = browser as unknown as Window & typeof globalThis
})
afterEach(() => {
  if (originalWindow) globalThis.window = originalWindow
  else delete (globalThis as { window?: Window }).window
  if (originalDocument) globalThis.document = originalDocument
  else delete (globalThis as { document?: Document }).document
})

test('never auto-plays and reads only the selected fixed phrase with an explicit local voice', () => {
  const view = renderHook(() => useCardSpeech('id'))
  expect(view.current.available).toBe(true)
  expect(engine.spoken).toHaveLength(0)
  view.act(() => view.current.speak('toilet'))
  expect(engine.spoken[0].text).toBe('Saya ingin ke toilet.')
  expect(engine.spoken[0].lang).toBe('id-ID')
  expect(engine.spoken[0].voice?.localService).toBe(true)
  engine.spoken[0].onend!()
  expect(view.current.status).toBe('finished')
  view.unmount()
})

test('stopping and replacing invalidate even saved callbacks from the previous sentence', () => {
  const view = renderHook(() => useCardSpeech('zh'))
  view.act(() => view.current.speak('pain'))
  const lateEnd = engine.spoken[0].onend!
  const lateError = engine.spoken[0].onerror!
  view.act(() => { view.current.stop(); view.current.speak('cold') })
  lateEnd(); lateError()
  expect(view.current.status).toBe('speaking')
  expect(engine.spoken[1].text).toBe('我覺得冷。')
  view.act(() => view.current.reset())
  expect(view.current.status).toBe('idle')
  expect(engine.cancellations).toBe(2)
  view.unmount()
})

test('language changes, backgrounding, pagehide and unmount cancel the active speech', () => {
  let locale: Locale = 'zh'
  const view = renderHook(() => useCardSpeech(locale))
  view.act(() => view.current.speak('hot'))
  locale = 'en'; view.rerender()
  expect(engine.cancellations).toBe(1)
  expect(engine.spoken).toHaveLength(1)
  view.act(() => view.current.speak('hot'))
  doc.hidden = true; doc.dispatchEvent(new Event('visibilitychange'))
  expect(view.current.status).toBe('stopped')
  view.act(() => view.current.speak('hot'))
  expect(engine.spoken).toHaveLength(2)
  doc.hidden = false
  view.act(() => view.current.speak('hot'))
  browser.dispatchEvent(new Event('pagehide'))
  expect(view.current.status).toBe('stopped')
  view.act(() => view.current.speak('hot'))
  const late = engine.spoken.at(-1)!.onend!
  view.unmount(); late()
  expect(engine.cancellations).toBe(4)
})

test('remote-only and missing APIs leave picture communication available without speaking', () => {
  engine.voices = [{ lang: 'en-US', localService: false, default: true }]
  const view = renderHook(() => useCardSpeech('en'))
  expect(view.current.available).toBe(false)
  view.act(() => view.current.speak('family'))
  expect(engine.spoken).toHaveLength(0)
  view.unmount()
  globalThis.window = new EventTarget() as unknown as Window & typeof globalThis
  const missing = renderHook(() => useCardSpeech('en'))
  expect(missing.current.available).toBe(false)
  missing.act(() => missing.current.speak('yes'))
  expect(missing.current.status).toBe('failed')
  missing.unmount()
})

test('late voice inventory enables reading; a removed local voice is checked again at playback', () => {
  engine.voices = []
  const view = renderHook(() => useCardSpeech('en'))
  expect(view.current.available).toBe(false)
  engine.voices = [{ lang: 'en-US', localService: true, default: true }]
  engine.dispatchEvent(new Event('voiceschanged'))
  expect(view.current.available).toBe(true)
  engine.voices[0].localService = false
  view.act(() => view.current.speak('yes'))
  expect(engine.spoken).toHaveLength(0)
  expect(view.current.available).toBe(false)
  view.unmount()
})

test('synchronous and asynchronous errors permit a manual retry', () => {
  const view = renderHook(() => useCardSpeech('en'))
  engine.throws = true
  view.act(() => view.current.speak('yes'))
  expect(view.current.status).toBe('failed')
  engine.throws = false
  view.act(() => view.current.speak('yes'))
  engine.spoken[0].onerror!()
  expect(view.current.status).toBe('failed')
  view.act(() => view.current.speak('no'))
  expect(view.current.status).toBe('speaking')
  view.unmount()
})

test('stalled speech times out and clears the engine', async () => {
  const original = globalThis.setTimeout
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: TimerHandler, delay?: number) => original(callback, delay === 20_000 ? 0 : delay)) as typeof setTimeout)
  const view = renderHook(() => useCardSpeech('en'))
  try {
    view.act(() => view.current.speak('yes'))
    await new Promise(resolve => original(resolve, 10))
    expect(view.current.status).toBe('failed')
    expect(engine.cancellations).toBe(1)
  } finally { view.unmount(); timer.mockRestore() }
})
