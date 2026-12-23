/*
檔案用途：與 Service Worker 通訊及註冊 PWA 自動更新策略之輔助函式。
所在層：src/lib；為 PWA 核心控制模組。
主要關聯：由 PwaUpdatePrompt 與 pwaUpdateGuard 呼叫。
*/
export const PWA_UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000

interface PwaUpdateCheckState {
  online: boolean
  visibilityState: DocumentVisibilityState
}

export function canCheckForPwaUpdate({ online, visibilityState }: PwaUpdateCheckState) {
  // 離線或背景狀態不反覆喚醒網路；回到前景與恢復連線時會另外立即檢查。
  return online && visibilityState === 'visible'
}

export function canApplyPwaUpdate(hasUnsavedInput: boolean) {
  // 使用者已量好但尚未送出的數字只存在記憶體；重載前必須先阻擋，不能只靠提示文字。
  return !hasUnsavedInput
}

export function hasPendingPwaUpdate(
  registration: Pick<ServiceWorkerRegistration, 'waiting'>,
  controller: ServiceWorker | null,
  initialController: ServiceWorker | null,
) {
  // 另一分頁可能已啟用新版，舊頁面仍需經使用者同意重開；首次安裝則不算更新。
  return Boolean(registration.waiting || (initialController && controller && controller !== initialController))
}

export function activateWaitingPwaUpdate(
  registration: Pick<ServiceWorkerRegistration, 'waiting'>,
  container: Pick<ServiceWorkerContainer, 'controller' | 'addEventListener' | 'removeEventListener'>,
  timeoutMs = 15_000,
): Promise<void> {
  const waiting = registration.waiting
  if (!waiting) return Promise.resolve()

  // 傳送 SKIP_WAITING 並不等於接管完成；先監聽，再傳送，避免快速啟用時漏掉事件。
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timeout)
      container.removeEventListener('controllerchange', check)
      waiting.removeEventListener('statechange', check)
      if (error) reject(error)
      else resolve()
    }
    const check = () => {
      if (waiting.state === 'redundant') finish(new Error('PWA update was replaced'))
      else if (container.controller === waiting && waiting.state === 'activated') finish()
    }
    // 逾時只解除遮罩並交回操作權，不能盲目 reload 而讓舊頁面再提示同一個更新。
    const timeout = setTimeout(() => finish(new Error('PWA update activation timed out')), timeoutMs)
    container.addEventListener('controllerchange', check)
    waiting.addEventListener('statechange', check)
    try {
      waiting.postMessage({ type: 'SKIP_WAITING' })
      check()
    } catch (error) {
      finish(error instanceof Error ? error : new Error('PWA update activation failed'))
    }
  })
}
