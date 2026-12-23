/*
檔案用途：驗證更新提示與 worker 接管的生命週期，避免重複更新或提前重開。
所在層：tests/unit；使用合成 worker 事件，不代表 iOS 真機驗收。
主要關聯：src/lib/pwaUpdate.ts、PwaUpdatePrompt.tsx。
*/
import { describe, expect, test } from 'bun:test'
import { activateWaitingPwaUpdate, canApplyPwaUpdate, canCheckForPwaUpdate, hasPendingPwaUpdate, PWA_UPDATE_CHECK_INTERVAL_MS } from '../../src/lib/pwaUpdate'
import { hasAnyUnsavedInput } from '../../src/lib/pwaUpdateGuard'

describe('PWA update checks', () => {
  test('checks only while the app is visible and online', () => {
    expect(canCheckForPwaUpdate({ online: true, visibilityState: 'visible' })).toBe(true)
    expect(canCheckForPwaUpdate({ online: false, visibilityState: 'visible' })).toBe(false)
    expect(canCheckForPwaUpdate({ online: true, visibilityState: 'hidden' })).toBe(false)
  })

  test('rechecks a postponed update every fifteen minutes', () => {
    expect(PWA_UPDATE_CHECK_INTERVAL_MS).toBe(15 * 60 * 1000)
  })

  test('blocks a reload until an unfinished blood-pressure input is saved', () => {
    expect(canApplyPwaUpdate(true)).toBe(false)
    expect(canApplyPwaUpdate(false)).toBe(true)
  })

  test('keeps the update blocked while any mounted form is unfinished', () => {
    expect(hasAnyUnsavedInput({})).toBe(false)
    expect(hasAnyUnsavedInput({ 'blood-pressure': false, 'body-temperature': true })).toBe(true)
    expect(hasAnyUnsavedInput({ 'blood-pressure': false, 'body-temperature': false })).toBe(false)
  })
})

function worker(state: ServiceWorkerState) {
  return Object.assign(new EventTarget(), { state, postMessage: () => {} }) as unknown as ServiceWorker
}

describe('PWA update handover', () => {
  test('distinguishes a waiting update, a switched controller, and a stale prompt', () => {
    const original = worker('activated')
    const next = worker('installed')
    expect(hasPendingPwaUpdate({ waiting: next }, original, original)).toBe(true)
    expect(hasPendingPwaUpdate({ waiting: null }, next, original)).toBe(true)
    expect(hasPendingPwaUpdate({ waiting: null }, original, original)).toBe(false)
    expect(hasPendingPwaUpdate({ waiting: null }, next, null)).toBe(false)
  })

  test('waits for the waiting worker to activate and control before completing', async () => {
    const original = worker('activated')
    const next = worker('installed')
    const container = Object.assign(new EventTarget(), { controller: original })
    let message: unknown
    next.postMessage = value => { message = value }
    let completed = false
    const pending = activateWaitingPwaUpdate({ waiting: next }, container).then(() => { completed = true })
    expect(message).toEqual({ type: 'SKIP_WAITING' })
    container.controller = next
    container.dispatchEvent(new Event('controllerchange'))
    await Promise.resolve()
    expect(completed).toBe(false)
    Object.assign(next, { state: 'activated' })
    next.dispatchEvent(new Event('statechange'))
    await pending
    expect(completed).toBe(true)
  })

  test('recovers when another tab already activated the update', async () => {
    const controller = worker('activated')
    await activateWaitingPwaUpdate({ waiting: null }, Object.assign(new EventTarget(), { controller }))
  })

  test('a failed handover times out and allows a retry', async () => {
    const next = worker('installed')
    const container = Object.assign(new EventTarget(), { controller: worker('activated') })
    await expect(activateWaitingPwaUpdate({ waiting: next }, container, 1)).rejects.toThrow('PWA update activation timed out')
    next.postMessage = () => {
      Object.assign(next, { state: 'activated' })
      container.controller = next
      container.dispatchEvent(new Event('controllerchange'))
    }
    await activateWaitingPwaUpdate({ waiting: next }, container)
  })
})
