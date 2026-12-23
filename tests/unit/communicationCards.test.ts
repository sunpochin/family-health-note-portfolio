/*
檔案用途：驗證圖卡詞句白名單、三語完整性與本機語音選取邊界。
所在層：Bun unit tests；只使用合成語音資訊，不呼叫系統或遠端語音。
主要關聯：communicationCards、useCardSpeech。
*/
import { describe, expect, test } from 'bun:test'
import { CARD_LANGUAGES, COMMUNICATION_CARDS, cardCopy, cardPhrase, selectLocalCardVoice, type CommunicationCardId } from '../../src/features/care-family/components/communication/communicationCardData'

const voice = (lang: string, localService = true, isDefault = false) => ({ lang, localService, default: isDefault })

describe('face-to-face communication cards', () => {
  test('every card and visible message has all three nonempty translations', () => {
    expect(COMMUNICATION_CARDS.map(card => card.id)).toEqual(['pain', 'cold', 'hot', 'toilet', 'position', 'family', 'yes', 'no'])
    for (const item of [...COMMUNICATION_CARDS.flatMap(card => [card.label, card.phrase]), ...Object.values(cardCopy)]) {
      for (const locale of CARD_LANGUAGES) expect(item[locale].trim().length).toBeGreaterThan(0)
    }
    for (const card of COMMUNICATION_CARDS) {
      for (const locale of CARD_LANGUAGES) expect(cardPhrase(card.id, locale)).toBe(card.phrase[locale])
    }
    expect(cardPhrase('synthetic free text' as CommunicationCardId, 'zh')).toBeUndefined()
  })

  test('remote voices, unknown provenance and a different language never become fallbacks', () => {
    expect(selectLocalCardVoice([voice('id-ID', false), voice('en-US')], 'id')).toBeUndefined()
    expect(selectLocalCardVoice([{ ...voice('zh-TW'), localService: undefined as unknown as boolean }], 'zh')).toBeUndefined()
    expect(selectLocalCardVoice([], 'en')).toBeUndefined()
    expect(selectLocalCardVoice([voice('zh-HK'), voice('zh-Hans-CN')], 'zh')).toBeUndefined()
  })

  test('prefers matching local region, accepts local language variants and waits for voiceschanged', () => {
    const exact = voice('en-US')
    expect(selectLocalCardVoice([voice('en-GB', true, true), exact, voice('en-US', false)], 'en')).toBe(exact)
    expect(selectLocalCardVoice([voice('EN_gb')], 'en')?.lang).toBe('EN_gb')
    expect(selectLocalCardVoice([voice('zh-Hant-TW')], 'zh')?.lang).toBe('zh-Hant-TW')
    expect(selectLocalCardVoice([voice('id')], 'id')?.lang).toBe('id')
  })
})
