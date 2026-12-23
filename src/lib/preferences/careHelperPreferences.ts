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

export function saveShowVoiceInputPreference(show: boolean): void {
  writeLocalValue(SHOW_VOICE_INPUT_STORAGE_KEY, String(show), LEGACY_SHOW_VOICE_INPUT_STORAGE_KEY)
}
