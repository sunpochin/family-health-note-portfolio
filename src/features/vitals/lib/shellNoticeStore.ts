/*
檔案用途：殼層提示的逐鍵本機儲存；讀取失敗與確定沒有資料分開表示，避免誤清照護提醒。
所在層：src/features/vitals/lib；純儲存模組，不包含離線佇列的補送或授權判定。
主要關聯：usePerKeyStoreState、bloodPressureShellNoticeStores、useBloodPressureQueueCoordinator。
*/
import { safeRemoveStorageKey } from '../../../lib/storageJson'

export interface PerKeyStore<T> {
  readAll: () => T[] | null
  /** undefined 是讀取失敗，null 才是確定沒有有效資料。 */
  read: (key: string) => T | null | undefined
  write: (key: string, value: T) => boolean
  remove: (key: string) => void
  clearAll: () => void
  isKey: (storageKey: string | null) => boolean
  keyOf: (storageKey: string) => string
  valueKey: (value: T) => string
  compare?: (left: T, right: T) => number
}

export function createPerKeyStore<T>({ namespace, legacyNamespace, owner, keyType, parse, serialize, valueKey, compare, valueFromKey }: {
  namespace: string
  /** 舊版 namespace；讀取或列舉時自動相容並在寫入新鍵成功後清除舊鍵，避免遺失既有點名提醒。 */
  legacyNamespace?: string
  owner: string
  keyType: string
  parse: (raw: string, key: string) => T | null
  serialize: (value: T) => string
  valueKey: (value: T) => string
  compare?: (left: T, right: T) => number
  /** 點名舊格式只以 key 表示存在；列舉時不額外讀值，以保留受限 WebView 的降級行為。 */
  valueFromKey?: (key: string) => T
}): PerKeyStore<T> {
  const prefix = `${namespace}-${owner}-${keyType}-`
  const legacyPrefix = legacyNamespace ? `${legacyNamespace}-${owner}-${keyType}-` : null
  const storageKey = (key: string) => `${prefix}${key}`
  const legacyStorageKey = (key: string) => (legacyPrefix ? `${legacyPrefix}${key}` : null)
  const isKey = (key: string | null) => key !== null && (key.startsWith(prefix) || (legacyPrefix !== null && key.startsWith(legacyPrefix)))
  const keyOf = (key: string) => (legacyPrefix && key.startsWith(legacyPrefix) ? key.slice(legacyPrefix.length) : key.slice(prefix.length))

  const tryMigrate = (key: string, item: T) => {
    const oldKey = legacyStorageKey(key)
    if (!oldKey) return
    try {
      localStorage.setItem(storageKey(key), serialize(item))
      safeRemoveStorageKey(localStorage, oldKey)
    } catch {
      // 寫入配額滿或唯讀環境時保留舊鍵，不遺失提醒。
    }
  }

  const read = (key: string): T | null | undefined => {
    try {
      const raw = localStorage.getItem(storageKey(key))
      if (raw !== null) return parse(raw, key)
      const oldKey = legacyStorageKey(key)
      if (!oldKey) return null
      const oldRaw = localStorage.getItem(oldKey)
      if (oldRaw === null) return null
      const parsed = parse(oldRaw, key)
      if (parsed !== null) tryMigrate(key, parsed)
      return parsed
    } catch (error) {
      console.warn('[shell notice read error]', error)
      return undefined
    }
  }
  const readAll = (): T[] | null => {
    try {
      const keySet = new Set<string>()
      const legacyOnlyIds = new Set<string>()
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index)
        if (key === null || !isKey(key)) continue
        const id = keyOf(key)
        if (valueFromKey && id.length === 0) continue
        if (key.startsWith(prefix)) {
          keySet.add(id)
          legacyOnlyIds.delete(id)
        } else if (!keySet.has(id)) {
          keySet.add(id)
          legacyOnlyIds.add(id)
        }
      }
      const items: T[] = []
      for (const id of keySet) {
        const item = valueFromKey ? valueFromKey(id) : read(id)
        if (item !== null && item !== undefined) {
          if (valueFromKey && legacyOnlyIds.has(id)) tryMigrate(id, item)
          items.push(item)
        }
      }
      if (compare) items.sort(compare)
      return items
    } catch (error) {
      console.warn('[shell notice read error]', error)
      return null
    }
  }
  return {
    readAll, read, isKey, keyOf, valueKey, compare,
    write: (key, value) => {
      try {
        localStorage.setItem(storageKey(key), serialize(value))
        const oldKey = legacyStorageKey(key)
        if (oldKey) safeRemoveStorageKey(localStorage, oldKey)
        return true
      } catch (error) {
        console.warn('[shell notice write error]', error)
        return false
      }
    },
    remove: key => {
      try {
        localStorage.removeItem(storageKey(key))
        const oldKey = legacyStorageKey(key)
        if (oldKey) safeRemoveStorageKey(localStorage, oldKey)
      } catch (error) {
        console.warn('[shell notice write error]', error)
      }
    },
    clearAll: () => {
      try {
        // 先列完再刪：邊走 localStorage 的索引邊刪會跳過下一把 key，且不得清到其他帳號或佇列。
        for (const value of readAll() ?? []) {
          const id = valueKey(value)
          localStorage.removeItem(storageKey(id))
          const oldKey = legacyStorageKey(id)
          if (oldKey) safeRemoveStorageKey(localStorage, oldKey)
        }
      } catch (error) {
        console.warn('[shell notice write error]', error)
      }
    },
  }
}
