/*
檔案用途：驗證照護輔助工具本機偏好設定（長輩需求圖卡與血壓語音輸入草稿）的預設值、讀寫與異常容錯。
所在層：tests/unit；直接測試 src/lib/preferences/careHelperPreferences.ts。
主要關聯：careHelperPreferences、CareHelperDisplaySettings。
*/

import { afterEach, describe, expect, test } from 'bun:test'
import {
  DEFAULT_SHOW_COMMUNICATION_CARDS,
  DEFAULT_SHOW_VOICE_INPUT,
  readShowCommunicationCardsPreference,
  readShowVoiceInputPreference,
  saveShowCommunicationCardsPreference,
  saveShowVoiceInputPreference,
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

afterEach(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    value: originalLocalStorage,
    configurable: true,
    writable: true,
  })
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
})
