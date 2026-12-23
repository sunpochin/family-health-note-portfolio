/*
檔案用途：提供瀏覽器本機儲存（localStorage／sessionStorage）反序列化共用的輕量執行期檢查工具，
  將 JSON.parse 結果固定收斂為 unknown，再以純函式型別守衛驗證，避免未檢查的 as 強轉與壞資料外洩。
所在層：src/lib 共用核心層；純函式工具，不引入外部依賴，維持 PWA bundle 輕巧。
主要關聯：localCache、preferences/localPreferenceStorage、preferences/appLockPreference、
  bloodPressureMeasurementSession、onboardingWizard、demoHandoff、demoStorage/store、
  medication/medicationSequencePending。
*/

export type StorageJsonParseResult =
  | { ok: true; value: unknown }
  | { ok: false }

/**
 * 判斷反序列化結果是否為純鍵值物件（排除 null 與陣列）。
 * 為什麼排除陣列：JavaScript 中 typeof [] === 'object'，若壞資料存成 [] 卻當成 Record 展開或查鍵，
 * 會把陣列索引寫回物件或回傳 Array 原型屬性，造成隱性狀態錯亂。
 */
export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 將本機儲存的原始字串安全解析為 unknown。
 * 為什麼不印出 raw 內容：本機快取可能含照護紀錄或病人識別碼，解析失敗時不得將原始內容寫入 console 或 telemetry。
 */
export function parseStorageJson(raw: string): StorageJsonParseResult {
  try {
    const value: unknown = JSON.parse(raw)
    return { ok: true, value }
  } catch {
    return { ok: false }
  }
}

/**
 * 單筆壞資料清除輔助：只清掉出問題的那一個 key，不影響其他人的快取；
 * 在無痕模式、儲存封鎖或精簡測試 stub 未提供 removeItem 時亦不拋例外，
 * 並回傳是否真正呼叫了 removeItem 成功，避免「讀取/刪除皆拋例外卻誤判已清除」的假成功（#1530）。
 */
export function safeRemoveStorageKey(
  storage: Partial<Pick<Storage, 'removeItem'>> | null | undefined,
  key: string,
): boolean {
  if (typeof storage?.removeItem !== 'function') return false
  try {
    storage.removeItem(key)
    return true
  } catch {
    // 清除失敗只代表下次載入會再觸發一次降級，不應中斷當下照護操作；回傳 false 讓需要回報失敗的呼叫端看得到。
    return false
  }
}
