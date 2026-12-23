/*
檔案用途：提供瀏覽器本機儲存（localStorage／sessionStorage）鍵名由舊名 jia-jian*／jiajianlog*
  安全單次遷移至 family-health-note.* 的共用輔助函式，確保線上使用者不遺失偏好與待同步紀錄。
所在層：src/lib 共用核心層；純儲存轉接輔助，不含業務邏輯或網路請求。
主要關聯：storageJson、preferences/localPreferenceStorage、pendingWriteQueue、
  shellNoticeStore、readingScale、onboardingWizard、pwaInstall、analytics、demoHandoff、
  demoStorage/store、bloodPressureMeasurementSession、caregiverInvitations、nativeAppLinks。
*/
import { safeRemoveStorageKey } from './storageJson'

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/**
 * 讀取已遷移的儲存值；若新鍵尚未寫入則從舊鍵讀取，並做最佳努力單次搬遷。
 * 為什麼必須「新鍵寫入成功後才刪除舊鍵」：無痕模式或 storage 配額滿時 setItem 可能拋出例外，
 * 若未確認寫入成功就先刪舊鍵，會讓使用者的設定或暫存狀態靜默遺失。
 * 新鍵已有值時直接優先回傳，避免殘留舊鍵覆蓋較新的狀態。
 */
export function readMigratedStorageValue(
  storage: Partial<StorageLike> | null | undefined,
  newKey: string,
  legacyKey: string,
): string | null {
  if (typeof storage?.getItem !== 'function') return null
  const current = storage.getItem(newKey)
  if (current !== null) return current
  const legacy = storage.getItem(legacyKey)
  if (legacy === null) return null
  if (typeof storage.setItem === 'function') {
    try {
      storage.setItem(newKey, legacy)
      safeRemoveStorageKey(storage, legacyKey)
    } catch {
      // 寫入配額滿或唯讀環境時保留舊鍵不刪，仍回傳舊值讓本次操作繼續。
    }
  }
  return legacy
}

/**
 * 寫入新鍵並順手清理同語意的舊鍵，避免雙邊留存陳舊副本。
 */
export function writeMigratedStorageValue(
  storage: Partial<StorageLike> | null | undefined,
  newKey: string,
  legacyKey: string,
  value: string,
): void {
  if (typeof storage?.setItem !== 'function') return
  storage.setItem(newKey, value)
  safeRemoveStorageKey(storage, legacyKey)
}

/**
 * 同時清除新鍵與舊鍵（用於使用者明確清除或壞資料重置）。
 */
export function removeMigratedStorageKey(
  storage: Partial<StorageLike> | null | undefined,
  newKey: string,
  legacyKey: string,
): boolean {
  const newRemoved = safeRemoveStorageKey(storage, newKey)
  const legacyRemoved = safeRemoveStorageKey(storage, legacyKey)
  return newRemoved || legacyRemoved
}
