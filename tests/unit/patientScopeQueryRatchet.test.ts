/*
檔案用途：以緊縮棘輪守住 src/ 存取健康資料表時必須帶有 patient_id／patientId 邊界，防止跨病人洩漏。
所在層：tests/unit 安全與資料隔離測試層。
主要關聯：AGENTS.md § 3.5、src/lib/bloodPressureRecords.ts、src/lib/labResults.ts。
*/
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '../..')

const HEALTH_TABLES = new Set([
  'blood_pressure_records',
  'weight_records',
  'body_temperature_records',
  'fluid_balance_records',
  'blood_glucose_records',
  'spo2_records',
  'medication_plans',
  // 對齊 src/ 實際查詢的用藥打卡與飲食資料表名稱，避免用佔位名稱漏掃真實查詢。
  'medication_intake_logs',
  'meal_records',
  'meal_record_items',
  'patient_lab_results',
  'health_visits',
])

function collectSrcFiles(): Array<{ path: string; source: string }> {
  const files: Array<{ path: string; source: string }> = []
  const visit = (absDir: string, relDir: string) => {
    for (const entry of readdirSync(absDir).sort()) {
      const absPath = join(absDir, entry)
      const relPath = `${relDir}/${entry}`
      if (statSync(absPath).isDirectory()) {
        visit(absPath, relPath)
      } else if (/\.(ts|tsx)$/.test(entry)) {
        files.push({ path: relPath, source: readFileSync(absPath, 'utf8') })
      }
    }
  }
  visit(join(root, 'src'), 'src')
  return files
}

describe('patient-scoped health table query ratchet', () => {
  test('every .from(<health_table>) call includes patient_id/patientId nearby or sits in the shrinking allowlist', () => {
    // 棘輪只記錄「因為透過 helper 封裝、主鍵回讀／刪除或後台全域檢視而未在呼叫點展開 patient_id」的已知案例數量；
    // 新增任何未在呼叫處呈現 patient_id 的健康表查詢都會立刻失敗。
    const expectedUnscopedCounts: Record<string, number> = {
      'src/features/postop-care/pages/FluidBalancePage.tsx:fluid_balance_records': 1,
      'src/features/system-admin/hooks/useAdminBloodPressureRecords.ts:blood_pressure_records': 2,
      'src/features/vitals/pages/TemperaturePage.tsx:body_temperature_records': 1,
      'src/lib/bloodPressureRecords.ts:blood_pressure_records': 2,
      'src/lib/labResults.ts:patient_lab_results': 2,
      // 既有的 account_email 相容查詢先納入緊縮棘輪基準，避免新掃描真實表名時誤擋無關舊碼。
      'src/lib/medication/medicationToday.ts:medication_intake_logs': 3,
    }

    const actualCounts: Record<string, number> = {}
    for (const { path, source } of collectSrcFiles()) {
      for (const match of source.matchAll(/\.from\(\s*['"]([a-z0-9_]+)['"]\s*\)/g)) {
        const table = match[1]
        if (!HEALTH_TABLES.has(table)) continue
        const idx = match.index ?? 0
        const snippet = source.slice(idx, idx + 600)
        if (!snippet.includes('patient_id') && !snippet.includes('patientId')) {
          const key = `${path}:${table}`
          actualCounts[key] = (actualCounts[key] ?? 0) + 1
        }
      }
    }

    expect(actualCounts).toEqual(expectedUnscopedCounts)
  })
})
