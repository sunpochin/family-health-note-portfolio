/*
檔案用途：讓 /demo 試用時勾選的每日照護模組組合，能在使用者登入正式帳號後自動帶入初始設定。
所在層：src/lib 共用規則層；只搬「模組開關偏好」這種帳號層設定，不觸碰、不讀取任何 demo 健康數值。
主要關聯：App.tsx（試用導覽 CTA 寫入、首次登入讀取套用）、dailyCarePreferences（實際存檔）、
         onboardingWizard 的 buildOnboardingDailyCarePreference（把模組清單換算成完整開關物件）。
*/
import { isDailyCareModuleId, type DailyCareModuleId } from './dailyCareModules'
import { isJsonRecord, parseStorageJson } from './storageJson'
import { readMigratedStorageValue, removeMigratedStorageKey, writeMigratedStorageValue } from './storageKeyMigration'

const HANDOFF_STORAGE_KEY = 'family-health-note.demo-handoff.v1'
const LEGACY_HANDOFF_STORAGE_KEY = 'jiajianlog.demo-handoff.v1'

export interface DemoHandoffPayload {
  moduleIds: DailyCareModuleId[]
  useCustomTemplate: boolean
  capturedAt: string
}

// 導覽最後一步的 CTA 呼叫這個函式，把「試用時開了哪些模組」寫進一個與病人／帳號無關的中繼 key；
// 離開 /demo 導向登入頁後，首次登入的正式帳號才讀得到，讀完即清除，不留下可回溯的試用足跡。
export function writeDemoModuleHandoff(payload: Omit<DemoHandoffPayload, 'capturedAt'>): void {
  try {
    writeMigratedStorageValue(
      globalThis.localStorage,
      HANDOFF_STORAGE_KEY,
      LEGACY_HANDOFF_STORAGE_KEY,
      JSON.stringify({ ...payload, capturedAt: new Date().toISOString() }),
    )
  } catch {
    // 寫入失敗時最多是登入後看不到「沿用剛剛選的模組」，不影響試用與登入本身能不能完成。
  }
}

export function readDemoModuleHandoff(): DemoHandoffPayload | null {
  try {
    const raw = readMigratedStorageValue(globalThis.localStorage, HANDOFF_STORAGE_KEY, LEGACY_HANDOFF_STORAGE_KEY)
    if (!raw) return null
    const parsed = parseStorageJson(raw)
    if (!parsed.ok || !isJsonRecord(parsed.value)) {
      removeMigratedStorageKey(globalThis.localStorage, HANDOFF_STORAGE_KEY, LEGACY_HANDOFF_STORAGE_KEY)
      return null
    }
    if (!Array.isArray(parsed.value.moduleIds)) {
      removeMigratedStorageKey(globalThis.localStorage, HANDOFF_STORAGE_KEY, LEGACY_HANDOFF_STORAGE_KEY)
      return null
    }
    const moduleIds = parsed.value.moduleIds.filter(isDailyCareModuleId)
    if (moduleIds.length === 0) {
      removeMigratedStorageKey(globalThis.localStorage, HANDOFF_STORAGE_KEY, LEGACY_HANDOFF_STORAGE_KEY)
      return null
    }
    return {
      moduleIds,
      useCustomTemplate: parsed.value.useCustomTemplate === true,
      capturedAt: typeof parsed.value.capturedAt === 'string' ? parsed.value.capturedAt : new Date().toISOString(),
    }
  } catch {
    return null
  }
}

export function clearDemoModuleHandoff(): void {
  try {
    removeMigratedStorageKey(globalThis.localStorage, HANDOFF_STORAGE_KEY, LEGACY_HANDOFF_STORAGE_KEY)
  } catch {
    // 清除失敗頂多讓下次登入重複套用同一組模組偏好，不會外洩或覆蓋任何健康資料。
  }
}
