/*
檔案用途：驗證 InputPage 會即時同步本機「顯示血壓語音輸入草稿」偏好，涵蓋同分頁自訂事件、跨分頁 storage 事件與卸載清理。
所在層：tests/unit；透過最小 reactHookHarness 掛載 InputPage，不啟動瀏覽器。
主要關聯：src/features/vitals/pages/InputPage.tsx、src/lib/preferences/careHelperPreferences.ts、VoiceInputDraft。
*/
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { installReactHookHarness, renderHook } from './helpers/reactHookHarness'
import { flattenElements } from './helpers/elementTree'

installReactHookHarness()

const actualI18n = await import('../../src/lib/i18n')
mock.module('../../src/lib/i18n', () => ({
  ...actualI18n,
  useI18n: () => ({ text: (item: { en: string }) => item.en, locale: 'en', setLocale: () => {} }),
}))

mock.module('../../src/features/vitals/hooks/useBpEvaluator', () => ({
  useBpEvaluator: () => ({ evaluateNow: () => ({ level: 'normal', pulseWarning: false }), evaluateAt: () => ({ level: 'normal', pulseWarning: false }) }),
}))

mock.module('../../src/hooks/useKeyboardViewport', () => ({ useKeyboardViewport: () => false }))

const formState = {
  systolic: 120, diastolic: 80, pulse: 70,
  handleSystolicChange: () => {}, handleDiastolicChange: () => {}, handlePulseChange: () => {},
  pendingAdvanceField: null, clearAutoAdvanceTimer: () => {},
  status: 'idle', errMsg: '', limitBlockedReading: null,
  notifyFailed: false, familyAlertSkipped: false, familyDelivery: 'not_sent',
  everSubmitted: false, canSubmit: true, tone: 'ok', submit: () => {},
  session: 'pagi', showRestPrompt: false, showDoneMsg: false, summary: null,
  displayedRule: null, submittedTone: 'ok', resetMeasurementFlow: () => {},
  pendingRecords: [], pendingViewRecords: [], pendingSyncing: false, pendingSyncError: false, pendingSyncErrorTexts: [], pendingLastAttemptAt: null,
  syncPendingRecords: async () => {}, otherPatientsPendingCount: 0, otherPatientNotifyProblems: [],
  dailyRecordsVersion: 0, optimisticRecord: null,
  latest: { record: null, loading: false, error: null, refetch: () => {} },
}
mock.module('../../src/features/vitals/hooks/useBloodPressureInputForm', () => ({ useBloodPressureInputForm: () => formState }))

const { InputPage } = await import('../../src/features/vitals/pages/InputPage')
const { VoiceInputDraft } = await import('../../src/features/vitals/components/VoiceInputDraft')
const { saveShowVoiceInputPreference } = await import('../../src/lib/preferences/careHelperPreferences')

function createMockStorage() {
  const store = new Map<string, string>()
  return {
    store,
    storage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
      removeItem: (key: string) => { store.delete(key) },
    },
  }
}

function createMockWindow() {
  const target = new EventTarget()
  const activeListeners = new Map<string, number>()
  return {
    activeListeners,
    window: {
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        activeListeners.set(type, (activeListeners.get(type) ?? 0) + 1)
        target.addEventListener(type, listener)
      },
      removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        const next = Math.max(0, (activeListeners.get(type) ?? 0) - 1)
        activeListeners.set(type, next)
        target.removeEventListener(type, listener)
      },
      dispatchEvent: (event: Event) => target.dispatchEvent(event),
    },
  }
}

const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

let storageFixture: ReturnType<typeof createMockStorage>
let windowFixture: ReturnType<typeof createMockWindow>

beforeEach(() => {
  storageFixture = createMockStorage()
  windowFixture = createMockWindow()
  Object.defineProperty(globalThis, 'localStorage', {
    value: storageFixture.storage,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'window', {
    value: windowFixture.window,
    configurable: true,
    writable: true,
  })
})

afterEach(() => {
  if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  else Reflect.deleteProperty(globalThis, 'localStorage')
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
})

function hasVoiceDraft(tree: ReturnType<typeof InputPage>) {
  return flattenElements(tree).some(node => node.type === VoiceInputDraft)
}

describe('InputPage voice input preference live sync', () => {
  test('toggles VoiceInputDraft immediately on same-tab save and cross-tab storage events, then cleans up listeners on unmount', () => {
    const view = renderHook(() => InputPage({
      subject: 'patient-1',
      patientId: 'patient-1',
      availablePatients: [],
      onSubjectSelect: () => {},
      embedded: true,
      visible: true,
    }))

    expect(hasVoiceDraft(view.current)).toBe(false)

    // 模擬設定頁在同一分頁開啟語音輸入草稿；已掛載的 InputPage 必須立即顯示，不需重整。
    view.act(() => {
      saveShowVoiceInputPreference(true)
    })
    expect(hasVoiceDraft(view.current)).toBe(true)

    // 模擬同分頁關閉；必須立即卸載，讓 VoiceInputDraft 的 cleanup 中止收音。
    view.act(() => {
      saveShowVoiceInputPreference(false)
    })
    expect(hasVoiceDraft(view.current)).toBe(false)

    // 模擬另一個分頁直接寫入 localStorage 並觸發 storage 事件。
    view.act(() => {
      storageFixture.store.set('family-health-note.show-voice-input', 'true')
      windowFixture.window.dispatchEvent(Object.assign(new Event('storage'), {
        key: 'family-health-note.show-voice-input',
        storageArea: storageFixture.storage,
      }))
    })
    expect(hasVoiceDraft(view.current)).toBe(true)

    // 模擬另一個分頁清除 localStorage（key === null），必須回到預設關閉。
    view.act(() => {
      storageFixture.store.clear()
      windowFixture.window.dispatchEvent(Object.assign(new Event('storage'), {
        key: null,
        storageArea: storageFixture.storage,
      }))
    })
    expect(hasVoiceDraft(view.current)).toBe(false)

    view.unmount()
    expect(windowFixture.activeListeners.get('family-health-note:show-voice-input-change')).toBe(0)
    expect(windowFixture.activeListeners.get('storage')).toBe(0)
  })
})
