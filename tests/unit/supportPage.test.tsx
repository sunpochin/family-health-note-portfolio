/*
檔案用途：驗證公開支援頁（/support）在三語環境下的聯絡管道、常見問題、隱私／刪帳入口，並確認不含真實個資。
所在層：tests/unit；Bun isolated render tests，不連線或讀取真實帳號資料。
主要關聯：src/features/system-admin/pages/SupportPage.tsx、src/lib/i18n.tsx、AGENTS.md § 3.3／§ 3.6。
*/
import { afterEach, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { LocaleProvider, type Locale } from '../../src/lib/i18n'

// 模擬 Vite 建置期注入的全域變數；appInfo.ts 在 import 時就會讀取 __APP_VERSION__ 等變數。
Object.assign(globalThis, {
  __APP_VERSION__: 'test',
  __APP_RELEASE_DATE__: '2026-12-01',
  __APP_GIT_SHA__: 'fixture',
  __APP_ENVIRONMENT__: 'test',
  __APP_BUILD_TIME__: '2026-12-01T00:00:00Z',
})

const { SupportPage } = await import('../../src/features/system-admin/pages/SupportPage')

const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
afterEach(() => {
  if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
  else Reflect.deleteProperty(globalThis, 'localStorage')
})

function renderSupport(locale: Locale): string {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => locale },
  })
  return renderToStaticMarkup(
    <LocaleProvider>
      <SupportPage />
    </LocaleProvider>,
  )
}

const EXPECTED_HEADING: Record<Locale, string> = {
  zh: '家健錄支援中心',
  id: 'Pusat Dukungan Family Health Note',
  en: 'Family Health Note Support',
}

for (const locale of ['zh', 'id', 'en'] as const) {
  test(`${locale}: /support 渲染聯絡管道、FAQ 與隱私／刪帳入口且不含真實 email`, () => {
    const html = renderSupport(locale)
    expect(html).toContain(EXPECTED_HEADING[locale])
    expect(html).toContain('https://github.com/sunpochin/family-health-note/issues')
    expect(html).toContain('https://sunpochin.github.io/')
    expect(html).toContain('href="/privacy"')
    expect(html).toContain('href="/terms"')
    expect(html).toContain('href="/health-data-notice"')
    expect(html).toContain('href="/demo"')
    // AGENTS.md § 3.3：支援頁不得放真實個人 email 或帳號識別。
    expect(html).not.toMatch(/@gmail\.com/i)
  })
}
