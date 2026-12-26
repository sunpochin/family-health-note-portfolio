/*
檔案用途：處理藥品外觀照片的瀏覽器壓縮、上傳與簽名網址，取代原本要求手動貼 HTTPS 網址的做法。
所在層：src/lib；作為 MedicationAdminSection 表單與 Supabase Storage 之間的薄轉接層。
主要關聯：MedicationAdminSection、medications.appearance_photo_url 與 private Storage bucket。
*/
import { supabase } from '../supabase'
import { decodeImage, detectWebpEncodeSupport, IMAGE_CONTENT_TYPE_BY_EXTENSION, renderCompressedImage } from '../imageCompression'
import { randomId } from '../randomId'

export const MEDICATION_APPEARANCE_PHOTO_BUCKET = 'medication-appearance-photos'
// bucket 是 private；appearance_photo_url 只存 bucket 內的 bare path，渲染前一律要向 Storage 換一次簽名網址，
// 沿用既有 appearance_photo_url 欄位，只是驗證規則從 https:// 改成這個 path 格式（見對應 migration）。
const MEDICATION_APPEARANCE_PHOTO_MAX_DIMENSION = 1200
const MEDICATION_APPEARANCE_PHOTO_MAX_BYTES = 500 * 1024
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// 與資料庫 CHECK／Storage RLS 逐字對齊：共用目錄嚴格 2 段、病人專屬覆蓋嚴格 3 段，避免巢狀路徑與跳層。
const MEDICATION_APPEARANCE_PHOTO_PATH_PATTERN = /^photos\/[A-Za-z0-9_-]+\.(webp|jpg)$/
const PATIENT_MEDICATION_APPEARANCE_PHOTO_PATH_PATTERN = /^patients\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9_-]+\.(webp|jpg)$/
const MEDICATION_APPEARANCE_PHOTO_PUBLIC_URL_PATTERN = /\/storage\/v1\/object\/public\/medication-appearance-photos\/(.+)$/

/** 判斷欄位值是不是共用藥品目錄上傳產生的 2 段 bucket path；刻意不接受 patients/ 路徑，防止私人照片寫入共用表。 */
export function isMedicationAppearancePhotoPath(value: string): boolean {
  return MEDICATION_APPEARANCE_PHOTO_PATH_PATTERN.test(value) && !value.includes('..') && !value.includes('//')
}

/** 判斷欄位值是不是病人專屬覆蓋照片的 3 段 bucket path；傳入 patientId 時額外鎖定必須屬於該病人。 */
export function isPatientMedicationAppearancePhotoPath(value: string, patientId?: string): boolean {
  if (!PATIENT_MEDICATION_APPEARANCE_PHOTO_PATH_PATTERN.test(value) || value.includes('..') || value.includes('//')) return false
  if (patientId === undefined) return true
  const normalizedPatientId = patientId.trim().toLowerCase()
  return UUID_PATTERN.test(normalizedPatientId) && value.startsWith(`patients/${normalizedPatientId}/`)
}

/**
 * 從 bare path（共用 photos/... 或病人專屬 patients/<patient_id>/...）或 rollout 過渡期間舊版前端寫入的
 * 完整 public URL 找出可簽名的 path。public URL 只相容舊版共用 photos/...，因為病人專屬路徑誕生時
 * bucket 已是 private，不可能存在合法的公開網址。
 */
export function extractMedicationAppearancePhotoStoragePath(value: string): string | null {
  if (isMedicationAppearancePhotoPath(value) || isPatientMedicationAppearancePhotoPath(value)) return value

  const rawPath = value.match(MEDICATION_APPEARANCE_PHOTO_PUBLIC_URL_PATTERN)?.[1]
  if (!rawPath) return null
  try {
    const path = decodeURIComponent(rawPath)
    return isMedicationAppearancePhotoPath(path) ? path : null
  } catch {
    return null
  }
}

/**
 * 上傳藥品外觀照片：未指定 options.patientId 時沿用共用目錄路徑 photos/<random>.(webp|jpg)；
 * 一旦明確傳入 options.patientId（病人專屬覆蓋面板），就強制驗證 UUID 並寫入
 * patients/<patient_id>/<random>.(webp|jpg)，驗證失敗直接 throw，絕不靜默退回共用目錄（fail-closed）。
 */
export async function uploadMedicationAppearancePhoto(file: File, options?: { patientId?: string }): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('photo_type_not_supported')
  let targetPatientId: string | undefined
  if (options?.patientId !== undefined) {
    targetPatientId = options.patientId.trim().toLowerCase()
    if (!UUID_PATTERN.test(targetPatientId)) throw new Error('invalid_patient_id')
  }
  const decoded = await decodeImage(file)
  let blob: Blob
  let extension: 'webp' | 'jpg'
  let contentType: string
  try {
    extension = await detectWebpEncodeSupport() ? 'webp' : 'jpg'
    contentType = IMAGE_CONTENT_TYPE_BY_EXTENSION[extension]
    blob = await renderCompressedImage(decoded.source, decoded.width, decoded.height, MEDICATION_APPEARANCE_PHOTO_MAX_DIMENSION, MEDICATION_APPEARANCE_PHOTO_MAX_BYTES, 0.78, contentType)
  } finally {
    decoded.cleanup()
  }

  const path = targetPatientId
    ? `patients/${targetPatientId}/${randomId()}.${extension}`
    : `photos/${randomId()}.${extension}`
  const { error } = await supabase.storage.from(MEDICATION_APPEARANCE_PHOTO_BUCKET).upload(path, blob, { contentType, cacheControl: '3600', upsert: false })
  if (error) throw error

  return path
}

/**
 * 私有 bucket 沒有公開網址；渲染前才換簽名網址，避免長期有效、任何人都能存取的連結。
 * 也接受 rollout 過渡期間舊前端寫入的完整 public URL（見 extractMedicationAppearancePhotoStoragePath）；
 * 都不是的壞值直接回傳 null，不呼叫 Storage API。
 */
export async function signMedicationAppearancePhotoPath(value: string, expiresInSeconds = 3600): Promise<string | null> {
  const path = extractMedicationAppearancePhotoStoragePath(value)
  if (!path) return null
  const { data, error } = await supabase.storage.from(MEDICATION_APPEARANCE_PHOTO_BUCKET).createSignedUrl(path, expiresInSeconds)
  if (error) throw error
  return data?.signedUrl ?? null
}
