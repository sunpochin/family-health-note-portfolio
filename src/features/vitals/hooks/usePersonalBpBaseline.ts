/*
檔案用途：載入單一照護對象固定 28 個照護日的血壓紀錄並計算個人基準線觀察結果（#1480 Track A）。
所在層：src/features/vitals/hooks；封裝讀取狀態與純函式推導（Rule A／C），不寫入資料庫亦不觸發通知。
主要關聯：useBpRecords、evaluatePersonalBpBaseline（src/lib/personalBpBaseline.ts）、PersonalBpBaselineCard.tsx。

為什麼不沿用 BloodPressureReportPanel 的 days 參數共用同一份 records：
報告面板預設可切換為 7 天或 14 天視窗；若直接拿 7 天視窗的 records 算個人基準線，會把原本已滿 14 筆的
28 日歷史截斷成 < 14 筆而假性觸發 insufficient_baseline。獨立固定查詢 28 個照護日才能確保基準視窗恆定。
*/
import { useMemo } from 'react'
import { useBpRecords } from '../../../hooks/useBpRecords'
import {
  evaluatePersonalBpBaseline,
  PERSONAL_BP_BASELINE_WINDOW_DAYS,
  type PersonalBpBaselineEvaluation,
} from '../../../lib/personalBpBaseline'
import type { PatientId } from '../../../types/ids'

export interface UsePersonalBpBaselineResult {
  loading: boolean
  error: string | null
  hasForeignRecord: boolean
  isOfflineData: boolean
  evaluation: PersonalBpBaselineEvaluation | null
  refetch: () => Promise<void>
}

export function usePersonalBpBaseline(
  patientId: PatientId,
  options: { enabled?: boolean; refreshVersion?: number } = {},
): UsePersonalBpBaselineResult {
  const { enabled = true, refreshVersion = 0 } = options
  const { records, loading, error, isOfflineData, refetch } = useBpRecords(
    PERSONAL_BP_BASELINE_WINDOW_DAYS,
    enabled ? patientId : undefined,
    refreshVersion,
  )

  // 與 BloodPressureReportPanel 一致：若讀回不屬於目前 patientId 的殘留列，立即標記異常並阻斷計算，絕不混算基準線。
  const hasForeignRecord = enabled && records.some(record => record.patient_id !== patientId)

  const evaluation = useMemo<PersonalBpBaselineEvaluation | null>(() => {
    // Rule C：讀取中、讀取錯誤或發現跨病人列時一律不計算衍生比較值，避免把空陣列誤呈現成「僅 0 筆樣本不足」。
    if (!enabled || loading || error !== null || hasForeignRecord) return null
    return evaluatePersonalBpBaseline(patientId, records)
  }, [enabled, loading, error, hasForeignRecord, patientId, records])

  if (!enabled) {
    return {
      loading: false,
      error: null,
      hasForeignRecord: false,
      isOfflineData: false,
      evaluation: null,
      refetch,
    }
  }

  return {
    loading,
    error,
    hasForeignRecord,
    isOfflineData,
    evaluation,
    refetch,
  }
}
