/*
檔案用途：集中清理登出與刪帳時留存在瀏覽器 localStorage／sessionStorage 的所有健康資料（PHI）、
  離線寫入佇列、通知提示與進行中血壓量測倒數暫存，同時通知常駐協調器與資料 hook 立即中止進行中請求。
所在層：src/lib 共用安全層；不依賴 React、Supabase 或偏好模組，避免循環相依。
主要關聯：src/lib/auth.ts（signOut）、src/components/modals/DeleteAccountModal.tsx、
  src/hooks/useBpRecords.ts、src/features/vitals/hooks/useBloodPressureQueueCoordinator.ts。
*/
import { safeRemoveStorageKey } from './storageJson'

// 新舊前綴必須成對列出（#1554 已遷移至 family-health-note.*，但舊版手機仍可能殘留 jia-jian*／jia-jian-log* 鍵）。
// 刻意採用白名單前綴而非清空整個 storage：共用裝置的裝置級設定（如 app-lock、語系、閱讀字級）
// 以及登入接續用的邀請 token（pending-caregiver-invitation／pending-patient-invitation）必須保留。
export const SESSION_PHI_LOCAL_PREFIXES = [
  'family-health-note.bp-records-',
  'bp-records-',
  'family-health-note.pending-blood-pressure.v1-',
  'jia-jian.pending-blood-pressure.v1-',
  'family-health-note.pending-medication-dose.v1-',
  'jia-jian.pending-medication-dose.v1-',
  'family-health-note.sequence-pending.v1:',
  'jia-jian-log.sequence-pending.v1:',
  'family-health-note.pending-blood-pressure.rejected-saves.v1-',
  'jia-jian.pending-blood-pressure.rejected-saves.v1-',
  'family-health-note.pending-blood-pressure.notify-problems.v2-',
  'jia-jian.pending-blood-pressure.notify-problems.v2-',
  'family-health-note.medication-queue-signal.v1:',
] as const

export const SESSION_PHI_SESSION_KEYS = [
  'family-health-note.blood-pressure-measurement-session',
  'jia-jian-log-blood-pressure-measurement-session',
] as const

type TeardownListener = () => void

let teardownGeneration = 0
const teardownListeners = new Set<TeardownListener>()

/**
 * 回傳目前的 session teardown 世代號。
 * 為什麼需要獨立世代號：signOut() 呼叫 supabase.auth.signOut() 後，SIGNED_OUT 事件與元件卸載
 * 可能是非同步的；進行中的補送或查詢必須在 await 返回後立刻察覺「已經登出」，不得把舊資料寫回 storage。
 */
export function getSessionTeardownGeneration(): number {
  return teardownGeneration
}

/** 訂閱登出／刪帳清理事件，讓協調器與資料 hook 能同步中止進行中的請求並清空記憶體狀態。 */
export function subscribeSessionTeardown(listener: TeardownListener): () => void {
  teardownListeners.add(listener)
  return () => {
    teardownListeners.delete(listener)
  }
}

function readStorage(getter: () => Storage | undefined): Storage | undefined {
  try {
    return getter()
  } catch {
    // 某些受限瀏覽器在讀取 window.localStorage／sessionStorage getter 本身就會丟 SecurityError。
    return undefined
  }
}

function isSessionPhiLocalKey(key: string): boolean {
  return SESSION_PHI_LOCAL_PREFIXES.some(prefix => key.startsWith(prefix))
}

function clearLocalPhiKeys(storage: Storage | undefined): void {
  if (!storage || typeof storage.length !== 'number' || typeof storage.key !== 'function') return
  const keysToRemove: string[] = []
  try {
    // 必須先完整收集鍵名再刪除：邊迭代 storage.key(i) 邊 removeItem 會讓索引位移而漏刪下一筆。
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (key !== null && isSessionPhiLocalKey(key)) keysToRemove.push(key)
    }
  } catch {
    // 列舉失敗仍保留後續清理與記憶體中止，不讓登出流程中斷。
  }
  for (const key of keysToRemove) {
    safeRemoveStorageKey(storage, key)
  }
}

function clearSessionPhiKeys(storage: Storage | undefined): void {
  if (!storage) return
  for (const key of SESSION_PHI_SESSION_KEYS) {
    safeRemoveStorageKey(storage, key)
  }
}

/**
 * 登出或刪除帳號成功時呼叫：
 * 1. 先遞增 teardown 世代號（擋下所有等待中的 async callback 再寫回本機）；
 * 2. 清除 localStorage／sessionStorage 中的新舊 PHI、佇列、通知與量測倒數；
 * 3. 通知訂閱者同步 abort 進行中請求並清空記憶體狀態。
 * 可重複呼叫且不會拋例外，避免無痕模式或儲存被停用時卡住登出流程。
 */
export function clearSessionPhiStorage(options?: {
  localStorage?: Storage
  sessionStorage?: Storage
}): void {
  teardownGeneration += 1
  const local = options?.localStorage ?? readStorage(() => globalThis.localStorage)
  const session = options?.sessionStorage ?? readStorage(() => globalThis.sessionStorage)
  clearLocalPhiKeys(local)
  clearSessionPhiKeys(session)
  for (const listener of [...teardownListeners]) {
    try {
      listener()
    } catch {
      // 單一訂閱者失敗不得阻擋其他協調器中止請求或影響登出完成。
    }
  }
}
