/*
檔案用途：抽出本機偏好設定共用的 localStorage 讀寫 boilerplate（try/catch、單一鍵值與 patientId/moduleId 分區鍵值兩種形狀）。
所在層：src/lib/preferences；純 I/O 層，不含任何業務規則——各檔案的預設值、驗證與資料轉換仍留在各自檔案。
主要關聯：medicationDisplayPreference、caregiverDensityPreference、dailyCareSectionPreference、trendPreference、dailyCarePreferences、storageJson。
*/
import { isJsonRecord, parseStorageJson, safeRemoveStorageKey } from '../storageJson'
import { readMigratedStorageValue, removeMigratedStorageKey, writeMigratedStorageValue } from '../storageKeyMigration'

export function readLocalValue<T>(key: string, parse: (raw: string) => T | undefined, fallback: T, legacyKey?: string): T {
  try {
    const raw = legacyKey
      ? readMigratedStorageValue(globalThis.localStorage, key, legacyKey)
      : globalThis.localStorage.getItem(key)
    if (raw === null) return fallback
    const parsed = parse(raw)
    return parsed === undefined ? fallback : parsed
  } catch {
    // 無痕模式或儲存被封鎖時回到呼叫端指定的預設值；儲存失敗不能中斷照護流程。
    return fallback
  }
}

export function writeLocalValue(key: string, raw: string, legacyKey?: string): void {
  try {
    if (legacyKey) {
      writeMigratedStorageValue(globalThis.localStorage, key, legacyKey, raw)
    } else {
      globalThis.localStorage.setItem(key, raw)
    }
  } catch {
    // 只影響下次開啟時的顯示狀態；儲存失敗不能中斷當下的照護操作。
  }
}

/**
 * 讀取分區鍵值設定中的單一項目，並由呼叫端提供執行期驗證函式把 unknown 轉為合法型別。
 * 為什麼驗證整桶根結構：若舊資料被截斷或變成非物件（如 null／陣列），直接清掉該 key 並回傳 undefined，
 * 避免原型鏈查鍵（如 toString）或錯誤型別值靜默流進照護介面。
 */
export function readLocalKeyedEntry<T>(
  key: string,
  entryKey: string,
  parseEntry: (value: unknown) => T | undefined,
  legacyKey?: string,
): T | undefined {
  try {
    const raw = legacyKey
      ? readMigratedStorageValue(globalThis.localStorage, key, legacyKey)
      : globalThis.localStorage.getItem(key)
    if (!raw) return undefined
    const parsed = parseStorageJson(raw)
    if (!parsed.ok || !isJsonRecord(parsed.value)) {
      if (legacyKey) {
        removeMigratedStorageKey(globalThis.localStorage, key, legacyKey)
      } else {
        safeRemoveStorageKey(globalThis.localStorage, key)
      }
      return undefined
    }
    if (!Object.prototype.hasOwnProperty.call(parsed.value, entryKey)) return undefined
    return parseEntry(parsed.value[entryKey])
  } catch {
    return undefined
  }
}

export function writeLocalKeyedEntry<T>(key: string, entryKey: string, value: T, legacyKey?: string): void {
  try {
    const raw = legacyKey
      ? readMigratedStorageValue(globalThis.localStorage, key, legacyKey)
      : globalThis.localStorage.getItem(key)
    // 既有內容若已損毀或不是純物件（例如舊版壞資料或陣列），退回空物件重新寫入，
    // 避免一筆壞 JSON 讓之後所有正常儲存操作永久卡在 JSON.parse 例外。
    const parsed = raw ? parseStorageJson(raw) : null
    const stored = parsed?.ok && isJsonRecord(parsed.value) ? parsed.value : {}
    const serialized = JSON.stringify({ ...stored, [entryKey]: value })
    if (legacyKey) {
      writeMigratedStorageValue(globalThis.localStorage, key, legacyKey, serialized)
    } else {
      globalThis.localStorage.setItem(key, serialized)
    }
  } catch {
    // 同上：分區偏好寫入失敗只會回到預設值，不影響任何照護資料。
  }
}
