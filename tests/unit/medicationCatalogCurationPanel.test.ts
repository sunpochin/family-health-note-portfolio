/* 檔案用途：實際操作管理員修正表單，驗證外用包裝濃度與口服 mg 切換及提交。所在層：unit；僅合成資料。 */
import { expect, mock, test } from 'bun:test'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'

installReactHookHarness()
const calls: unknown[][] = []
const row = { id: 'synthetic', brandName: 'Synthetic', brandNameZh: '', genericName: 'Synthetic', dosageForm: 'eye_drop',
  productKind: 'drug', strengthMg: null, strengthLabel: '0.5%', verificationStatus: 'unverified', sharedWithOthers: false, updatedAt: '2026-10-23' }
const state = { rows: [row], loading: false, loadingMore: false, hasMore: false, loadError: null, actionSaving: {}, actionErrors: {},
  loadOnce() {}, loadMore() {}, fetchRows() {}, verify() {}, unverify() {}, merge() {},
  async editIdentity(...args: unknown[]) { calls.push(args); return true } }
mock.module('../../src/features/system-admin/hooks/useMedicationCatalogCuration', () => ({ useMedicationCatalogCuration: () => state }))
const { MedicationCatalogCurationPanel } = await import('../../src/features/system-admin/components/MedicationCatalogCurationPanel')

type Props = { children?: ReactNode; placeholder?: string; value?: string; disabled?: boolean; onClick?: () => unknown; onChange?: (e: { target: { value: string } }) => void }
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children)]
}

test('curator form requires printed strength for drops and fresh mg after changing to a tablet', async () => {
  calls.length = 0
  const view = renderHook(() => MedicationCatalogCurationPanel(), { defaultContext: { locale: 'zh', setLocale() {} } })
  const nodes = () => elements(view.current)
  const button = (name: string) => nodes().find(n => n.type === 'button' && n.props.children === name)!
  const input = (placeholder: string) => nodes().find(n => n.type === 'input' && n.props.placeholder === placeholder)!
  view.act(() => button('改身分').props.onClick!())
  expect(input('包裝上的劑量').props.value).toBe('0.5%')
  expect(input('mg')).toBeUndefined()
  const reason = nodes().find(n => n.type === 'input' && !n.props.placeholder)!
  view.act(() => reason.props.onChange!({ target: { value: 'Synthetic correction' } }))
  view.act(() => input('包裝上的劑量').props.onChange!({ target: { value: '' } }))
  expect(button('儲存').props.disabled).toBe(true)
  view.act(() => input('包裝上的劑量').props.onChange!({ target: { value: '5 mg/mL' } }))
  expect(button('儲存').props.disabled).toBe(false)
  await button('儲存').props.onClick!()
  expect(calls[0][1]).toMatchObject({ dosageForm: 'eye_drop', strengthMg: null, strengthLabel: '5 mg/mL' })
  view.act(() => button('改身分').props.onClick!())
  view.act(() => input('劑型').props.onChange!({ target: { value: 'tablet' } }))
  expect(input('mg').props.value).toBe('')
  expect(input('包裝上的劑量')).toBeUndefined()
  expect(button('儲存').props.disabled).toBe(true)
  view.act(() => input('mg').props.onChange!({ target: { value: '10' } }))
  expect(button('儲存').props.disabled).toBe(false)
  await button('儲存').props.onClick!()
  expect(calls[1][1]).toMatchObject({ dosageForm: 'tablet', strengthMg: 10, strengthLabel: '' })
  view.unmount()
})
