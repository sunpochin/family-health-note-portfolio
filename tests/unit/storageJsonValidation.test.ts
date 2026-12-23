/*
檔案用途：集中驗證本機儲存（localStorage／sessionStorage）反序列化邊界對損毀 JSON、型別錯置 JSON 與舊版缺欄位 JSON 的安全降級與壞資料清理行為（issue #1457）。
所在層：tests/unit；覆蓋 storageJson 與 8 個本機儲存模組，確保合法資料向下相容且壞資料絕不引發未捕獲例外或污染其他人的快取。
主要關聯：storageJson、localCache、localPreferenceStorage、dailyCarePreferences、dailyCareSectionPreference、trendPreference、appLockPreference、bloodPressureMeasurementSession、onboardingWizard、demoHandoff、demoStorage/store、medicationSequencePending。
*/
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'

mock.module('../../src/lib/supabase', () => ({ supabase: {} }))

import { isJsonRecord, parseStorageJson, safeRemoveStorageKey } from '../../src/lib/storageJson'
import { readLocalCache, reviveCachedList } from '../../src/lib/localCache'
import { readLocalKeyedEntry, writeLocalKeyedEntry } from '../../src/lib/preferences/localPreferenceStorage'
import { readLastDailyCareSection, saveLastDailyCareSection } from '../../src/lib/preferences/dailyCareSectionPreference'
import { readTrendExpanded, saveTrendExpanded } from '../../src/lib/preferences/trendPreference'
import { DEFAULT_APP_LOCK_PREFERENCE, parseAppLockPreference, readAppLockPreference } from '../../src/lib/preferences/appLockPreference'
import { readBloodPressureMeasurementSession } from '../../src/lib/bloodPressureMeasurementSession'
import { hasCompletedOnboardingWizard, markOnboardingWizardCompleted } from '../../src/lib/onboardingWizard'
import { readDemoModuleHandoff } from '../../src/lib/demoHandoff'
import { loadState } from '../../src/lib/demoStorage/store'
import { sequenceUseEvidence, type PendingSequenceUse } from '../../src/lib/medication/medicationSequencePending'

const { readDailyCarePreference } = await import('../../src/lib/preferences/dailyCarePreferences')

function makeMemoryStorage() {
  const map = new Map<string, string>()
  const storage: Storage = {
    get length() { return map.size },
    key(index: number) { return [...map.keys()][index] ?? null },
    getItem(key: string) { return map.get(key) ?? null },
    setItem(key: string, value: string) { map.set(key, value) },
    removeItem(key: string) { map.delete(key) },
    clear() { map.clear() },
  }
  return { map, storage }
}

const localMem = makeMemoryStorage()
const sessionMem = makeMemoryStorage()
const prevLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

beforeAll(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: localMem.storage,
  })
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { pathname: '/demo' },
      localStorage: localMem.storage,
      sessionStorage: sessionMem.storage,
    },
  })
})

afterAll(() => {
  if (prevLocal) Object.defineProperty(globalThis, 'localStorage', prevLocal)
  else Reflect.deleteProperty(globalThis, 'localStorage')
  if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

beforeEach(() => {
  localMem.map.clear()
  sessionMem.map.clear()
})

describe('storageJson helpers', () => {
  test('isJsonRecord accepts plain objects and rejects null, arrays, and primitives', () => {
    expect(isJsonRecord({})).toBe(true)
    expect(isJsonRecord({ a: 1 })).toBe(true)
    expect(isJsonRecord(null)).toBe(false)
    expect(isJsonRecord([])).toBe(false)
    expect(isJsonRecord('str')).toBe(false)
    expect(isJsonRecord(42)).toBe(false)
  })

  test('parseStorageJson returns ok:false on corrupt JSON without throwing', () => {
    expect(parseStorageJson('{broken')).toEqual({ ok: false })
    expect(parseStorageJson('{"ok":1}')).toEqual({ ok: true, value: { ok: 1 } })
  })

  test('safeRemoveStorageKey tolerates missing removeItem or throwing storage and reports boolean status', () => {
    expect(safeRemoveStorageKey(undefined, 'k')).toBe(false)
    expect(safeRemoveStorageKey({}, 'k')).toBe(false)
    expect(safeRemoveStorageKey({ removeItem: () => { throw new Error('blocked') } }, 'k')).toBe(false)
    localMem.map.set('k', 'v')
    expect(safeRemoveStorageKey(localMem.storage, 'k')).toBe(true)
    expect(localMem.map.has('k')).toBe(false)
  })
})

describe('localCache corrupt-data cleanup & isolation', () => {
  const isItem = (v: unknown): v is { id: string } => isJsonRecord(v) && typeof v.id === 'string'

  test('clears only the broken key on corrupt JSON or mismatched shape without touching another patient key', () => {
    localMem.map.set('bp-patient-a', '{broken')
    localMem.map.set('bp-patient-b', JSON.stringify({ value: [{ id: 'ok' }], savedAt: '2026-08-01T00:00:00.000Z' }))

    expect(readLocalCache('bp-patient-a', parsed => reviveCachedList(parsed, isItem))).toBeNull()
    expect(localMem.map.has('bp-patient-a')).toBe(false)
    expect(readLocalCache('bp-patient-b', parsed => reviveCachedList(parsed, isItem))?.value).toEqual([{ id: 'ok' }])

    localMem.map.set('bp-patient-c', JSON.stringify({ value: 'not-an-array' }))
    expect(readLocalCache('bp-patient-c', parsed => reviveCachedList(parsed, isItem))).toBeNull()
    expect(localMem.map.has('bp-patient-c')).toBe(false)
  })
})

describe('localPreferenceStorage keyed entries', () => {
  test('clears non-record roots (array/null/corrupt), blocks prototype lookup, and recovers on write', () => {
    localMem.map.set('pref-key', '["unexpected"]')
    expect(readLocalKeyedEntry('pref-key', '0', v => (typeof v === 'string' ? v : undefined))).toBeUndefined()
    expect(localMem.map.has('pref-key')).toBe(false)

    localMem.map.set('pref-key', JSON.stringify({ real: 'ok' }))
    expect(readLocalKeyedEntry('pref-key', 'toString', v => v)).toBeUndefined()

    // 寫入遇到壞 JSON 時應從空物件復原，而不是永久卡住寫不進去。
    localMem.map.set('pref-key', '{corrupt')
    writeLocalKeyedEntry('pref-key', 'patient-1', 'bloodPressure')
    expect(readLocalKeyedEntry('pref-key', 'patient-1', v => (typeof v === 'string' ? v : undefined))).toBe('bloodPressure')
  })

  test('dailyCareSectionPreference rejects invalid module ids and non-strings', () => {
    localMem.map.set('family-health-note.daily-care-last-section', JSON.stringify({ 'p-1': 123, 'p-2': 'legacyRemovedModule', 'p-3': 'medication' }))
    expect(readLastDailyCareSection('p-1')).toBeNull()
    expect(readLastDailyCareSection('p-2')).toBeNull()
    expect(readLastDailyCareSection('p-3')).toBe('medication')

    localMem.map.set('family-health-note.daily-care-last-section', '[]')
    saveLastDailyCareSection('p-1', 'weight')
    expect(readLastDailyCareSection('p-1')).toBe('weight')
  })

  test('dailyCarePreferences ignores wrong-typed flags and keeps legacy partial fields compatible', () => {
    // 壞型別（例如把 false 存成字串 "false" 或整筆塞成陣列）不得當真值覆蓋設定。
    localMem.map.set('family-health-note.daily-care-visibility', JSON.stringify({
      'p-1': { bloodPressure: 'false', temperature: false, useCustomTemplate: 'yes' },
      'p-2': ['wrong'],
    }))
    const p1 = readDailyCarePreference('p-1')
    expect(p1.preference.bloodPressure).toBe(true)
    expect(p1.preference.temperature).toBe(false)
    expect(p1.useCustomTemplate).toBe(false)

    const p2 = readDailyCarePreference('p-2')
    expect(p2.preference.bloodPressure).toBe(true)
    expect(p2.useCustomTemplate).toBe(false)
  })

  test('trendPreference clears corrupt root and recovers on next write', () => {
    localMem.map.set('family-health-note.trend-expanded', 'null')
    expect(readTrendExpanded('bloodPressure')).toBe(false)
    expect(localMem.map.has('family-health-note.trend-expanded')).toBe(false)

    localMem.map.set('family-health-note.trend-expanded', '[true]')
    saveTrendExpanded('bloodPressure', true)
    expect(readTrendExpanded('bloodPressure')).toBe(true)
  })
})

describe('appLockPreference runtime validation', () => {
  test('rejects arrays/primitives, clears broken key, and preserves legacy missing timeoutMinutes', () => {
    expect(parseAppLockPreference('[]')).toBeUndefined()
    expect(parseAppLockPreference('"enabled"')).toBeUndefined()
    // 舊版若只存 enabled 而缺少 timeoutMinutes，仍應向下相容並補上預設逾時。
    expect(parseAppLockPreference('{"enabled":true}')).toEqual({ enabled: true, timeoutMinutes: 5 })

    localMem.map.set('family-health-note.app-lock', '{bad-json')
    expect(readAppLockPreference()).toEqual(DEFAULT_APP_LOCK_PREFERENCE)
    expect(localMem.map.has('family-health-note.app-lock')).toBe(false)
  })
})

describe('bloodPressureMeasurementSession runtime validation', () => {
  const key = 'family-health-note.blood-pressure-measurement-session'

  test('clears corrupt, null, array, or wrong-typed pulse payloads', () => {
    for (const payload of ['{bad', 'null', '[]', JSON.stringify({
      patientId: 'p-1',
      sessionKey: 'k-1',
      deadline: 1000,
      firstRecord: { systolic: 120, diastolic: 80, pulse: '70' },
    })]) {
      sessionMem.map.set(key, payload)
      expect(readBloodPressureMeasurementSession()).toBeNull()
      expect(sessionMem.map.has(key)).toBe(false)
    }
  })

  test('accepts legacy payload that omits pulse by normalizing pulse to null', () => {
    sessionMem.map.set(key, JSON.stringify({
      patientId: 'p-1',
      sessionKey: 'k-1',
      deadline: 1000,
      firstRecord: { systolic: 120, diastolic: 80 },
    }))
    expect(readBloodPressureMeasurementSession()).toEqual({
      patientId: 'p-1',
      sessionKey: 'k-1',
      deadline: 1000,
      firstRecord: { systolic: 120, diastolic: 80, pulse: null },
    })
  })
})

describe('onboardingWizard runtime validation', () => {
  const key = 'family-health-note.onboarding-wizard-completed'

  test('clears corrupt or non-array payloads and filters non-string entries', () => {
    localMem.map.set(key, '{broken')
    expect(hasCompletedOnboardingWizard('p-1')).toBe(false)
    expect(localMem.map.has(key)).toBe(false)

    localMem.map.set(key, JSON.stringify({ 'p-1': true }))
    expect(hasCompletedOnboardingWizard('p-1')).toBe(false)
    expect(localMem.map.has(key)).toBe(false)

    localMem.map.set(key, JSON.stringify(['p-1', 123, null, '']))
    expect(hasCompletedOnboardingWizard('p-1')).toBe(true)
    markOnboardingWizardCompleted('p-2')
    expect(JSON.parse(localMem.map.get(key) ?? '[]')).toEqual(['p-1', 'p-2'])
  })
})

describe('demoHandoff runtime validation', () => {
  const key = 'family-health-note.demo-handoff.v1'

  test('clears corrupt, null, array, or non-array moduleIds payloads', () => {
    for (const payload of ['{broken', 'null', '[]', JSON.stringify({ moduleIds: 'bloodPressure' })]) {
      localMem.map.set(key, payload)
      expect(readDemoModuleHandoff()).toBeNull()
      expect(localMem.map.has(key)).toBe(false)
    }
  })

  test('keeps legacy handoff missing capturedAt compatible', () => {
    localMem.map.set(key, JSON.stringify({ moduleIds: ['bloodPressure', 42, 'invalid'], useCustomTemplate: 'yes' }))
    const handoff = readDemoModuleHandoff()
    expect(handoff?.moduleIds).toEqual(['bloodPressure'])
    expect(handoff?.useCustomTemplate).toBe(false)
    expect(typeof handoff?.capturedAt).toBe('string')
  })
})

describe('demoStorage store runtime validation', () => {
  const key = 'family-health-note.demo-state.v3'

  test('clears corrupt JSON or broken root structure and falls back to initial state', () => {
    for (const payload of ['{broken', 'null', '[]', JSON.stringify({ version: 1, bpRecords: 'not-array' })]) {
      localMem.map.set(key, payload)
      const state = loadState()
      expect(state.version).toBe(1)
      expect(Array.isArray(state.bpRecords)).toBe(true)
      expect(localMem.map.has(key)).toBe(false)
    }
  })

  test('keeps legacy v3 snapshot missing newer optional arrays and normalizes bad optional field types', () => {
    localMem.map.set(key, JSON.stringify({
      version: 1,
      bpRecords: [{ id: 'bp-1', patient_id: 'p-1', systolic: 120, diastolic: 80, pulse: 70, measured_at: '2026-08-01T00:00:00.000Z', created_at: '2026-08-01T00:00:00.000Z' }],
      medications: [],
      medicationPlans: [],
      medicationLogs: [],
      medicationChanges: [],
      temperatureRecords: 'corrupted',
      deletedCareTimelineIds: ['tl-1', 123, null],
    }))
    const state = loadState()
    expect(state.bpRecords).toHaveLength(1)
    expect(state.temperatureRecords).toEqual([])
    expect(state.stoolBloodRecords).toEqual([])
    expect(state.deletedCareTimelineIds).toEqual(['tl-1'])
  })
})

describe('medicationSequencePending fail-closed validation', () => {
  const valid: PendingSequenceUse = {
    owner: 'owner@example.test',
    patient_id: 'patient-a',
    run_id: 'run-a',
    step: 0,
    request_id: 'req-a',
    taken_at: '2026-10-22T00:00:00Z',
    reason: 'Synthetic',
  }
  const storageKey = 'family-health-note.sequence-pending.v1:owner%40example.test:patient-a:req-a'

  test('throws sequence_pending_storage_invalid on corrupt or wrong-typed JSON without deleting clinical evidence', () => {
    for (const payload of [
      '{broken',
      'null',
      '[]',
      JSON.stringify({ ...valid, owner: 123 }),
      JSON.stringify({ ...valid, step: '0' }),
      JSON.stringify({ ...valid, failure_code: 404 }),
    ]) {
      const mem = makeMemoryStorage()
      mem.map.set(storageKey, payload)
      expect(() => sequenceUseEvidence(valid.owner, valid.patient_id, mem.storage)).toThrow('sequence_pending_storage_invalid')
      // 臨床待補送證據損毀時必須保留原鍵、進入 fail-closed 警示，絕不可靜默刪除。
      expect(mem.map.has(storageKey)).toBe(true)
    }
  })
})
