/*
檔案用途：鎖住歷史藥單的強度、單次份量與核對次數，避免不同版本看起來相同。
所在層：Bun isolated render tests；只使用合成快照。
主要關聯：HandoffSourceDetails、MedicationPlanSnapshot、i18n。
*/
import { afterEach, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { LocaleProvider, type Locale } from '../../src/lib/i18n'
import { HandoffChangeItem, HandoffEntryItem } from '../../src/features/today/components/HandoffSourceDetails'
import { handoffCopy as copy } from '../../src/features/today/components/handoffCopy'
import type { HandoffChange, HandoffEntry } from '../../src/lib/todayHandoff'
const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
afterEach(() => { if (storage) Object.defineProperty(globalThis, 'localStorage', storage); else Reflect.deleteProperty(globalThis, 'localStorage') })
function render(row: HandoffChange, locale: Locale) {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => locale } })
  return renderToStaticMarkup(<LocaleProvider><HandoffChangeItem row={row} /></LocaleProvider>)
}
const change: HandoffChange = { id: 'version-1', patient_id: 'patient-a', action: 'update', recorded_at: '2026-11-17T00:00:00Z', effective_at: '2026-11-17T00:00:00Z', reason: 'Fixture original note', before_snapshot: { brand_name: 'Fixture', dose_amount: 1, dose_count: 1, dosage_form: 'tablet', strength_mg: 10 }, after_snapshot: { brand_name: 'Fixture', dose_amount: 1, dose_count: 2, dosage_form: 'tablet', strength_label: '20 mg' } }
for (const locale of ['zh', 'id', 'en'] as const) test(`${locale}: distinct strength and count changes remain visible with their original explanation`, () => {
  const html = render(change, locale)
  expect(html).toContain(`${copy.strength[locale]}: 10 mg`)
  expect(html).toContain(`${copy.strength[locale]}: 20 mg`)
  expect(html).toContain(`${copy.count[locale]}: 1`)
  expect(html).toContain(`${copy.count[locale]}: 2`)
  expect(html).toContain('Fixture original note')
})
test('a missing amount is unknown even when count exists; historical powder uses sachets', () => {
  const html = render({ ...change, after_snapshot: { ...change.after_snapshot, dose_amount: null, dose_count: 4 } }, 'en')
  expect(html).toContain(`${copy.dose.en}: ${copy.unknown.en}`)
  expect(html).not.toContain('4 tablets')
  expect(render({ ...change, after_snapshot: { ...change.after_snapshot, dosage_form: 'powder' } }, 'en')).toContain('1 sachet')
})
test('reassessment date alone is never presented as unfinished or unclaimed', () => {
  const row: HandoffEntry = { id: 'entry-a', patient_id: 'patient-a', event_type: 'doctor_instruction', title: 'Fixture', details: 'Fixture note', occurred_at: '2026-11-17T00:00:00Z', created_at: '2026-11-17T00:00:00Z', reassess_on: '2026-11-18' }
  const html = renderToStaticMarkup(<LocaleProvider><HandoffEntryItem row={row} /></LocaleProvider>)
  expect(html).toContain(copy.reassess.zh)
  expect(html).not.toContain(copy.pending.zh)
})
