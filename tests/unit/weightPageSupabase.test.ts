/*
檔案用途：驗證體重頁切換病人時的狀態重置、讀取失敗禁用儲存、update 條件綁定 patient_id 與在途回應隔離。
所在層：tests/unit；使用可追蹤的 Supabase query chain mock 與 React hook harness，不連網。
主要關聯：src/features/vitals/pages/WeightPage.tsx、patient_weight_measurement_records、AGENTS.md § 3.5。
*/
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import { findAll, findButton, fire, textContent } from './helpers/elementTree'
import { taipeiWeightDate } from '../../src/lib/weight'

installReactHookHarness()

type QueryResult = { data: unknown; error: unknown }
type Filter = [column: string, value: unknown]
type Write = { table: string; operation: 'insert' | 'update'; payload: unknown; filters: Filter[] }

let readHandler: (filters: Filter[]) => Promise<QueryResult> = async () => ({ data: [], error: null })
let writeHandler: (write: Write) => Promise<QueryResult> = async () => ({ data: null, error: null })
const writes: Write[] = []

const supabase = {
  from(table: string) {
    let mode: 'read' | 'write' = 'read'
    const filters: Filter[] = []
    let currentWrite: Write | undefined
    const chain: Record<string, (...args: unknown[]) => unknown> = {}
    chain.select = (..._args) => chain
    chain.eq = (column: unknown, value: unknown) => {
      const filter: Filter = [String(column), value]
      filters.push(filter)
      if (currentWrite) currentWrite.filters.push(filter)
      return chain
    }
    chain.order = (..._args) => chain
    chain.limit = (..._args) => chain
    chain.insert = (payload: unknown) => {
      mode = 'write'
      currentWrite = { table, operation: 'insert', payload, filters: [...filters] }
      writes.push(currentWrite)
      return chain
    }
    chain.update = (payload: unknown) => {
      mode = 'write'
      currentWrite = { table, operation: 'update', payload, filters: [...filters] }
      writes.push(currentWrite)
      return chain
    }
    chain.single = () => mode === 'write' && currentWrite ? writeHandler(currentWrite) : readHandler(filters)
    chain.then = (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
      const promise = mode === 'write' && currentWrite ? writeHandler(currentWrite) : readHandler(filters)
      return promise.then(onFulfilled, onRejected)
    }
    return chain
  },
}

mock.module('../../src/lib/supabase', () => ({ supabase }))
mock.module('../../src/lib/demoStorage', () => ({
  isDemoMode: () => false,
  readDemoWeightRecords: () => [],
  saveDemoWeightRecord: () => undefined,
}))

const { WeightPage } = await import('../../src/features/vitals/pages/WeightPage')

const context = { locale: 'zh' as const, setLocale: () => undefined }
const flush = () => new Promise(resolve => setTimeout(resolve, 0))
const weightInput = (tree: unknown) => findAll(tree, element => element.type === 'input' && element.props.id === 'weight-kg')[0]!

const todayRecordA = () => ({
  id: 'weight-a-1',
  patient_id: 'patient-a',
  weight_kg: 61.5,
  measured_on: taipeiWeightDate(),
  measurement_number: 1,
  measured_at: '2026-12-24T01:00:00.000Z',
})

beforeEach(() => {
  writes.length = 0
  readHandler = async () => ({ data: [], error: null })
  writeHandler = async () => ({ data: null, error: null })
})

describe('WeightPage patient isolation', () => {
  test('clears editing state on patient switch and disables saving while loading or after load failure', async () => {
    let currentPatientId = 'patient-a'
    let resolveB!: (result: QueryResult) => void
    readHandler = filters => {
      const pid = filters.find(([col]) => col === 'patient_id')?.[1]
      if (pid === 'patient-a') return Promise.resolve({ data: [todayRecordA()], error: null })
      return new Promise(resolve => { resolveB = resolve })
    }

    const view = renderHook(() => WeightPage({ patientId: currentPatientId, userEmail: 'CARE@EXAMPLE.COM', embedded: true }), { defaultContext: context })
    await flush()
    expect(textContent(view.current)).toContain('61.50 kg')
    view.act(() => fire(findButton(view.current, '修改'), 'onClick'))
    expect(weightInput(view.current).props.value).toBe(61.5)
    expect(findButton(view.current, '更新這筆').props.disabled).toBe(false)

    // 切到病人 B 且讀取尚未完成：必須立即清掉 A 的編輯槽位與數值並鎖住儲存。
    currentPatientId = 'patient-b'
    view.rerender()
    expect(weightInput(view.current).props.value).toBe('')
    expect(textContent(view.current)).not.toContain('61.50 kg')
    expect(textContent(view.current)).not.toContain('正在修改')
    expect(findButton(view.current, '儲存體重').props.disabled).toBe(true)

    // 病人 B 讀取失敗：持續保持空資料與禁用儲存，不能保留 A 的 row UUID。
    resolveB({ data: null, error: new Error('network down') })
    await flush()
    expect(textContent(view.current)).toContain('目前無法讀取體重紀錄')
    expect(textContent(view.current)).not.toContain('61.50 kg')
    expect(findButton(view.current, '儲存體重').props.disabled).toBe(true)
    await view.act(() => fire(findButton(view.current, '儲存體重'), 'onClick'))
    expect(writes).toEqual([])
    view.unmount()
  })

  test('scopes updates by patient_id and drops stale save completions after switching patients', async () => {
    let currentPatientId = 'patient-a'
    let resolveSave!: (result: QueryResult) => void
    const recordA = todayRecordA()
    readHandler = filters => {
      const pid = filters.find(([col]) => col === 'patient_id')?.[1]
      return Promise.resolve({ data: pid === 'patient-a' ? [recordA] : [], error: null })
    }
    writeHandler = () => new Promise(resolve => { resolveSave = resolve })

    const view = renderHook(() => WeightPage({ patientId: currentPatientId, userEmail: 'CARE@EXAMPLE.COM', embedded: true }), { defaultContext: context })
    await flush()
    view.act(() => fire(findButton(view.current, '修改'), 'onClick'))
    view.act(() => fire(weightInput(view.current), 'onChange', { target: { value: '62' } }))
    view.act(() => fire(findButton(view.current, '更新這筆'), 'onClick'))

    expect(writes[0]).toMatchObject({
      table: 'patient_weight_measurement_records',
      operation: 'update',
      payload: { patient_id: 'patient-a', weight_kg: 62 },
      filters: [['id', 'weight-a-1'], ['patient_id', 'patient-a']],
    })

    // 送出後切到病人 B，A 的回應晚到時不可把 A 的體重寫回 B 的畫面。
    currentPatientId = 'patient-b'
    view.rerender()
    await flush()
    resolveSave({ data: { ...recordA, weight_kg: 62 }, error: null })
    await flush()
    expect(textContent(view.current)).not.toContain('62.00 kg')
    expect(textContent(view.current)).not.toContain('體重已儲存。')
    view.unmount()
  })
})
