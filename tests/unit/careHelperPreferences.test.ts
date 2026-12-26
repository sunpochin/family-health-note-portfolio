/*
檔案用途：驗證照護輔助工具本機偏好設定（長輩需求圖卡與血壓語音輸入草稿）的預設值、讀寫與異常容錯。
所在層：tests/unit；直接測試 src/lib/preferences/careHelperPreferences.ts。
主要關聯：careHelperPreferences、CareHelperDisplaySettings。
*/

import { afterEach, describe, expect, test } from 'bun:test'
import {
  DEFAULT_SHOW_COMMUNICATION_CARDS,
  DEFAULT_SHOW_VOICE_INPUT,
  SHOW_VOICE_INPUT_CHANGED_EVENT,
  readShowCommunicationCardsPreference,
  readShowVoiceInputPreference,
  saveShowCommunicationCardsPreference,
  saveShowVoiceInputPreference,
  subscribeShowVoiceInputPreference,
} from '../../src/lib/preferences/careHelperPreferences'

function createMockStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
  }
}

const originalLocalStorage = globalThis.localStorage
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

function createMockWindow() {
  const target = new EventTarget()
  return {
    target,
    window: {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    },
  }
}

afterEach(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    value: originalLocalStorage,
    configurable: true,
    writable: true,
  })
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

describe('careHelperPreferences', () => {
  test('defaults both communication cards and voice input to false when storage is empty', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMockStorage(),
      configurable: true,
      writable: true,
    })

    expect(DEFAULT_SHOW_COMMUNICATION_CARDS).toBe(false)
    expect(DEFAULT_SHOW_VOICE_INPUT).toBe(false)
    expect(readShowCommunicationCardsPreference()).toBe(false)
    expect(readShowVoiceInputPreference()).toBe(false)
  })

  test('persists true and false values independently', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMockStorage(),
      configurable: true,
      writable: true,
    })

    saveShowCommunicationCardsPreference(true)
    expect(readShowCommunicationCardsPreference()).toBe(true)
    expect(readShowVoiceInputPreference()).toBe(false)

    saveShowVoiceInputPreference(true)
    expect(readShowVoiceInputPreference()).toBe(true)

    saveShowCommunicationCardsPreference(false)
    expect(readShowCommunicationCardsPreference()).toBe(false)
    expect(readShowVoiceInputPreference()).toBe(true)
  })

  test('falls back to false for unexpected storage values or blocked storage', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMockStorage({
        'family-health-note.show-communication-cards': 'invalid',
        'family-health-note.show-voice-input': '1',
      }),
      configurable: true,
      writable: true,
    })

    expect(readShowCommunicationCardsPreference()).toBe(false)
    expect(readShowVoiceInputPreference()).toBe(false)

    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: () => { throw new Error('blocked') },
        setItem: () => { throw new Error('blocked') },
      },
      configurable: true,
      writable: true,
    })

    expect(() => saveShowCommunicationCardsPreference(true)).not.toThrow()
    expect(() => saveShowVoiceInputPreference(true)).not.toThrow()
    expect(readShowCommunicationCardsPreference()).toBe(false)
    expect(readShowVoiceInputPreference()).toBe(false)
  })

  test('dispatches a custom event on save and filters storage events for voice input sync', () => {
    const localStorageMock = createMockStorage()
    const sessionStorageMock = createMockStorage()
    Object.defineProperty(globalThis, 'localStorage', {
      value: localStorageMock,
      configurable: true,
      writable: true,
    })
    const mockWin = createMockWindow()
    Object.defineProperty(globalThis, 'window', {
      value: mockWin.window,
      configurable: true,
      writable: true,
    })

    let notified = 0
    let customEventCount = 0
    const onCustom = () => { customEventCount += 1 }
    mockWin.window.addEventListener(SHOW_VOICE_INPUT_CHANGED_EVENT, onCustom)
    const unsubscribe = subscribeShowVoiceInputPreference(() => { notified += 1 })

    saveShowVoiceInputPreference(true)
    expect(customEventCount).toBe(1)
    expect(notified).toBe(1)

    // 與語音開關無關的鍵或 sessionStorage 不應觸發無謂重讀。
    const unrelated = Object.assign(new Event('storage'), { key: 'unrelated-key', storageArea: localStorageMock })
    const wrongArea = Object.assign(new Event('storage'), { key: 'family-health-note.show-voice-input', storageArea: sessionStorageMock })
    mockWin.window.dispatchEvent(unrelated)
    mockWin.window.dispatchEvent(wrongArea)
    expect(notified).toBe(1)

    // 跨分頁變更目標鍵、舊鍵與 localStorage.clear()（key === null）都要通知重讀。
    const voiceKeyEvent = Object.assign(new Event('storage'), { key: 'family-health-note.show-voice-input', storageArea: localStorageMock })
    const legacyKeyEvent = Object.assign(new Event('storage'), { key: 'jiajianlog.show-voice-input', storageArea: null })
    const clearEvent = Object.assign(new Event('storage'), { key: null, storageArea: localStorageMock })
    mockWin.window.dispatchEvent(voiceKeyEvent)
    mockWin.window.dispatchEvent(legacyKeyEvent)
    mockWin.window.dispatchEvent(clearEvent)
    expect(notified).toBe(4)

    unsubscribe()
    saveShowVoiceInputPreference(false)
    mockWin.window.dispatchEvent(voiceKeyEvent)
    expect(notified).toBe(4)
    mockWin.window.removeEventListener(SHOW_VOICE_INPUT_CHANGED_EVENT, onCustom)
  })
})
