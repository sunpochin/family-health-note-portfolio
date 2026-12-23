/*
檔案用途：集中面對面需求圖卡的固定詞句、圖示與三語操作文案。
所在層：care-family 的純呈現資料；不讀寫病人紀錄。
主要關聯：CommunicationBoard、useCardSpeech 與 communicationCards 測試。
*/
import type { IconName } from '../../../../components/ui/Icon'
import type { Locale, LocalizedText } from '../../../../lib/i18n'

export const COMMUNICATION_CARDS = [
  { id: 'pain', icon: 'body-pain', label: { zh: '痛', id: 'Sakit', en: 'Pain' }, phrase: { zh: '我覺得痛。', id: 'Saya merasa sakit.', en: 'I am in pain.' } },
  { id: 'cold', icon: 'snowflake', label: { zh: '冷', id: 'Dingin', en: 'Cold' }, phrase: { zh: '我覺得冷。', id: 'Saya kedinginan.', en: 'I feel cold.' } },
  { id: 'hot', icon: 'sun', label: { zh: '熱', id: 'Panas', en: 'Hot' }, phrase: { zh: '我覺得熱。', id: 'Saya kepanasan.', en: 'I feel hot.' } },
  { id: 'toilet', icon: 'toilet', label: { zh: '上廁所', id: 'Ke toilet', en: 'Toilet' }, phrase: { zh: '我想上廁所。', id: 'Saya ingin ke toilet.', en: 'I need the toilet.' } },
  { id: 'position', icon: 'change-position', label: { zh: '換姿勢', id: 'Ubah posisi', en: 'Change position' }, phrase: { zh: '請幫我換姿勢。', id: 'Tolong bantu saya mengubah posisi.', en: 'Please help me change position.' } },
  { id: 'family', icon: 'users', label: { zh: '找家人', id: 'Cari keluarga', en: 'Find family' }, phrase: { zh: '我想找家人。', id: 'Saya ingin bertemu keluarga.', en: 'I want to see my family.' } },
  { id: 'yes', icon: 'check', label: { zh: '是', id: 'Ya', en: 'Yes' }, phrase: { zh: '是。', id: 'Ya.', en: 'Yes.' } },
  { id: 'no', icon: 'x', label: { zh: '否', id: 'Tidak', en: 'No' }, phrase: { zh: '不是。', id: 'Tidak.', en: 'No.' } },
] as const satisfies ReadonlyArray<{ id: string; icon: IconName; label: LocalizedText; phrase: LocalizedText }>

export type CommunicationCardId = typeof COMMUNICATION_CARDS[number]['id']
export const CARD_LANGUAGES: Locale[] = ['zh', 'id', 'en']
export const CARD_LANGUAGE_TAGS: Record<Locale, string> = { zh: 'zh-TW', id: 'id-ID', en: 'en-US' }
export const CARD_LANGUAGE_NAMES: Record<Locale, LocalizedText> = {
  zh: { zh: '繁體中文', id: 'Mandarin tradisional', en: 'Traditional Chinese' },
  id: { zh: '印尼文', id: 'Bahasa Indonesia', en: 'Indonesian' },
  en: { zh: '英文', id: 'Bahasa Inggris', en: 'English' },
}

export const cardCopy = {
  title: { zh: '我想說', id: 'Saya ingin bicara', en: 'I want to say' },
  entry: { zh: '我想說：需求圖卡', id: 'Saya ingin bicara: kartu kebutuhan', en: 'I want to say: needs cards' },
  close: { zh: '收起圖卡', id: 'Tutup kartu', en: 'Close cards' },
  instruction: { zh: '指一張圖，或點選後讓對方看。', id: 'Tunjuk sebuah gambar, atau ketuk lalu tunjukkan kepada pendamping.', en: 'Point to a picture, or tap it and show the other person.' },
  boundary: { zh: '只供面對面溝通；不會儲存紀錄或通知家人。', id: 'Hanya untuk komunikasi tatap muka; tidak menyimpan catatan atau memberi tahu keluarga.', en: 'For face-to-face communication only; no records are saved and no family members are notified.' },
  displayLanguage: { zh: '長輩看的語言', id: 'Bahasa yang dilihat lansia', en: 'Language shown to the older person' },
  speechLanguage: { zh: '照護者聽的語言', id: 'Bahasa yang didengar pendamping', en: 'Language spoken to the caregiver' },
  selected: { zh: '已選取', id: 'Dipilih', en: 'Selected' },
  none: { zh: '尚未選取圖卡', id: 'Belum ada kartu yang dipilih', en: 'No card selected' },
  clear: { zh: '選錯了，取消', id: 'Salah pilih, batalkan', en: 'Wrong card, cancel' },
  preview: { zh: '將朗讀這句話', id: 'Kalimat yang akan dibacakan', en: 'Sentence to read aloud' },
  play: { zh: '朗讀這句話', id: 'Bacakan kalimat ini', en: 'Read this sentence aloud' },
  stop: { zh: '停止朗讀', id: 'Hentikan suara', en: 'Stop reading aloud' },
  speaking: { zh: '正在朗讀…', id: 'Sedang membacakan…', en: 'Reading aloud…' },
  stopped: { zh: '已停止朗讀。', id: 'Pembacaan dihentikan.', en: 'Reading stopped.' },
  finished: { zh: '朗讀結束。', id: 'Pembacaan selesai.', en: 'Reading finished.' },
  failed: { zh: '無法朗讀，請指圖或讓對方看短句；也可以重試。', id: 'Suara tidak dapat diputar. Tunjuk gambar atau tunjukkan kalimat; Anda juga dapat mencoba lagi.', en: 'Could not read aloud. Point to the picture or show the sentence; you can also try again.' },
  unavailable: { zh: '這個裝置沒有此語言的可用本機語音，仍可指圖或看短句。', id: 'Perangkat ini tidak memiliki suara lokal untuk bahasa ini. Tetap gunakan gambar atau kalimat.', en: 'This device has no available local voice for this language. You can still use the pictures or sentences.' },
  privacy: { zh: '只使用瀏覽器標示為本機的語音，朗讀固定短句；不使用麥克風。', id: 'Hanya suara yang ditandai peramban sebagai suara lokal yang digunakan untuk kalimat tetap; mikrofon tidak digunakan.', en: 'Only voices marked as local by the browser are used, with fixed sentences; the microphone is not used.' },
} satisfies Record<string, LocalizedText>

export function cardPhrase(id: CommunicationCardId, locale: Locale): string | undefined {
  // 執行期也走封閉清單，避免未來呼叫點把姓名、自由文字或健康數值交給系統朗讀。
  return COMMUNICATION_CARDS.find(card => card.id === id)?.phrase[locale]
}

export function selectLocalCardVoice<T extends Pick<SpeechSynthesisVoice, 'lang' | 'localService' | 'default'>>(voices: readonly T[], locale: Locale): T | undefined {
  const tag = CARD_LANGUAGE_TAGS[locale].toLowerCase()
  const matching = voices.filter(voice => {
    const language = voice.lang.toLowerCase().replace(/_/g, '-')
    // 中文限定國語標籤，不把 zh-HK 的粵語當作繁體中文國語替代品。
    const matches = locale === 'zh' ? /^(zh|zh-tw|zh-hant(?:-tw)?)$/.test(language) : language === locale || language.startsWith(`${locale}-`)
    return voice.localService === true && matches
  })
  return matching.find(voice => voice.lang.toLowerCase().replace(/_/g, '-') === tag)
    ?? matching.find(voice => voice.default) ?? matching[0]
}
