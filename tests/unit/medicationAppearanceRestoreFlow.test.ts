/*
檔案用途：重現 #1344 的真實表單資料流，驗證合併覆蓋、延遲刷新與切換病人的還原行為。
所在層：tests/unit；只在 Supabase 邊界提供合成資料，實際執行父層 hook、表單與外觀資料層。
主要關聯：useMedicationAdminForm、ExistingPlanForm、useMedicationAppearanceOverride。
*/
import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { isValidElement, type ReactNode } from 'react'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import type { MedicationOption } from '../../src/lib/medication/medicationAdmin'
import type { PatientMedicationAppearanceOverride } from '../../src/types/database'
import type { MedicationAppearanceOverridePanelState } from '../../src/features/medication/hooks/useMedicationAppearanceOverride'

installReactHookHarness()

type Response = { data?: unknown; error?: unknown }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
const shared: MedicationOption = {
  id: 'med-1', drug_product_id: null, brand_name: 'Synthetic tablet', brand_name_zh: null,
  generic_name: 'Synthetic', strength_mg: 1, dosage_form: 'tablet', specialties: [],
  verification_status: 'manually_verified', tfda_license_number: null, nhi_drug_code: null,
  appearance_color: 'white', appearance_shape: 'round', appearance_photo_url: 'https://example.com/shared.webp',
  appearance_note: null, catalog_source: null, catalog_source_id: null,
}
const personal: PatientMedicationAppearanceOverride = {
  patient_id: 'patient-a', medication_id: shared.id, appearance_color: 'yellow', appearance_shape: 'oval',
  appearance_photo_url: 'https://example.com/personal.webp', appearance_note: 'TEST-OVERRIDE-B',
  updated_by: 'synthetic-actor', updated_at: '2026-10-01T00:00:00Z',
}
let overrides: PatientMedicationAppearanceOverride[]
let catalog: MedicationOption
let adminRead: ReturnType<typeof deferred<Response>> | null
let sharedRead: ReturnType<typeof deferred<Response>> | null
let deleteRead: ReturnType<typeof deferred<Response>> | null
let upsertRead: ReturnType<typeof deferred<Response>> | null
let deleteError: unknown
let sharedError: unknown
let allManagedByCaller: boolean
const writes: Array<{ table: string; kind: string; payload?: unknown; filters: Record<string, unknown> }> = []

function query(table: string) {
  let kind = 'select'
  let payload: unknown
  const filters: Record<string, unknown> = {}
  const result = (single = false): Promise<Response> => {
    if (kind === 'upsert') {
      writes.push({ table, kind, payload, filters })
      const saved = { ...personal, ...(payload as object) }
      overrides = [saved]
      return upsertRead?.promise ?? Promise.resolve({ data: saved })
    }
    if (kind === 'delete') {
      writes.push({ table, kind, filters })
      if (!deleteError) overrides = overrides.filter(row => row.patient_id !== filters.patient_id || row.medication_id !== filters.medication_id)
      return deleteRead?.promise ?? Promise.resolve({ error: deleteError })
    }
    if (table === 'medications') {
      return single
        ? sharedRead?.promise ?? Promise.resolve({ data: { ...catalog }, error: sharedError })
        : adminRead?.promise ?? Promise.resolve({ data: [{ ...catalog }] })
    }
    if (table === 'patient_medication_appearance_overrides') {
      return Promise.resolve({ data: overrides.filter(row => row.patient_id === filters.patient_id) })
    }
    if (table === 'medication_plans') return Promise.resolve({ data: [{
      id: 'synthetic-plan', patient_id: filters.patient_id, medication_id: shared.id,
      schedule_slot: 'morning', dose_amount: 1, dose_count: 1, as_needed: false, active: true, display_order: 0,
    }] })
    return Promise.resolve({ data: [] })
  }
  const chain = {
    select: () => chain, order: () => chain, limit: () => chain,
    eq: (key: string, value: unknown) => { filters[key] = value; return chain },
    delete: () => { kind = 'delete'; return chain },
    upsert: (value: unknown) => { kind = 'upsert'; payload = value; return chain },
    single: () => result(true),
    then: (resolve: (value: Response) => unknown, reject?: (reason: unknown) => unknown) => result().then(resolve, reject),
  }
  return chain
}
mock.module('../../src/lib/supabase', () => ({ supabase: {
  from: query,
  rpc: () => Promise.resolve({ data: [{ medication_id: shared.id, shared_with_others: !allManagedByCaller, all_managed_by_caller: allManagedByCaller }] }),
} }))

const { useMedicationAdminForm } = await import('../../src/features/medication/hooks/useMedicationAdminForm')
const { ExistingPlanForm } = await import('../../src/features/medication/components/ExistingPlanForm')
const { MedicationAppearanceOverridePanel } = await import('../../src/features/medication/components/MedicationAppearanceOverridePanel')
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

function findPanel(node: ReactNode): MedicationAppearanceOverridePanelState | undefined {
  if (Array.isArray(node)) return node.map(findPanel).find(Boolean)
  if (!isValidElement<{ children?: ReactNode; state?: MedicationAppearanceOverridePanelState }>(node)) return
  if (node.type === MedicationAppearanceOverridePanel) return node.props.state
  return findPanel(node.props.children)
}
const originalWindow = globalThis.window
beforeEach(() => {
  overrides = [{ ...personal }]
  catalog = { ...shared }
  adminRead = sharedRead = deleteRead = upsertRead = null
  deleteError = sharedError = null
  allManagedByCaller = false
  writes.length = 0
  globalThis.window = {
    location: { pathname: '/medication' },
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
  } as unknown as Window & typeof globalThis
})
afterEach(() => {
  if (originalWindow) globalThis.window = originalWindow
  else delete (globalThis as { window?: Window & typeof globalThis }).window
})

async function openForm() {
  let patientId = 'patient-a'
  const view = renderHook(() => {
    const form = useMedicationAdminForm({ patientId, isOwnPatient: false })
    const tree = ExistingPlanForm({ form, patientId, patientDisplayName: 'Synthetic patient', nameEnglishFirst: false })
    return { form, panel: findPanel(tree) }
  }, { defaultContext: { locale: 'zh', setLocale: () => {} } })
  await flush()
  view.act(() => { view.current.form.startEditingPlan(view.current.form.activePlanGroups[0][1][0]); view.current.form.setIsCorrectingMedication(true) })
  await flush()
  return { view, switchPatient: () => { patientId = 'patient-b'; view.rerender() } }
}

test('父層實際合併的 B 覆蓋在非同步還原後，仍開啟的表單顯示目前共用四欄', async () => {
  overrides[0].appearance_note = 'TEST-OVERRIDE-A'
  const { view } = await openForm()
  expect(view.current.form.selectedMedication?.appearance_source).toBe('patient_override')
  expect(view.current.panel?.note).toBe('TEST-OVERRIDE-A')
  view.act(() => view.current.panel!.setNote('TEST-OVERRIDE-B'))
  expect(await view.current.panel!.save()).toBe(true)
  expect(view.current.panel?.note).toBe('TEST-OVERRIDE-B')
  // 為什麼延遲父層：舊 bug 在成功提示之後才收到新 props，單獨餵原始目錄的 hook 測試抓不到。
  adminRead = deferred<Response>()
  catalog = { ...shared, appearance_color: 'pink', appearance_shape: 'triangle', appearance_photo_url: null }
  const restoring = view.current.panel!.restoreShared()
  await flush()
  expect(view.current.panel?.saving).toBe(true)
  expect(await view.current.panel!.save()).toBe(false)
  adminRead.resolve({ data: [{ ...catalog }] })
  await restoring
  await flush()
  expect(view.current.panel).toMatchObject({ existingOverride: null, color: 'pink', shape: 'triangle', photoUrl: '', note: '' })
  expect(overrides).toEqual([])
  expect(await view.current.panel!.save()).toBe(true)
  expect(writes.at(-1)?.payload).toMatchObject({ patient_id: 'patient-a', appearance_note: null, appearance_color: 'pink', appearance_shape: 'triangle', appearance_photo_url: null })
  expect(writes.every(write => write.table === 'patient_medication_appearance_overrides')).toBe(true)
  view.unmount()
})

for (const failure of ['delete', 'shared', 'refresh'] as const) {
  test(`還原的 ${failure} 失敗後，現在及舊事件回呼都不能把 B 寫回`, async () => {
    const { view } = await openForm()
    const staleSave = view.current.panel!.save
    if (failure === 'delete') deleteError = new Error('synthetic delete failure')
    if (failure === 'shared') sharedError = new Error('synthetic read failure')
    if (failure === 'refresh') adminRead = deferred<Response>()
    const restoring = view.current.panel!.restoreShared()
    await flush()
    if (failure === 'refresh') adminRead!.resolve({ error: new Error('synthetic refresh failure') })
    expect(await restoring).toBe(false)
    expect(view.current.panel?.loadError).not.toBeNull()
    expect(view.current.panel?.status?.zh).toContain(failure === 'delete' ? '還原失敗' : '已清除')
    const count = writes.length
    expect(await staleSave()).toBe(false)
    expect(await view.current.panel!.save()).toBe(false)
    expect(writes.length).toBe(count)
    expect(overrides.length).toBe(failure === 'delete' ? 1 : 0)
    view.unmount()
  })
}

test('首次共用讀取還在等待或失敗時，不得送出空白／舊覆蓋', async () => {
  sharedRead = deferred<Response>()
  const { view } = await openForm()
  expect(view.current.panel?.loading).toBe(true)
  expect(await view.current.panel!.save()).toBe(false)
  expect(await view.current.panel!.restoreShared()).toBe(false)
  sharedRead.resolve({ error: new Error('synthetic read failure') })
  await flush()
  expect(view.current.panel?.loadError).not.toBeNull()
  expect(await view.current.panel!.save()).toBe(false)
  expect(writes).toEqual([])
  view.unmount()
})

test('覆蓋的 null 四欄整組保留；相同病人的父層刷新不覆蓋正在編輯的草稿', async () => {
  overrides = [{ ...personal, appearance_color: null, appearance_shape: null, appearance_photo_url: null, appearance_note: null }]
  const { view } = await openForm()
  expect(view.current.panel).toMatchObject({ color: '', shape: '', photoUrl: '', note: '' })
  view.act(() => view.current.panel!.setNote('UNSAVED-SYNTHETIC'))
  await view.current.form.refreshAfterAppearanceOverrideChange()
  expect(view.current.panel?.note).toBe('UNSAVED-SYNTHETIC')
  view.unmount()
})

for (const pending of ['delete', 'shared', 'refresh'] as const) {
  test(`還原的 ${pending} 尚未完成就換病人，舊結果與舊 save 不得污染新病人`, async () => {
    const { view, switchPatient } = await openForm()
    const staleSave = view.current.panel!.save
    const delayed = deferred<Response>()
    if (pending === 'delete') deleteRead = delayed
    if (pending === 'shared') sharedRead = delayed
    if (pending === 'refresh') adminRead = delayed
    const restoring = view.current.panel!.restoreShared()
    await flush()
    // 新病人的讀取不延遲，讓舊病人的回應刻意最後才回來。
    deleteRead = sharedRead = adminRead = null
    switchPatient()
    await flush()
    expect(view.current.form.selectedMedication?.appearance_note).toBeNull()
    expect(view.current.panel).toMatchObject({ color: 'white', shape: 'round', photoUrl: shared.appearance_photo_url, note: '' })
    delayed.resolve({ data: pending === 'refresh' ? [{ ...personal }] : { ...personal } })
    expect(await restoring).toBe(false)
    await flush()
    expect(view.current.form.selectedMedication?.appearance_note).toBeNull()
    expect(view.current.panel).toMatchObject({ note: '', saving: false, loadError: null, status: null })
    expect(await staleSave()).toBe(false)
    expect(writes.every(write => write.kind !== 'delete' || write.filters.patient_id === 'patient-a')).toBe(true)
    view.unmount()
  })
}

test('收合後重開可從已清除的覆蓋恢復，不重新帶入 B', async () => {
  const { view } = await openForm()
  sharedError = new Error('synthetic read failure')
  expect(await view.current.panel!.restoreShared()).toBe(false)
  sharedError = null
  view.act(() => view.current.form.setIsCorrectingMedication(false))
  view.act(() => view.current.form.setIsCorrectingMedication(true))
  await flush()
  expect(view.current.panel).toMatchObject({ note: '', loadError: null, existingOverride: null })
  expect(await view.current.panel!.save()).toBe(true)
  expect(writes.at(-1)?.payload).toMatchObject({ appearance_note: null })
  view.unmount()
})

test('未核對且目前全由我管理的藥，還原期間與之後不跳回帶有舊值的共用修正表單', async () => {
  catalog.verification_status = 'unverified'
  allManagedByCaller = true
  const { view } = await openForm()
  adminRead = deferred<Response>()
  const restoring = view.current.panel!.restoreShared()
  await flush()
  expect(view.current.panel).toMatchObject({ saving: true, scenario: 'shared_with_others' })
  adminRead.resolve({ data: [{ ...catalog }] })
  expect(await restoring).toBe(true)
  expect(view.current.panel).toMatchObject({ note: '', color: 'white', scenario: 'shared_with_others' })
  expect(writes.every(write => write.table === 'patient_medication_appearance_overrides')).toBe(true)
  view.unmount()
})

for (const result of ['success', 'shared-failure', 'refresh-failure'] as const) {
  test(`${result} 還原後收合再開 direct，必須以重讀共用值取代父層殘留 B`, async () => {
    catalog.verification_status = 'unverified'
    allManagedByCaller = true
    const { view } = await openForm()
    expect(view.current.form.appearanceColor).toBe('yellow')
    if (result === 'shared-failure') sharedError = new Error('synthetic read failure')
    if (result === 'refresh-failure') adminRead = deferred<Response>()
    const restoring = view.current.panel!.restoreShared()
    await flush()
    adminRead?.resolve({ error: new Error('synthetic refresh failure') })
    expect(await restoring).toBe(result === 'success')
    sharedError = null
    adminRead = null
    view.act(() => view.current.form.setIsCorrectingMedication(false))
    view.act(() => view.current.form.setIsCorrectingMedication(true))
    await flush()
    expect(view.current.panel).toBeUndefined()
    expect(view.current.form.appearanceColor).toBe('white')
    expect(view.current.form.appearanceShape).toBe('round')
    expect(view.current.form.appearancePhotoUrl).toBe(shared.appearance_photo_url!)
    view.act(() => view.current.form.setAppearanceColor('green'))
    await view.current.form.refreshAfterAppearanceOverrideChange()
    expect(view.current.form.appearanceColor).toBe('green')
    view.unmount()
  })
}

for (const pending of ['upsert', 'refresh'] as const) {
  test(`save 的 ${pending} 未完成時，重入 save／restore 都不新增寫入`, async () => {
    const { view } = await openForm()
    const delayed = deferred<Response>()
    if (pending === 'upsert') upsertRead = delayed
    else adminRead = delayed
    const saving = view.current.panel!.save()
    await flush()
    expect(view.current.panel?.saving).toBe(true)
    expect(await view.current.panel!.save()).toBe(false)
    expect(await view.current.panel!.restoreShared()).toBe(false)
    expect(writes.length).toBe(1)
    delayed.resolve({ data: pending === 'upsert' ? { ...personal } : [{ ...catalog }] })
    expect(await saving).toBe(true)
    view.unmount()
  })
}

for (const cancel of ['reopen', 'unmount'] as const) {
  test(`等待還原共用讀取時 ${cancel}，舊結果不能重新回填 B`, async () => {
    const { view } = await openForm()
    sharedRead = deferred<Response>()
    const delayed = sharedRead
    const staleSave = view.current.panel!.save
    const restoring = view.current.panel!.restoreShared()
    await flush()
    sharedRead = null
    if (cancel === 'unmount') view.unmount()
    else {
      view.act(() => view.current.form.setIsCorrectingMedication(false))
      view.act(() => view.current.form.setIsCorrectingMedication(true))
      await flush()
    }
    delayed.resolve({ data: { ...personal } })
    expect(await restoring).toBe(false)
    expect(await staleSave()).toBe(false)
    if (cancel === 'reopen') {
      expect(view.current.panel).toMatchObject({ note: '', color: 'white', status: null })
      view.unmount()
    }
    expect(writes.filter(write => write.kind === 'upsert')).toEqual([])
  })
}
