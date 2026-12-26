/*
檔案用途：測試單次劑量下拉選單的分數標籤（doseOptionLabel）。
所在層：tests/unit 單元測試層。
主要關聯：驗證 src/features/medication/components/MedicationAdminFormFields.tsx 邏輯。
*/
import { describe, expect, test } from 'bun:test'
import { AppearancePhotoField, doseOptionLabel, PlanFields } from '../../src/features/medication/components/MedicationAdminFormFields'

describe('doseOptionLabel', () => {
  test('shows quarter and three-quarter tablets as fractions for tapering doses', () => {
    // 照護對象減藥時，選單要能顯示 1/4、3/4 顆的分數標示，不能只到半顆。
    expect(doseOptionLabel(0.25)).toBe('¼')
    expect(doseOptionLabel(0.75)).toBe('¾')
    expect(doseOptionLabel(1.25)).toBe('1¼')
  })

  test('keeps existing half-tablet and whole-number labels unchanged', () => {
    expect(doseOptionLabel(0.5)).toBe('½')
    expect(doseOptionLabel(1.5)).toBe('1½')
    expect(doseOptionLabel(1)).toBe('1')
    expect(doseOptionLabel(2)).toBe('2')
  })
})

test('the eye-drop selector exposes whole drops and leaves an invalid legacy fraction unselected', async () => {
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { LocaleProvider } = await import('../../src/lib/i18n')
  const html = renderToStaticMarkup(createElement(LocaleProvider, null, createElement(PlanFields, { doseAmount: '0.5', setDoseAmount: () => {}, asNeeded: false, setAsNeeded: () => {}, dosageForm: 'eye_drop' })))
  expect(html).not.toContain('value="0.5"')
  expect(html).toContain('value="1"')
})

test('AppearancePhotoField shows shared catalog copy without patientId and patient-scoped copy with patientId', async () => {
  const { createElement } = await import('react')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { LocaleProvider } = await import('../../src/lib/i18n')
  const sharedHtml = renderToStaticMarkup(createElement(LocaleProvider, null, createElement(AppearancePhotoField, { value: '', onChange: () => {}, disabled: false })))
  expect(sharedHtml).toContain('所有使用者共用的藥品目錄圖')
  expect(sharedHtml).not.toContain('僅限此病人的照護者可見')

  const patientHtml = renderToStaticMarkup(createElement(LocaleProvider, null, createElement(AppearancePhotoField, { value: '', onChange: () => {}, disabled: false, patientId: '11111111-1111-4111-8111-111111111111' })))
  expect(patientHtml).toContain('僅限此病人的照護者可見')
  expect(patientHtml).not.toContain('所有使用者共用的藥品目錄圖')
  expect(patientHtml).not.toContain('目前顯示的是共用目錄／舊版路徑照片')

  const legacyOverrideHtml = renderToStaticMarkup(createElement(LocaleProvider, null, createElement(AppearancePhotoField, { value: 'photos/legacy.webp', onChange: () => {}, disabled: false, patientId: '11111111-1111-4111-8111-111111111111' })))
  expect(legacyOverrideHtml).toContain('僅限此病人的照護者可見')
  expect(legacyOverrideHtml).toContain('目前顯示的是共用目錄／舊版路徑照片')
})
