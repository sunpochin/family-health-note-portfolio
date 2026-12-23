/*
檔案用途：定義零執行期成本的 PatientId、UserId 與 HouseholdId Branded Type 與驗證建構函式，
  在編譯期落實 AGENTS.md § 3.5「生理數值對象綁定不變量」與家庭邊界隔離，防止將登入者的 user_id、
  家庭 household_id 或未經解析的裸字串誤傳入需要明確授權識別碼的健康資料／快取／佇列／管理邊界（issue #1458 延伸）。
所在層：src/types 核心型別層；純 TypeScript 型別與極輕量非空字串守門，零外部依賴。
主要關聯：lib/auth（PatientIdentity 與 care_access 解析出口）、hooks/useAuth、lib/tenant、
  lib/adminHouseholds、lib/caregiverInvitations、lib/localCache、lib/pendingWriteQueue、
  lib/bloodPressurePendingQueue、lib/bloodPressureRecords。
*/

declare const PATIENT_ID_BRAND: unique symbol
declare const USER_ID_BRAND: unique symbol
declare const HOUSEHOLD_ID_BRAND: unique symbol

/**
 * 已解析且歸屬於特定被照護對象的 patient_id。
 * 執行期仍是普通字串（零執行期成本），但編譯期與 UserId、HouseholdId、裸 string 互不相容。
 */
export type PatientId = string & { readonly [PATIENT_ID_BRAND]: 'PatientId' }

/**
 * 登入操作者的 auth user_id（只代表「誰操作」，絕不可當成健康數值歸屬的 PatientId）。
 */
export type UserId = string & { readonly [USER_ID_BRAND]: 'UserId' }

/**
 * 家庭空間的 household_id（管理成員、訂閱權益與照護對象上限的邊界，絕不可與 PatientId 或 UserId 混用）。
 * 執行期仍是普通字串（零執行期成本）。
 */
export type HouseholdId = string & { readonly [HOUSEHOLD_ID_BRAND]: 'HouseholdId' }

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

/**
 * 執行期守門：僅於已驗證授權或反序列化邊界將未知值解析為 PatientId。
 * 為什麼不在此硬性限制 UUID 正則：單元測試與合成情境會使用如 'patient-a' 的合法合成識別碼，
 * 真正的 UUID 格式與存取授權仍由資料庫型別與 Supabase RLS（care_access.patient_id）強制把關。
 */
export function parsePatientId(raw: unknown): PatientId | null {
  return isNonEmptyTrimmedString(raw) ? (raw as PatientId) : null
}

/**
 * 明確的 PatientId 建構入口；空字串或帶首尾空白會立即拋錯。
 * 僅限已授權解析出口（如 lib/auth 的 profiles／care_access、展示常數或測試 fixture）呼叫，
 * 嚴禁在下游隨意包裝 user.id 或未驗證字串而失去 Branded Type 防護意義。
 */
export function asPatientId(raw: string): PatientId {
  const parsed = parsePatientId(raw)
  if (!parsed) throw new Error('Invalid PatientId: expected non-empty trimmed string')
  return parsed
}

/**
 * 執行期守門：將未知值解析為登入者 UserId。
 */
export function parseUserId(raw: unknown): UserId | null {
  return isNonEmptyTrimmedString(raw) ? (raw as UserId) : null
}

/**
 * 明確的 UserId 建構入口；僅限驗證層（如 Supabase Auth session.user.id）或測試 fixture 使用。
 */
export function asUserId(raw: string): UserId {
  const parsed = parseUserId(raw)
  if (!parsed) throw new Error('Invalid UserId: expected non-empty trimmed string')
  return parsed
}

/**
 * 執行期守門：僅於已驗證家庭查詢、RPC 或 Edge Function 回應邊界將未知值解析為 HouseholdId。
 * 為什麼不在此硬性限制 UUID 正則：單元測試與合成情境會使用如 'hh-1' 的合成識別碼，
 * 真正的 UUID 格式與存取授權仍由資料庫型別與 Supabase RLS／Edge Function 強制把關。
 */
export function parseHouseholdId(raw: unknown): HouseholdId | null {
  return isNonEmptyTrimmedString(raw) ? (raw as HouseholdId) : null
}

/**
 * 明確的 HouseholdId 建構入口；空字串或帶首尾空白會立即拋錯。
 * 僅限已驗證家庭邊界或測試 fixture 呼叫，嚴禁把 PatientId、UserId 或未驗證字串強轉進來。
 */
export function asHouseholdId(raw: string): HouseholdId {
  const parsed = parseHouseholdId(raw)
  if (!parsed) throw new Error('Invalid HouseholdId: expected non-empty trimmed string')
  return parsed
}
