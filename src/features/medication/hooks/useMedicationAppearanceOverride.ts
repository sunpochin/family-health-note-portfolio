/*
檔案用途：「這顆藥的劑型或顏色登錄錯了嗎？」修正面板的範圍判斷（issue #759，共用藥品目錄單位 D）——
  依規劃文件 §4.4 決定情境 A／B／C，並提供病人層外觀覆蓋的讀取、儲存與還原。
所在層：src/features/medication/hooks；只管這個修正面板自己的狀態，不碰 useMedicationAdminForm
  既有的 dosageForm／appearanceColor 等直接修正欄位（情境 A 仍照舊路徑走 apply_medication_plan_change）。
主要關聯：src/lib/medication/medicationAppearanceOverrides.ts（資料層）、
  src/features/medication/components/MedicationAppearanceOverridePanel.tsx（畫面）。
*/
import { useEffect, useMemo, useState } from 'react'
import type { MedicationOption } from '../../../lib/medication/medicationAdmin'
import {
  clearPatientMedicationAppearanceOverride,
  readMedicationCatalogUsage,
  readPatientMedicationAppearanceOverrides,
  readSharedMedicationAppearance,
  resolveAppearanceCorrectionScenario,
  savePatientMedicationAppearanceOverride,
  type MedicationAppearanceCorrectionScenario,
  type MedicationCatalogUsage,
  type AppearanceFields,
} from '../../../lib/medication/medicationAppearanceOverrides'
import type { PatientMedicationAppearanceOverride } from '../../../types/database'
import type { LocalizedText } from '../../../lib/i18n'
import { isPatientMedicationAppearancePhotoPath } from '../../../lib/medication/medicationAppearancePhotos'

export interface MedicationAppearanceOverridePanelState {
  // 供覆蓋面板上傳照片時綁定 patients/<patient_id>/ 路徑，避免透過既有 props 以外再多開一層傳遞。
  patientId: string
  loading: boolean
  // 查範圍（medication_catalog_usage）或查既有覆蓋列失敗時設定；跟 status（送出結果訊息）分開，
  // 因為讀取失敗時表單只是空白初始值，絕不能讓照護者以為「目前顯示的就是這顆藥現在的樣子」再送出，
  // 那樣會把一筆全空或沿用上一顆藥殘留狀態的覆蓋整組寫進去（code review 抓到的問題）。
  loadError: LocalizedText | null
  // 已經有覆蓋列時，不論目前重新查到的 usage 情境是什麼，一律先顯示覆蓋面板——
  // 覆蓋是這個人真實存在的資料，不能因為其他家庭剛好也不再用這顆藥就讓畫面憑空切回共用面板。
  scenario: 'direct' | MedicationAppearanceCorrectionScenario
  existingOverride: PatientMedicationAppearanceOverride | null
  color: string
  shape: string
  photoUrl: string
  note: string
  setColor: (value: string) => void
  setShape: (value: string) => void
  setPhotoUrl: (value: string) => void
  setNote: (value: string) => void
  saving: boolean
  status: LocalizedText | null
  save: () => Promise<boolean>
  restoreShared: () => Promise<boolean>
}

export function useMedicationAppearanceOverride(
  patientId: string,
  medication: MedicationOption | undefined,
  enabled: boolean,
  // 儲存或還原成功後，父層的藥單清單（useMedicationAdminForm 的 medications／今日藥卡）仍停留在
  // 讀取當下的舊外觀；呼叫端可以傳這個 callback 重抓，讓畫面立刻反映剛存的覆蓋（code review 抓到的問題）。
  onChanged?: () => void | Promise<void>,
): MedicationAppearanceOverridePanelState {
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<LocalizedText | null>(null)
  const [usage, setUsage] = useState<MedicationCatalogUsage | undefined>(undefined)
  const [existingOverride, setExistingOverride] = useState<PatientMedicationAppearanceOverride | null>(null)
  const [usesPatientOverride, setUsesPatientOverride] = useState(false)
  const [color, setColor] = useState('')
  const [shape, setShape] = useState('')
  const [photoUrl, setPhotoUrl] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<LocalizedText | null>(null)
  // 每次開啟／換藥／換人都換一張通行證；舊請求與舊事件回呼不得改寫新對象的表單。
  const medicationId = medication?.id
  const scope = useMemo(() => ({ patientId, medicationId, enabled, active: false, ready: false, busy: false }), [enabled, medicationId, patientId])
  const fillAppearance = (appearance?: AppearanceFields) => {
    setColor(appearance?.appearance_color ?? '')
    setShape(appearance?.appearance_shape ?? '')
    setPhotoUrl(appearance?.appearance_photo_url ?? '')
    setNote(appearance?.appearance_note ?? '')
  }

  useEffect(() => {
    scope.active = true
    scope.ready = false
    scope.busy = false
    setUsage(undefined)
    setExistingOverride(null)
    setUsesPatientOverride(false)
    fillAppearance()
    setSaving(false)
    setLoadError(null)
    setStatus(null)
    if (!enabled || !medication) {
      setLoading(false)
      return () => { scope.active = false }
    }
    let cancelled = false
    setLoading(true)
    Promise.all([
      readMedicationCatalogUsage([medication.id]),
      readPatientMedicationAppearanceOverrides(patientId),
      readSharedMedicationAppearance(medication.id),
    ]).then(([usageRows, overrides, shared]) => {
      if (cancelled) return
      const matchedUsage = usageRows.find(row => row.medicationId === medication.id)
      const override = overrides.find(candidate => candidate.medication_id === medication.id) ?? null
      setUsage(matchedUsage)
      setExistingOverride(override)
      setUsesPatientOverride(Boolean(override))
      // 表單預填：已有覆蓋就照覆蓋值改；還沒有覆蓋則照共用值起改，讓照護者從「目前看到的樣子」出發修正。
      // 四欄都要退回共用值，不能漏掉照片／備註——mergeMedicationAppearanceOverride 存檔時是整組四欄
      // 一起換成表單目前的值，退回共用值的欄位漏填空字串會在儲存時把共用照片／備註靜默清空。
      // 覆蓋存在時四欄是一整組，null 也有意義；沒有覆蓋才用重新讀到的共用列。
      fillAppearance(override ?? shared)
      scope.ready = true
    }).catch(() => {
      if (cancelled) return
      // 讀取失敗留在初始空白值；不能讓 save()／restoreShared() 用這組不完整的狀態寫進資料庫，
      // 靠 loadError 擋在按鈕層級，不是靠使用者自己看得出表單「看起來怪怪的」。
      setLoadError({ id: 'Gagal memuat cakupan perbaikan. Coba lagi.', zh: '讀取修正範圍失敗，請重試。', en: 'Failed to load correction scope. Please try again.' })
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true; scope.active = false; scope.ready = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope])

  const computedScenario = medication ? resolveAppearanceCorrectionScenario(medication.verification_status, usage) : 'direct'
  // 已有覆蓋列時強制非 direct：覆蓋是這個人真實存在的資料，不能因為重新查到的 usage 剛好符合
  // 「全部由呼叫者管理」就讓畫面憑空切回共用面板，害照護者以為剛才存的覆蓋不見了。
  // 曾有專屬覆蓋的面板在本次開啟期間維持原路徑；刪除瞬間跳回 direct 會露出父層尚未刷新的舊欄位。
  const scenario: MedicationAppearanceOverridePanelState['scenario'] = usesPatientOverride && computedScenario === 'direct' ? 'shared_with_others' : computedScenario

  const save = async () => {
    // loadError 未清除代表表單目前是空白初始值或上一顆藥殘留的狀態，不是這顆藥真正的現況；
    // 擋在這裡而不是只靠畫面停用按鈕，避免有呼叫端繞過 UI 直接呼叫這個函式。
    if (!enabled || !medication || loadError || !scope.active || !scope.ready || scope.busy) return false
    const trimmedPhotoUrl = photoUrl.trim() || null
    // 病人專屬路徑必須屬於目前 patientId；在進資料層前先擋下跨病人或巢狀異常路徑（DB CHECK 亦會雙重把關）。
    if (trimmedPhotoUrl?.startsWith('patients/') && !isPatientMedicationAppearancePhotoPath(trimmedPhotoUrl, patientId)) {
      setStatus({
        id: 'Jalur foto tidak sesuai dengan pasien ini. Silakan unggah ulang foto.',
        zh: '照片路徑不屬於目前病人，請重新上傳照片。',
        en: 'The photo path does not belong to this patient. Please upload the photo again.',
      })
      return false
    }
    scope.busy = true
    setSaving(true)
    setStatus(null)
    let written = false
    try {
      const saved = await savePatientMedicationAppearanceOverride({
        patientId, medicationId: medication.id,
        appearanceColor: color || null, appearanceShape: shape || null,
        appearancePhotoUrl: trimmedPhotoUrl, appearanceNote: note.trim() || null,
      })
      if (!scope.active) return false
      written = true
      setExistingOverride(saved)
      setUsesPatientOverride(true)
      await onChanged?.()
      if (!scope.active) return false
      setStatus({ id: 'Tampilan khusus untuk orang ini sudah disimpan.', zh: '已儲存此人專屬外觀。', en: "This person's appearance override has been saved." })
      return true
    } catch {
      if (!scope.active) return false
      if (written) {
        scope.ready = false
        setLoadError({ id: 'Tampilan tersimpan, tetapi daftar terbaru gagal dimuat. Tutup lalu buka kembali koreksi.', zh: '外觀已儲存，但重新讀取失敗；請收合後重新開啟修正。', en: 'Appearance saved, but the latest list could not be loaded. Close and reopen the correction.' })
      } else setStatus({ id: 'Gagal menyimpan. Coba lagi.', zh: '儲存失敗，請重試。', en: 'Failed to save. Please try again.' })
      return false
    } finally {
      if (scope.active) { scope.busy = false; setSaving(false) }
    }
  }

  const restoreShared = async () => {
    if (!enabled || !medication || loadError || !scope.active || !scope.ready || scope.busy) return false
    scope.busy = true
    scope.ready = false
    setSaving(true)
    setStatus(null)
    let cleared = false
    try {
      await clearPatientMedicationAppearanceOverride(patientId, medication.id)
      if (!scope.active) return false
      cleared = true
      setExistingOverride(null)
      // 還原後表單要照著「現在真的會顯示什麼」重填，不能留空——照片／備註跟顏色／形狀一樣要退回共用值，
      // 否則照護者留在面板上會看到「共用外觀」其實不是共用列真正的樣子。
      fillAppearance()
      // 刪除後才讀共用原值；父層刷新也必須完成，失敗時鎖住面板，避免成功提示誘發舊值回寫。
      const [shared] = await Promise.all([readSharedMedicationAppearance(medication.id), onChanged?.()])
      if (!scope.active) return false
      fillAppearance(shared)
      scope.ready = true
      setStatus({ id: 'Sudah dikembalikan ke tampilan bersama.', zh: '已還原成共用外觀。', en: 'Restored to the shared appearance.' })
      return true
    } catch {
      if (!scope.active) return false
      const error = cleared
        ? { id: 'Tampilan khusus telah dihapus, tetapi tampilan terbaru gagal dimuat. Tutup lalu buka kembali koreksi.', zh: '專屬外觀已清除，但重新讀取失敗；請收合後重新開啟修正。', en: 'The override was cleared, but the latest appearance could not be loaded. Close and reopen the correction.' }
        : { id: 'Gagal mengembalikan. Tutup lalu buka kembali koreksi untuk memeriksa.', zh: '還原失敗，請收合後重新開啟修正以核對。', en: 'Failed to restore. Close and reopen the correction to check.' }
      setLoadError(error)
      setStatus(error)
      return false
    } finally {
      if (scope.active) { scope.busy = false; setSaving(false) }
    }
  }

  return { patientId, loading, loadError, scenario, existingOverride, color, shape, photoUrl, note, setColor, setShape, setPhotoUrl, setNote, saving, status, save, restoreShared }
}
