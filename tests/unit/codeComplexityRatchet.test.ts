/*
檔案用途：以緊縮棘輪鎖住 src/ 檔案行數上限（600 行）、Rule A（useState <= 8）與 Rule B/C 狀態寫法。
所在層：tests/unit 治理測試層。
主要關聯：docs/agents/code-conventions.md § 5–6、skills/frontend-review/SKILL.md。
*/
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '../..')

function collectSrcFiles(): Array<{ path: string; source: string }> {
  const files: Array<{ path: string; source: string }> = []
  const visit = (absDir: string, relDir: string) => {
    for (const entry of readdirSync(absDir).sort()) {
      const absPath = join(absDir, entry)
      const relPath = `${relDir}/${entry}`
      if (statSync(absPath).isDirectory()) {
        visit(absPath, relPath)
      } else if (/\.(ts|tsx)$/.test(entry) && relPath !== 'src/lib/database.types.ts') {
        files.push({ path: relPath, source: readFileSync(absPath, 'utf8') })
      }
    }
  }
  visit(join(root, 'src'), 'src')
  return files
}

describe('code complexity & Rule A/B/C ratchets', () => {
  const srcFiles = collectSrcFiles()

  test('no new src/ file exceeds 600 lines (shrinking ratchet allowlist)', () => {
    // 棘輪只允許縮減不允許擴張：一旦現有大檔被拆小，測試會要求同步移除該檔的例外資格。
    const allowedOver600 = new Set([
      'src/features/medication/hooks/useMedicationAdminForm.ts',
      'src/features/medication/pages/MedicationPage.tsx',
      'src/features/vitals/hooks/useBloodPressureInputForm.ts',
    ])

    const actualOver600 = srcFiles
      .filter(f => f.source.split('\n').length > 600)
      .map(f => f.path)
      .sort()

    expect(actualOver600).toEqual([...allowedOver600].sort())
  })

  test('Rule A: no new .tsx component exceeds 8 useState calls (shrinking ratchet allowlist)', () => {
    const allowedOver8UseState = new Set([
      'src/features/care-family/components/CareRecipientManagement.tsx',
      'src/features/care-family/components/CaregiverInvitationManagement.tsx',
      'src/features/care-family/components/ShareLinkManagement.tsx',
      'src/features/medication/pages/MedicationPage.tsx',
      'src/features/nutrition/pages/NutritionPage.tsx',
      'src/features/reminders/pages/CareDueRemindersPage.tsx',
      'src/features/vitals/pages/TemperaturePage.tsx',
    ])

    const actualOver8 = srcFiles
      .filter(f => f.path.endsWith('.tsx'))
      .filter(f => (f.source.match(/\buseState\s*[<(]/g) ?? []).length > 8)
      .map(f => f.path)
      .sort()

    expect(actualOver8).toEqual([...allowedOver8UseState].sort())
  })

  test('Rule C: no new file mixes loading and saving in the same status union literal', () => {
    const allowedMixedStatus = new Set([
      'src/features/medication/components/MedicationTodayCard.tsx',
      'src/features/pet-care/pages/PetDigestionPage.tsx',
      'src/features/pet-care/pages/PetLiquidIntakePage.tsx',
      'src/features/vitals/components/PreVisitBriefSection.tsx',
      'src/features/vitals/hooks/useAddBriefToVisitQuestions.ts',
    ])

    const mixedPattern = /'loading'[^;\n]*'saving'|'saving'[^;\n]*'loading'/
    const actualMixed = srcFiles
      .filter(f => mixedPattern.test(f.source))
      .map(f => f.path)
      .sort()

    expect(actualMixed).toEqual([...allowedMixedStatus].sort())
  })

  test('Rule B: no new src/ file exposes raw String(err...) to UI/callers', () => {
    const allowedStringErr = new Set([
      'src/lib/medication/medicationAdminFormHelpers.ts',
      'src/lib/medication/medicationHold.ts',
    ])

    const actualStringErr = srcFiles
      .filter(f => /String\(\s*err/.test(f.source))
      .map(f => f.path)
      .sort()

    expect(actualStringErr).toEqual([...allowedStringErr].sort())
  })
})
