/*
檔案用途：解析多租戶 Domain、子網域與特定家庭情境設定。
所在層：src/lib；為多租戶判斷輔助層。
主要關聯：由 features/care-family 的家庭／病人管理元件與邀請 hooks 使用。TenantApp 已隨 #1169 移除，
fetchTenantContext、beginHouseholdOnboarding、saveTenantBpRecord 目前沒有 production 呼叫端，僅剩單元測試；
刻意先留著，因為它們背後是資料庫 RPC，是否一併移除需另案評估，不在死碼清理範圍內。
HouseholdMemberManagement 與它專用的五個 helper（成員新增／移除、逐人逐病人授權的讀寫）已隨 #1173 移除：
該畫面自 2026-07-30 起沒有掛載點，家人加入與撤銷走 caregiverInvitations 的邀請流程。
對應的 add／remove_household_member、set／fetch_household_patient_access RPC 仍在資料庫，這裡不動。
*/
import { supabase } from './supabase'
import { parseHouseholdId, parsePatientId, parseUserId, type HouseholdId, type PatientId } from '../types/ids'

export type HouseholdRole = 'owner' | 'caregiver' | 'viewer'
export type CareRecipientType = 'human' | 'dog' | 'cat' | 'bird' | 'rabbit' | 'other'

export interface HouseholdOnboardingInput {
  householdName: string
  patientName: string
  displayName?: string
}

export interface HouseholdOnboardingResult {
  householdId: HouseholdId
  patientId: PatientId
}

export interface TenantPatient {
  id: PatientId
  household_id: HouseholdId
  display_name: string
  care_recipient_type: CareRecipientType
}

export interface TenantContext {
  householdId: HouseholdId
  patients: TenantPatient[]
}

export function validateHouseholdOnboarding(input: HouseholdOnboardingInput): string | null {
  const values = [input.householdName, input.patientName]
  // 名稱限制與資料庫一致，讓使用者在送出前就知道怎麼修正，而不是收到 PostgreSQL 原始錯誤。
  if (values.some(value => value.trim().length < 1 || value.trim().length > 100)) {
    return 'Nama keluarga dan nama pasien harus 1–100 karakter. / 家庭與病人名稱需為 1–100 個字。'
  }
  return null
}

export function isCareRecipientType(value: string): value is CareRecipientType {
  // bird 是獨立物種而非 other，才能讓資料庫、照護模組與選單保留一致的判讀。
  return value === 'human' || value === 'dog' || value === 'cat' || value === 'bird' || value === 'rabbit' || value === 'other'
}

export async function beginHouseholdOnboarding(input: HouseholdOnboardingInput): Promise<HouseholdOnboardingResult> {
  const validationError = validateHouseholdOnboarding(input)
  if (validationError) throw new Error(validationError)

  const { data, error } = await supabase.rpc('begin_household_onboarding_v2', {
    p_payload: { household_name: input.householdName.trim(), patient_name: input.patientName.trim() },
  })
  if (error) throw error

  const result = data
  const householdId = parseHouseholdId(result?.household_id)
  const patientId = parsePatientId(result?.patient_id)
  if (!householdId || !patientId) {
    // RPC 合約異常時仍維持雙語，避免錯誤處理路徑破壞公開介面的語系承諾。
    throw new Error('Ruang keluarga tidak dapat dibuat. / 無法建立家庭空間。')
  }
  return { householdId, patientId }
}

export async function fetchTenantContext(): Promise<TenantContext | null> {
  const { data: memberships, error: membershipError } = await supabase
    .from('household_members')
    .select('household_id')
    .order('created_at')
    .limit(1)
  if (membershipError) throw membershipError
  const householdId = parseHouseholdId(memberships?.[0]?.household_id)
  if (!householdId) return null

  const { data: patients, error: patientError } = await supabase
    .from('patients')
    .select('id, household_id, display_name, care_recipient_type')
    .eq('household_id', householdId)
    .order('created_at')
  if (patientError) throw patientError
  // 逐列驗證病人與家庭識別碼且比對所屬家庭，避免回應形狀異常或跨家庭殘留列混入。
  const validPatients: TenantPatient[] = []
  for (const row of patients ?? []) {
    const id = parsePatientId(row.id)
    const rowHouseholdId = parseHouseholdId(row.household_id)
    if (!id || !rowHouseholdId || rowHouseholdId !== householdId) continue
    if (!isCareRecipientType(row.care_recipient_type)) continue
    validPatients.push({
      id,
      household_id: rowHouseholdId,
      display_name: row.display_name,
      care_recipient_type: row.care_recipient_type,
    })
  }
  return { householdId, patients: validPatients }
}

export async function saveTenantBpRecord(patientId: PatientId, reading: { systolic: number; diastolic: number; pulse: number | null; measuredAt: string }) {
  const { data: authData, error: authError } = await supabase.auth.getUser()
  if (authError) throw authError
  const recordedByUserId = parseUserId(authData.user?.id)
  // session 過期或缺少合法操作者識別碼時要求重新登入，維持雙語契約並避免寫入空 user_id。
  if (!recordedByUserId) throw new Error('Silakan masuk lagi. / 請重新登入。')
  // 公開模式刻意不呼叫 Telegram：在每戶通知設定與 JWT Worker 都完成前，寫入只應影響自己的家庭資料。
  const { error } = await supabase.from('blood_pressure_records').insert({
    systolic: reading.systolic,
    diastolic: reading.diastolic,
    pulse: reading.pulse,
    measured_at: reading.measuredAt,
    source: 'manual_web',
    patient_id: patientId,
    recorded_by_user_id: recordedByUserId,
  })
  if (error) throw error
}

export async function addHouseholdPatient(displayName: string, careRecipientType: CareRecipientType = 'human'): Promise<PatientId> {
  // 前端先用與資料庫相同限制拒絕無效名稱，才不會把技術錯誤帶到公開畫面。
  if (!displayName.trim() || displayName.trim().length > 100) throw new Error('Nama penerima perawatan harus 1–100 karakter. / 照護對象名稱需為 1–100 個字。')
  // 類型也在 client 先白名單驗證，避免 UI 被竄改時把未知類型送到資料庫。
  if (!isCareRecipientType(careRecipientType)) throw new Error('Jenis penerima perawatan tidak valid. / 照護對象類型不正確。')
  const { data, error } = await supabase.rpc('add_household_care_recipient', { p_display_name: displayName.trim(), p_care_recipient_type: careRecipientType })
  if (error) throw error
  const patientId = parsePatientId(data)
  if (!patientId) throw new Error('Penerima perawatan tidak dapat ditambahkan. / 無法新增照護對象。')
  return patientId
}

export interface PatientCareInvitation {
  invitation_id: string
  patient_id: PatientId
  display_name: string
  authorization_basis: string
  inviter_email: string
  inviter_display_name: string | null
  created_at: string
}

export interface CreatedPatientCareInvitation {
  invitationId: string
  patientId: PatientId
  token: string
  expiresAt: string
  invitedEmail?: string
  emailStatus?: 'sent' | 'not_configured' | 'failed'
}

export async function createHouseholdPatientInvitationWithEmail(displayName: string, invitedEmail: string, authorizationBasis: string): Promise<CreatedPatientCareInvitation> {
  if (!displayName.trim() || displayName.trim().length > 100) throw new Error('Nama pasien harus 1–100 karakter. / 被照顧者名稱需為 1–100 個字。')
  if (!invitedEmail.trim() || !invitedEmail.includes('@')) throw new Error('Email Google tidak valid. / Google Email 格式不正確。')
  if (!authorizationBasis.trim() || authorizationBasis.trim().length > 200) throw new Error('Dasar kewenangan harus diisi. / 請填寫授權依據。')
  const { data, error } = await supabase.functions.invoke('send-invitation-email', {
    body: { kind: 'patient', displayName: displayName.trim(), invitedEmail: invitedEmail.trim(), authorizationBasis: authorizationBasis.trim() },
  })
  if (error) {
    // FunctionsHttpError 的 message 只有 HTTP 狀態；只認回應中的固定額滿碼，其他錯誤保留通用提示。
    if (error.context instanceof Response) {
      const body = await error.context.clone().json().catch(() => null)
      if (body?.error === 'household_care_recipient_limit') throw new Error('household_care_recipient_limit')
    }
    throw error
  }
  const row = data as { emailStatus?: CreatedPatientCareInvitation['emailStatus']; invitation?: { invitationId?: string; patientId?: string; token?: string; expiresAt?: string; invitedEmail?: string } } | null
  if (!row) throw new Error('Undangan pasien tidak dapat dibuat. / 無法建立被照顧者邀請。')
  const invitation = row?.invitation
  const patientId = parsePatientId(invitation?.patientId)
  if (!invitation?.invitationId || !patientId || !invitation.token || !invitation.expiresAt || !/^[0-9a-f]{64}$/i.test(invitation.token)) throw new Error('Undangan pasien tidak dapat dibuat. / 無法建立被照顧者邀請。')
  if (row.emailStatus !== 'sent' && row.emailStatus !== 'not_configured' && row.emailStatus !== 'failed') throw new Error('Invitation email status is invalid. / 邀請 email 狀態不正確。')
  return { invitationId: invitation.invitationId, patientId, token: invitation.token, expiresAt: invitation.expiresAt, invitedEmail: invitation.invitedEmail ?? invitedEmail.trim().toLowerCase(), emailStatus: row.emailStatus }
}

export async function createHouseholdPatientInvitationWithShare(displayName: string, invitedEmail: string, authorizationBasis: string): Promise<CreatedPatientCareInvitation> {
  if (!displayName.trim() || displayName.trim().length > 100) throw new Error('Nama pasien harus 1–100 karakter. / 被照顧者名稱需為 1–100 個字。')
  if (!invitedEmail.trim() || !invitedEmail.includes('@')) throw new Error('Email Google tidak valid. / Google Email 格式不正確。')
  if (!authorizationBasis.trim() || authorizationBasis.trim().length > 200) throw new Error('Dasar kewenangan harus diisi. / 請填寫授權依據。')
  const { data, error } = await supabase.rpc('create_household_patient_invitation', {
    p_display_name: displayName.trim(),
    p_invited_email: invitedEmail.trim(),
    p_authorization_basis: authorizationBasis.trim(),
  })
  if (error) throw error
  const row = data as { invitation_id?: string; patient_id?: string; share_token?: string; expires_at?: string } | null
  const patientId = parsePatientId(row?.patient_id)
  if (!row?.invitation_id || !patientId || !row.share_token || !row.expires_at) throw new Error('Undangan pasien tidak dapat dibuat. / 無法建立被照顧者邀請。')
  return { invitationId: row.invitation_id, patientId, token: row.share_token, expiresAt: row.expires_at }
}

export async function createHouseholdPatientInvitation(displayName: string, invitedEmail: string, authorizationBasis: string): Promise<string> {
  if (!displayName.trim() || displayName.trim().length > 100) throw new Error('Nama pasien harus 1–100 karakter. / 被照顧者名稱需為 1–100 個字。')
  if (!invitedEmail.trim() || !invitedEmail.includes('@')) throw new Error('Email Google tidak valid. / Google Email 格式不正確。')
  if (!authorizationBasis.trim() || authorizationBasis.trim().length > 200) throw new Error('Dasar kewenangan harus diisi. / 請填寫授權依據。')
  const { data, error } = await supabase.rpc('create_household_patient_invitation', {
    p_display_name: displayName.trim(),
    p_invited_email: invitedEmail.trim(),
    p_authorization_basis: authorizationBasis.trim(),
  })
  if (error) throw error
  const invitationId = (data as { invitation_id?: string } | null)?.invitation_id
  if (!invitationId) throw new Error('Undangan pasien tidak dapat dibuat. / 無法建立被照顧者邀請。')
  // 舊呼叫端只需要 ID；避免把一次性分享 token 擴散到不需要它的流程。
  return invitationId
}

export interface HouseholdPatientInvitation {
  invitation_id: string
  patient_id: PatientId
  display_name: string
  invited_email: string
  status: 'pending' | 'accepted' | 'declined' | 'revoked'
  created_at: string
  expires_at: string
  revoked_at: string | null
}

export async function fetchHouseholdPatientInvitations(): Promise<HouseholdPatientInvitation[]> {
  const { data, error } = await supabase.rpc('fetch_household_patient_invitations')
  if (error) throw error
  return toManagedPatients<HouseholdPatientInvitation>(data)
}

export async function revokeHouseholdPatientInvitation(invitationId: string): Promise<void> {
  const { error } = await supabase.rpc('revoke_household_patient_invitation', { p_invitation_id: invitationId })
  if (error) throw error
}

export async function fetchPendingPatientCareInvitations(): Promise<PatientCareInvitation[]> {
  const { data, error } = await supabase.rpc('fetch_pending_patient_care_invitations')
  if (error) throw error
  return toManagedPatients<PatientCareInvitation>(data)
}

export async function acceptPatientCareInvitation(invitationId: string): Promise<PatientId> {
  const { data, error } = await supabase.rpc('accept_patient_care_invitation', { p_invitation_id: invitationId })
  if (error) throw error
  const patientId = parsePatientId(data)
  if (!patientId) throw new Error('Undangan pasien tidak dapat diterima. / 無法接受被照顧者邀請。')
  return patientId
}

export async function declinePatientCareInvitation(invitationId: string): Promise<void> {
  const { error } = await supabase.rpc('decline_patient_care_invitation', { p_invitation_id: invitationId })
  if (error) throw error
}

export interface ManagedPatient {
  patient_id: PatientId
  display_name: string
}

export interface ManagedPet extends ManagedPatient {
  care_recipient_type: Exclude<CareRecipientType, 'human'>
}

export async function fetchCurrentHouseholdRole(): Promise<HouseholdRole> {
  const { data, error } = await supabase.rpc('fetch_current_household_role')
  if (error) throw error
  if (data !== 'owner' && data !== 'caregiver' && data !== 'viewer') throw new Error('Peran ruang keluarga tidak valid. / 家庭角色不正確。')
  return data
}

function toManagedPatients<T extends { patient_id: string }>(rows: unknown): Array<Omit<T, 'patient_id'> & { patient_id: PatientId }> {
  if (!Array.isArray(rows)) return []
  const result: Array<Omit<T, 'patient_id'> & { patient_id: PatientId }> = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const candidate = row as T
    const patientId = parsePatientId(candidate.patient_id)
    if (!patientId) continue
    result.push({ ...candidate, patient_id: patientId })
  }
  return result
}

export async function fetchHouseholdManagementPatients(): Promise<ManagedPatient[]> {
  const { data, error } = await supabase.rpc('fetch_household_management_patients')
  if (error) throw error
  return toManagedPatients<ManagedPatient>(data)
}

export async function fetchHouseholdPets(): Promise<ManagedPet[]> {
  const { data, error } = await supabase.rpc('fetch_household_pets')
  if (error) throw error
  return toManagedPatients<ManagedPet>(data)
}

export async function fetchHouseholdArchivedPets(): Promise<ManagedPet[]> {
  const { data, error } = await supabase.rpc('fetch_household_archived_pets')
  if (error) throw error
  return toManagedPatients<ManagedPet>(data)
}

export async function archiveHouseholdPet(patientId: PatientId): Promise<void> {
  const { error } = await supabase.rpc('archive_household_pet', { p_patient_id: patientId })
  if (error) throw error
}
