/*
檔案用途：讓使用者在設定頁切換這台裝置是否於照護頁顯示「長輩需求圖卡」與「血壓語音輸入草稿」。
所在層：src/components/settings；自給自足的本機裝置偏好卡片，不寫入資料庫也不經由 App.tsx 傳遞狀態。
主要關聯：SettingsPage、careHelperPreferences、DailyCarePage、InputPage。
*/

import { useState } from 'react'
import { useI18n } from '../../lib/i18n'
import {
  readShowCommunicationCardsPreference,
  readShowVoiceInputPreference,
  saveShowCommunicationCardsPreference,
  saveShowVoiceInputPreference,
} from '../../lib/preferences/careHelperPreferences'

export function CareHelperDisplaySettings() {
  const { text } = useI18n()
  // 使用 lazy initializer，避免每次重繪都碰 localStorage 與 try/catch。
  const [showCommunicationCards, setShowCommunicationCards] = useState<boolean>(() => readShowCommunicationCardsPreference())
  const [showVoiceInput, setShowVoiceInput] = useState<boolean>(() => readShowVoiceInputPreference())

  const handleToggleCommunicationCards = (checked: boolean) => {
    saveShowCommunicationCardsPreference(checked)
    setShowCommunicationCards(checked)
  }

  const handleToggleVoiceInput = (checked: boolean) => {
    saveShowVoiceInputPreference(checked)
    setShowVoiceInput(checked)
  }

  return (
    <section className="mt-6 rounded-2xl border border-slate-200 bg-white p-4" aria-labelledby="care-helper-display-settings-title">
      <h2 id="care-helper-display-settings-title" className="font-bold text-slate-900">
        {text({ id: 'Alat bantu perawatan', zh: '照護輔助工具顯示', en: 'Care helper tools' })}
      </h2>
      <p className="mt-1 text-sm text-slate-500">
        {text({
          id: 'Pengaturan ini hanya berlaku di perangkat ini dan nonaktif secara default agar halaman perawatan tetap ringkas.',
          zh: '僅套用在這台裝置，預設關閉以保持照護頁面簡潔。',
          en: 'Applies only to this device and is off by default to keep the Daily Care page uncluttered.',
        })}
      </p>

      <div className="mt-4 space-y-3">
        <label
          htmlFor="care-helper-communication-cards"
          className="flex min-h-12 cursor-pointer items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm"
        >
          <span className="min-w-0">
            <span className="block font-semibold text-slate-900">
              {text({ id: 'Tampilkan kartu kebutuhan lansia', zh: '顯示長輩需求圖卡', en: 'Show elder care communication cards' })}
            </span>
            <span className="mt-0.5 block text-xs text-slate-600">
              {text({
                id: 'Tampilkan tombol "Kartu kebutuhan" di bagian atas halaman Perawatan untuk komunikasi tatap muka.',
                zh: '在照護頁上方顯示「我想說：需求圖卡」按鈕，方便現場指圖與三語朗讀。',
                en: 'Show the "Communication cards" button at the top of the Daily Care page for face-to-face needs.',
              })}
            </span>
          </span>
          <input
            id="care-helper-communication-cards"
            type="checkbox"
            checked={showCommunicationCards}
            onChange={event => handleToggleCommunicationCards(event.target.checked)}
            className="h-5 w-5 shrink-0 accent-brand-700"
          />
        </label>

        <label
          htmlFor="care-helper-voice-input"
          className="flex min-h-12 cursor-pointer items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm"
        >
          <span className="min-w-0">
            <span className="block font-semibold text-slate-900">
              {text({ id: 'Tampilkan input suara tekanan darah', zh: '顯示血壓語音輸入草稿', en: 'Show blood pressure voice input' })}
            </span>
            <span className="mt-0.5 block text-xs text-slate-600">
              {text({
                id: 'Tampilkan draf ucapan ke teks di bawah kolom tekanan darah; angka tetap perlu diisi manual.',
                zh: '在血壓輸入欄下方顯示語音轉文字草稿區塊，口述後仍需人工核對填入數值。',
                en: 'Show the speech-to-text draft section below blood pressure fields; values still require manual entry.',
              })}
            </span>
          </span>
          <input
            id="care-helper-voice-input"
            type="checkbox"
            checked={showVoiceInput}
            onChange={event => handleToggleVoiceInput(event.target.checked)}
            className="h-5 w-5 shrink-0 accent-brand-700"
          />
        </label>
      </div>
    </section>
  )
}
