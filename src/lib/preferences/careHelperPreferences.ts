/*
檔案用途：讀寫這台裝置的照護輔助介面開關——包含每日照護頁「長輩需求圖卡」與血壓頁「語音輸入（文字草稿）」是否顯示。
所在層：src/lib/preferences；純本機設定轉接層（localStorage），不寫入資料庫也不涉及健康紀錄。
主要關聯：CareHelperDisplaySettings（設定頁切換）、DailyCarePage（需求圖卡顯示閘門）、InputPage（語音輸入顯示閘門）。
*/

import { readLocalValue, writeLocalValue } from './localPreferenceStorage'

const SHOW_COMMUNICATION_CARDS_STORAGE_KEY = 'family-health-note.show-communication-cards'
const LEGACY_SHOW_COMMUNICATION_CARDS_STORAGE_KEY = 'jiajianlog.show-communication-cards'
const SHOW_VOICE_INPUT_STORAGE_KEY = 'family-health-note.show-voice-input'
const LEGACY_SHOW_VOICE_INPUT_STORAGE_KEY = 'jiajianlog.show-voice-input'
// 同分頁寫入 localStorage 不會觸發瀏覽器原生的 storage 事件，另行派發視窗事件讓已掛載頁面立即同步。
export const SHOW_VOICE_INPUT_CHANGED_EVENT = 'family-health-note:show-voice-input-change'

// 這兩項屬於特定情境才用得到的輔助工具，預設關閉以免在日常量測與照護時佔據主要操作視線。
export const DEFAULT_SHOW_COMMUNICATION_CARDS = false
export const DEFAULT_SHOW_VOICE_INPUT = false

export function readShowCommunicationCardsPreference(): boolean {
  return readLocalValue(
    SHOW_COMMUNICATION_CARDS_STORAGE_KEY,
    raw => (raw === 'true' ? true : raw === 'false' ? false : undefined),
    DEFAULT_SHOW_COMMUNICATION_CARDS,
    LEGACY_SHOW_COMMUNICATION_CARDS_STORAGE_KEY,
  )
}

export function saveShowCommunicationCardsPreference(show: boolean): void {
  writeLocalValue(SHOW_COMMUNICATION_CARDS_STORAGE_KEY, String(show), LEGACY_SHOW_COMMUNICATION_CARDS_STORAGE_KEY)
}

export function readShowVoiceInputPreference(): boolean {
  return readLocalValue(
    SHOW_VOICE_INPUT_STORAGE_KEY,
    raw => (raw === 'true' ? true : raw === 'false' ? false : undefined),
    DEFAULT_SHOW_VOICE_INPUT,
    LEGACY_SHOW_VOICE_INPUT_STORAGE_KEY,
  )
}

function notifyShowVoiceInputPreferenceChanged(): void {
  // 同一分頁寫入 localStorage 不會觸發原生的 storage 事件；派發自訂視窗事件才能讓已掛載的 InputPage 立即同步。
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof Event !== 'function') return
  window.dispatchEvent(new Event(SHOW_VOICE_INPUT_CHANGED_EVENT))
}

export function saveShowVoiceInputPreference(show: boolean): void {
  writeLocalValue(SHOW_VOICE_INPUT_STORAGE_KEY, String(show), LEGACY_SHOW_VOICE_INPUT_STORAGE_KEY)
  notifyShowVoiceInputPreferenceChanged()
}

export function subscribeShowVoiceInputPreference(listener: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function' ||
    typeof window.removeEventListener !== 'function'
  ) {
    return () => {}
  }
  const onStorage = (event: StorageEvent) => {
    try {
      // 只同步 localStorage 的變更；測試環境的合成事件可能不帶 storageArea，僅在有值且非 localStorage 時略過。
      if (event.storageArea != null && event.storageArea !== globalThis.localStorage) return
    } catch {
      return
    }
    // key === null 代表 localStorage.clear()，必須重讀並回到預設關閉。
    if (
      event.key === null ||
      event.key === SHOW_VOICE_INPUT_STORAGE_KEY ||
      event.key === LEGACY_SHOW_VOICE_INPUT_STORAGE_KEY
    ) {
      listener()
    }
  }
  window.addEventListener(SHOW_VOICE_INPUT_CHANGED_EVENT, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(SHOW_VOICE_INPUT_CHANGED_EVENT, listener)
    window.removeEventListener('storage', onStorage)
  }
}
