/*
檔案用途：記住每位被照護者在每日照護頁最後選擇的分頁（血壓／服藥…），切換 App 分頁或病人後回來可以停在原本的頁籤。
所在層：src/lib 本機偏好層；只影響單一裝置的 UI 體感，非跨裝置健康資料，因此不進資料庫。
主要關聯：DailyCarePage、dailyCareModules。
*/
import { isDailyCareModuleId, type DailyCareModuleId } from '../dailyCareModules'
import { readLocalKeyedEntry, writeLocalKeyedEntry } from './localPreferenceStorage'

const STORAGE_KEY = 'family-health-note.daily-care-last-section'
const LEGACY_STORAGE_KEY = 'jiajianlog.daily-care-last-section'

export function readLastDailyCareSection(patientId: string): DailyCareModuleId | null {
  // 只接受目前存在的模組 id，避免舊版或壞資料把非字串／過期模組名稱帶回每日照護頁。
  return readLocalKeyedEntry(STORAGE_KEY, patientId, value => (isDailyCareModuleId(value) ? value : undefined), LEGACY_STORAGE_KEY) ?? null
}

export function saveLastDailyCareSection(patientId: string, moduleId: DailyCareModuleId): void {
  // 記憶頁籤只是體感優化，localStorage 被封鎖時不能阻斷每日照護輸入。
  writeLocalKeyedEntry(STORAGE_KEY, patientId, moduleId, LEGACY_STORAGE_KEY)
}
