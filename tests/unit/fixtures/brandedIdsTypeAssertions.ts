/*
檔案用途：提供 TypeScript 編譯期負向型別斷言（@ts-expect-error），驗證將 PatientId、UserId、HouseholdId
  或裸 string 跨邊界混用時必被編譯器攔截（issue #1458 與 HouseholdId 延伸）。
所在層：tests/unit/fixtures；由 tests/unit/brandedIds.test.ts 透過 tsc --noEmit 實際執行檢查，不進正式 bundle。
主要關聯：src/types/ids.ts、src/lib/auth.ts、src/lib/localCache.ts、src/lib/bloodPressurePendingQueue.ts、
  src/lib/bloodPressureRecords.ts、src/lib/tenant.ts、src/lib/adminHouseholds.ts、src/lib/caregiverInvitations.ts。
*/
import type { PatientIdentity } from '../../../src/lib/auth'
import { patientScopedCacheKey } from '../../../src/lib/localCache'
import {
  flushAllPendingBloodPressureRecords,
  flushPendingBloodPressureRecords,
  readPendingBloodPressureRecords,
} from '../../../src/lib/bloodPressurePendingQueue'
import {
  hasOtherBloodPressureRecord,
  insertBloodPressureRecord,
  type BloodPressureInsertPayload,
} from '../../../src/lib/bloodPressureRecords'
import { archiveHouseholdPet, saveTenantBpRecord } from '../../../src/lib/tenant'
import {
  fetchHouseholdEntitlementChanges,
  setHouseholdPremium,
  type SetHouseholdPremiumParams,
} from '../../../src/lib/adminHouseholds'
import {
  createCaregiverInvitationWithEmail,
  revokeCaregiverAccess,
} from '../../../src/lib/caregiverInvitations'
import {
  asHouseholdId,
  asPatientId,
  asUserId,
  type HouseholdId,
  type PatientId,
  type UserId,
} from '../../../src/types/ids'

const validPatientId: PatientId = asPatientId('11111111-1111-4111-8111-111111111111')
const validUserId: UserId = asUserId('22222222-2222-4222-8222-222222222222')
const validHouseholdId: HouseholdId = asHouseholdId('44444444-4444-4444-8444-444444444444')
const rawString = '33333333-3333-4333-8333-333333333333'

// 正向：合法 PatientId／HouseholdId 可順利通過各自核心邊界，且仍相容於一般 string 讀取。
const asPlainString: string = validPatientId
const householdAsPlainString: string = validHouseholdId
void asPlainString
void householdAsPlainString
patientScopedCacheKey('bp-records', validPatientId, 7)
void fetchHouseholdEntitlementChanges(validHouseholdId)
const validPremiumParams: SetHouseholdPremiumParams = {
  householdId: validHouseholdId,
  premiumTier: 'premium',
  reason: 'complimentary',
  trialEndsOn: null,
}
void setHouseholdPremium(validPremiumParams)
void saveTenantBpRecord(validPatientId, { systolic: 120, diastolic: 80, pulse: 70, measuredAt: '2026-08-01T00:00:00.000Z' })
void archiveHouseholdPet(validPatientId)
void createCaregiverInvitationWithEmail(validPatientId, 'caregiver@example.com', true, false)
void revokeCaregiverAccess(validPatientId, 'caregiver@example.com')
readPendingBloodPressureRecords(validPatientId, 'caregiver@example.com')
void flushPendingBloodPressureRecords({
  patientId: validPatientId,
  recordedBy: 'caregiver@example.com',
  save: async () => undefined,
})
void flushAllPendingBloodPressureRecords({
  recordedBy: 'caregiver@example.com',
  firstPatientId: validPatientId,
  save: async () => undefined,
})
const validPayload: BloodPressureInsertPayload = {
  id: 'rec-1',
  systolic: 120,
  diastolic: 80,
  pulse: 70,
  measured_at: '2026-08-01T00:00:00.000Z',
  source: 'manual',
  patient_id: validPatientId,
  recorded_by: 'caregiver@example.com',
}
void insertBloodPressureRecord(validPayload)
void hasOtherBloodPressureRecord(validPatientId, ['rec-1'])

// 負向：UserId 與 PatientId 互不相容（AGENTS.md § 3.5 核心防呆）。
// @ts-expect-error UserId 不得當作 PatientId 傳入病人分區快取鍵
patientScopedCacheKey('bp-records', validUserId, 7)

// @ts-expect-error 裸 string 不得未經解析直接傳入病人分區快取鍵
patientScopedCacheKey('bp-records', rawString, 7)

// @ts-expect-error UserId 不得傳入血壓待寫入佇列讀取邊界
readPendingBloodPressureRecords(validUserId, 'caregiver@example.com')

// @ts-expect-error 裸 string 不得傳入血壓待寫入佇列讀取邊界
readPendingBloodPressureRecords(rawString, 'caregiver@example.com')

// @ts-expect-error UserId 不得傳入血壓寫入查詢邊界
void hasOtherBloodPressureRecord(validUserId, ['rec-1'])

// @ts-expect-error 裸 string 不得傳入血壓寫入查詢邊界
void hasOtherBloodPressureRecord(rawString, ['rec-1'])

const badPayloadWithUserId: BloodPressureInsertPayload = {
  ...validPayload,
  // @ts-expect-error UserId 不得寫入 BloodPressureInsertPayload.patient_id
  patient_id: validUserId,
}
void badPayloadWithUserId

const badIdentityWithUserId: Pick<PatientIdentity, 'patientId'> = {
  // @ts-expect-error UserId 不得指定給 PatientIdentity.patientId
  patientId: validUserId,
}
void badIdentityWithUserId

// @ts-expect-error PatientId 亦不得反向指派給 UserId
const badUserId: UserId = validPatientId
void badUserId

// 負向：HouseholdId 與 PatientId、UserId、裸 string 互不相容。
// @ts-expect-error HouseholdId 不得當作 PatientId 傳入病人分區快取鍵
patientScopedCacheKey('bp-records', validHouseholdId, 7)

// @ts-expect-error PatientId 不得傳入家庭稽核查詢邊界
void fetchHouseholdEntitlementChanges(validPatientId)

// @ts-expect-error UserId 不得傳入家庭稽核查詢邊界
void fetchHouseholdEntitlementChanges(validUserId)

// @ts-expect-error 裸 string 不得未經解析傳入家庭稽核查詢邊界
void fetchHouseholdEntitlementChanges(rawString)

const badPremiumWithPatientId: SetHouseholdPremiumParams = {
  ...validPremiumParams,
  // @ts-expect-error PatientId 不得寫入 SetHouseholdPremiumParams.householdId
  householdId: validPatientId,
}
void badPremiumWithPatientId

const badPremiumWithUserId: SetHouseholdPremiumParams = {
  ...validPremiumParams,
  // @ts-expect-error UserId 不得寫入 SetHouseholdPremiumParams.householdId
  householdId: validUserId,
}
void badPremiumWithUserId

const badPremiumWithRawString: SetHouseholdPremiumParams = {
  ...validPremiumParams,
  // @ts-expect-error 裸 string 不得寫入 SetHouseholdPremiumParams.householdId
  householdId: rawString,
}
void badPremiumWithRawString

// @ts-expect-error HouseholdId 不得傳入租戶血壓寫入邊界
void saveTenantBpRecord(validHouseholdId, { systolic: 120, diastolic: 80, pulse: 70, measuredAt: '2026-08-01T00:00:00.000Z' })

// @ts-expect-error UserId 不得傳入租戶血壓寫入邊界
void saveTenantBpRecord(validUserId, { systolic: 120, diastolic: 80, pulse: 70, measuredAt: '2026-08-01T00:00:00.000Z' })

// @ts-expect-error 裸 string 不得傳入寵物封存邊界
void archiveHouseholdPet(rawString)

// @ts-expect-error HouseholdId 不得傳入照護邀請建立邊界
void createCaregiverInvitationWithEmail(validHouseholdId, 'caregiver@example.com', true, false)

// @ts-expect-error UserId 不得傳入照護授權撤銷邊界
void revokeCaregiverAccess(validUserId, 'caregiver@example.com')

// @ts-expect-error HouseholdId 不得指派給 PatientId
const badPatientFromHousehold: PatientId = validHouseholdId
void badPatientFromHousehold

// @ts-expect-error HouseholdId 不得指派給 UserId
const badUserFromHousehold: UserId = validHouseholdId
void badUserFromHousehold

// @ts-expect-error PatientId 不得指派給 HouseholdId
const badHouseholdFromPatient: HouseholdId = validPatientId
void badHouseholdFromPatient

// @ts-expect-error UserId 不得指派給 HouseholdId
const badHouseholdFromUser: HouseholdId = validUserId
void badHouseholdFromUser
