/*
檔案用途：驗證黑血表單三語、未選不送出、失敗保留、重試與卸載後的慢回應。
所在層：tests/unit；使用既有 hook harness 與可控制的假 adapter，不連網。
主要關聯：StoolBloodPage、useSaveStatus、stoolBlood adapter、DailyCarePage 的病人 key。
*/
import { afterAll, afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import { findAll, findButton, fire, textContent } from './helpers/elementTree'
import type { StoolBloodRecord } from '../../src/types/database'
installReactHookHarness()
const real = await import('../../src/lib/stoolBlood')
const writes: unknown[] = []
let read: () => Promise<StoolBloodRecord[]>
let write: () => Promise<StoolBloodRecord>
let remove: () => Promise<void>
const originalWindow = globalThis.window
afterAll(() => { if (originalWindow) globalThis.window = originalWindow; else delete (globalThis as { window?: unknown }).window })
const row: StoolBloodRecord = { id: 'record-a', patient_id: 'patient-a', observation: 'yes', notes: 'A-only note', occurred_at: '2026-11-30T10:20:00Z', recorded_by: 'carer@example.test', created_at: '2026-11-30T10:20:00Z' }
mock.module('../../src/lib/stoolBlood', () => ({ ...real,
  listStoolBloodRecords: () => read(),
  createStoolBloodRecord: (input: unknown) => { writes.push(input); return write() },
  deleteStoolBloodRecord: () => remove(),
}))
const { StoolBloodPage } = await import('../../src/features/stool-care/pages/StoolBloodPage')
beforeEach(() => { writes.length = 0; read = async () => []; write = async () => row; remove = async () => {}; globalThis.window = { confirm: () => true } as unknown as Window & typeof globalThis })
afterEach(() => setSystemTime())
const flush = () => new Promise(resolve => setTimeout(resolve, 0))
function mount(patientId = 'patient-a', locale = 'zh') {
  return renderHook(() => StoolBloodPage({ patientId, userEmail: 'carer@example.test', canRecord: true, visible: true }), { defaultContext: { locale, setLocale: () => {} } })
}
const form = (node: unknown) => findAll(node, element => element.type === 'form')[0]!
const radio = (node: unknown, value: string) => findAll(node, element => element.type === 'input' && element.props.value === value)[0]!

test('new form has no default answer and each locale presents its own choices', async () => {
  for (const [locale, label, yes, unsure] of [['zh', '大便是否有黑血', '有', '不確定'], ['id', 'Apakah ada darah kehitaman pada tinja', 'Ada', 'Tidak yakin'], ['en', 'Dark blood in stool', 'Yes', 'Unsure']]) {
    const view = mount('patient-a', locale)
    await flush()
    expect(textContent(view.current)).toContain(label!)
    expect(textContent(view.current)).toContain(yes!)
    expect(textContent(view.current)).toContain(unsure!)
    expect(findAll(view.current, e => e.type === 'input' && e.props.type === 'radio').every(e => e.props.checked === false)).toBe(true)
    await fire(form(view.current), 'onSubmit', { preventDefault() {} })
    expect(writes).toHaveLength(0)
    view.unmount()
  }
})
test('failed save preserves the answer and notes; retry succeeds and resets the draft', async () => {
  const view = mount()
  await flush()
  view.act(() => { fire(radio(view.current, 'uncertain'), 'onChange'); fire(findAll(view.current, e => e.type === 'textarea')[0]!, 'onChange', { target: { value: 'keep draft' } }) })
  write = async () => { throw new Error('offline') }
  await fire(form(view.current), 'onSubmit', { preventDefault() {} })
  expect(textContent(view.current)).toContain('暫時無法儲存')
  expect(radio(view.current, 'uncertain').props.checked).toBe(true)
  expect(findAll(view.current, e => e.type === 'textarea')[0]?.props.value).toBe('keep draft')
  write = async () => row
  await fire(form(view.current), 'onSubmit', { preventDefault() {} })
  expect(writes[1]).toMatchObject({ patientId: 'patient-a', observation: 'uncertain', notes: 'keep draft' })
  expect(textContent(view.current)).toContain('已儲存。')
  expect(radio(view.current, 'uncertain').props.checked).toBe(false)
  view.unmount()
})
test('read failure is distinct from empty and supports retry', async () => {
  read = async () => { throw new Error('offline') }
  const view = mount()
  await flush()
  expect(textContent(view.current)).toContain('暫時無法讀取紀錄')
  expect(textContent(view.current)).not.toContain('還沒有紀錄')
  read = async () => [row]
  await fire(findButton(view.current, '重試'), 'onClick')
  await flush()
  expect(textContent(view.current)).toContain('A-only note')
  view.unmount()
})
test('a successful INSERT remains successful if the refresh fails', async () => {
  const view = mount()
  await flush()
  view.act(() => fire(radio(view.current, 'yes'), 'onChange'))
  read = async () => { throw new Error('read failed after commit') }
  await fire(form(view.current), 'onSubmit', { preventDefault() {} })
  expect(textContent(view.current)).toContain('已儲存。')
  expect(textContent(view.current)).toContain('A-only note')
  expect(textContent(view.current)).not.toContain('暫時無法儲存')
  view.unmount()
})
test('switching keyed patient views drops the draft and ignores the previous pending save', async () => {
  let complete!: (record: StoolBloodRecord) => void
  write = () => new Promise(resolve => { complete = resolve })
  const first = mount()
  await flush()
  first.act(() => fire(radio(first.current, 'yes'), 'onChange'))
  const pending = fire(form(first.current), 'onSubmit', { preventDefault() {} })
  first.unmount()
  const second = mount('patient-b')
  await flush()
  complete(row)
  await pending
  expect(textContent(second.current)).not.toContain('A-only note')
  expect(textContent(second.current)).not.toContain('已儲存')
  expect(radio(second.current, 'yes').props.checked).toBe(false)
  second.unmount()
})
test('opening a previously hidden panel refreshes untouched time but preserves a manually entered time', async () => {
  setSystemTime(new Date('2026-11-30T01:00:00Z'))
  let visible = false
  const view = renderHook(() => StoolBloodPage({ patientId: 'patient-a', userEmail: 'carer@example.test', canRecord: true, visible }), { defaultContext: { locale: 'zh', setLocale() {} } })
  await flush()
  const timeField = () => findAll(view.current, e => e.type === 'input' && e.props.type === 'datetime-local')[0]!
  expect(timeField().props.value).toBe('2026-11-30T09:00')
  setSystemTime(new Date('2026-11-30T07:00:00Z'))
  visible = true; view.rerender()
  expect(timeField().props.value).toBe('2026-11-30T15:00')
  view.act(() => fire(timeField(), 'onChange', { target: { value: '2026-11-29T13:00' } }))
  visible = false; view.rerender(); visible = true; view.rerender()
  expect(timeField().props.value).toBe('2026-11-29T13:00')
  view.unmount()
})
test('read-only caregiver can view records but cannot submit or delete', async () => {
  read = async () => [row]
  const view = renderHook(() => StoolBloodPage({ patientId: 'patient-a', userEmail: 'carer@example.test', canRecord: false, visible: true }), { defaultContext: { locale: 'zh', setLocale() {} } })
  await flush()
  expect(textContent(view.current)).toContain('A-only note')
  expect(textContent(view.current)).toContain('只能查看')
  expect(findAll(view.current, e => e.type === 'fieldset')[0]?.props.disabled).toBe(true)
  expect(findAll(view.current, e => e.type === 'button' && textContent(e) === '刪除')).toHaveLength(0)
  view.act(() => fire(radio(view.current, 'yes'), 'onChange'))
  await fire(form(view.current), 'onSubmit', { preventDefault() {} })
  expect(writes).toHaveLength(0)
  view.unmount()
})
test('an RLS zero-row deletion failure keeps the record and shows failure', async () => {
  read = async () => [row]
  remove = async () => { throw { code: 'PGRST116' } }
  const view = mount()
  await flush()
  await fire(findButton(view.current, '刪除'), 'onClick')
  await flush()
  expect(textContent(view.current)).toContain('A-only note')
  expect(textContent(view.current)).toContain('暫時無法刪除')
  expect(textContent(view.current)).not.toContain('已刪除')
  view.unmount()
})
test('saved status switches locale along with the rest of the page', async () => {
  const context = { locale: 'zh', setLocale() {} }
  const view = renderHook(() => StoolBloodPage({ patientId: 'patient-a', userEmail: 'carer@example.test', canRecord: true, visible: true }), { defaultContext: context })
  await flush()
  view.act(() => fire(radio(view.current, 'yes'), 'onChange'))
  await fire(form(view.current), 'onSubmit', { preventDefault() {} })
  expect(textContent(view.current)).toContain('已儲存。')
  context.locale = 'en'; view.rerender()
  expect(textContent(view.current)).toContain('Saved.')
  expect(textContent(view.current)).not.toContain('已儲存。')
  context.locale = 'id'; view.rerender()
  expect(textContent(view.current)).toContain('Tersimpan.')
  expect(textContent(view.current)).not.toContain('Saved.')
  view.unmount()
})
