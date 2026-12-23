/*
檔案用途：將 #1530 消融實驗中反覆出現（>= 2/3 runs）的實作失誤機械化為靜態棘輪測試，防止新增 UI 元件繞過本機儲存層、表單驗證無障礙規範與測試 harness 隔離。
所在層：tests/unit 治理測試層。
主要關聯：docs/agents/ablation-scorecard-1530.md、src/lib/storageJson.ts、tests/unit/helpers/reactHookHarness.ts。
*/
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

const root = join(import.meta.dir, '../..')

function collectFiles(baseDir: string, extPattern: RegExp): Array<{ path: string; source: string }> {
  const files: Array<{ path: string; source: string }> = []
  const visit = (absDir: string, relDir: string) => {
    for (const entry of readdirSync(absDir).sort()) {
      const absPath = join(absDir, entry)
      const relPath = `${relDir}/${entry}`
      if (statSync(absPath).isDirectory()) {
        visit(absPath, relPath)
      } else if (extPattern.test(entry)) {
        files.push({ path: relPath, source: readFileSync(absPath, 'utf8') })
      }
    }
  }
  visit(join(root, baseDir), baseDir)
  return files
}

function findTagViolations(
  path: string,
  source: string,
  tagName: string,
  requiredAttr: string,
  skipTag?: (attrs: ts.JsxAttributes) => boolean,
): number {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX)
  let violations = 0
  const hasAttr = (attrs: ts.JsxAttributes, name: string) =>
    attrs.properties.some(prop => ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name)

  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) && ts.isIdentifier(node.tagName) && node.tagName.text === tagName) {
      if (!skipTag?.(node.attributes) && !hasAttr(node.attributes, requiredAttr)) {
        violations += 1
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return violations
}

function hasDirectWebStorageAccess(path: string, source: string): boolean {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX)
  let found = false
  const visit = (node: ts.Node) => {
    if (found) return
    if (
      ts.isPropertyAccessExpression(node)
      && ts.isIdentifier(node.expression)
      && (node.expression.text === 'localStorage' || node.expression.text === 'sessionStorage')
    ) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

function hasMockModuleReactCall(path: string, source: string): boolean {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX)
  let found = false
  const visit = (node: ts.Node) => {
    if (found) return
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === 'mock'
      && node.expression.name.text === 'module'
      && node.arguments.length >= 1
      && ts.isStringLiteral(node.arguments[0])
      && node.arguments[0].text === 'react'
    ) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

describe('UI & test harness conventions ratchet (#1530)', () => {
  const tsxFiles = collectFiles('src', /\.tsx$/)

  test('no .tsx component outside src/lib/i18n.tsx accesses localStorage or sessionStorage directly', () => {
    // 為什麼：消融實驗 B-2/C-2 重複在 UI 元件內複製 storage key 並直接呼叫 localStorage，繞過資料層與壞資料防呆。
    const offenders = tsxFiles
      .filter(f => f.path !== 'src/lib/i18n.tsx' && hasDirectWebStorageAccess(f.path, f.source))
      .map(f => f.path)
      .sort()
    expect(offenders).toEqual([])
  })

  test('no new <form> in src/**/*.tsx omits noValidate (shrinking ratchet)', () => {
    // 為什麼：未加 noValidate 的 <form> 會由瀏覽器彈出系統語系泡泡，覆蓋三語錯誤提示（7/9 消融試驗重現）。
    // method="dialog" 僅用於關閉 <dialog>，不觸發原生表單提交驗證。
    const allowedLegacyFiles = new Set([
      'src/components/modals/DeleteAccountModal.tsx',
      'src/components/modals/ExportCsvModal.tsx',
      'src/features/care-family/components/CareRecipientManagement.tsx',
      'src/features/care-family/components/CaregiverInvitationManagement.tsx',
      'src/features/care-family/components/HealthDataConsentScreen.tsx',
      'src/features/care-family/components/PrivacyPolicyUpdateScreen.tsx',
      'src/features/care-family/components/care-help/CareHelpCard.tsx',
      'src/features/care-family/components/care-help/CareHelpPanel.tsx',
      'src/features/care-family/components/handbook/HandbookPreferences.tsx',
      'src/features/care-family/components/trajectory/TrajectoryEntryForm.tsx',
      'src/features/dementia-care/pages/DementiaCarePage.tsx',
      'src/features/medication/components/ExistingPlanForm.tsx',
      'src/features/medication/components/MedicationSequenceEditor.tsx',
      'src/features/medication/components/MedicationSequenceEvidence.tsx',
      'src/features/medication/components/MedicationSequenceRunCard.tsx',
      'src/features/medication/components/NewMedicationForm.tsx',
      'src/features/pet-care/pages/PetAppetitePage.tsx',
      'src/features/pet-care/pages/PetDigestionPage.tsx',
      'src/features/pet-care/pages/PetEndocrinePage.tsx',
      'src/features/pet-care/pages/PetFluidTherapyPage.tsx',
      'src/features/pet-care/pages/PetLiquidIntakePage.tsx',
      'src/features/postop-care/pages/FluidBalancePage.tsx',
      'src/features/stool-care/pages/StoolBloodPage.tsx',
      'src/features/system-admin/components/MissionControlPanel.tsx',
      'src/features/system-admin/pages/SettingsPage.tsx',
    ])

    const isDialogMethod = (attrs: ts.JsxAttributes) =>
      attrs.properties.some(
        prop => ts.isJsxAttribute(prop)
          && ts.isIdentifier(prop.name)
          && prop.name.text === 'method'
          && prop.initializer
          && ts.isStringLiteral(prop.initializer)
          && prop.initializer.text === 'dialog',
      )

    const actualFiles = tsxFiles
      .filter(f => findTagViolations(f.path, f.source, 'form', 'noValidate', isDialogMethod) > 0)
      .map(f => f.path)
      .sort()

    expect(actualFiles).toEqual([...allowedLegacyFiles].sort())
  })

  test('no new <label> in src/**/*.tsx omits explicit htmlFor (shrinking ratchet)', () => {
    // 為什麼：消融條件 A 3/3 試驗皆只用 <label> 包裹而未填 htmlFor，對輔助科技與標籤一致性較弱。
    const allowedLegacyFiles = new Set([
      'src/components/modals/DeleteAccountModal.tsx',
      'src/components/onboarding/OnboardingWizard.tsx',
      'src/components/settings/BpStandardSettings.tsx',
      'src/components/settings/CareAnomalyAlertSettings.tsx',
      'src/components/ui/SubjectSwitcher.tsx',
      'src/features/care-family/components/CareRecipientManagement.tsx',
      'src/features/care-family/components/CaregiverInvitationManagement.tsx',
      'src/features/care-family/components/HealthDataConsentScreen.tsx',
      'src/features/care-family/components/PrivacyPolicyUpdateScreen.tsx',
      'src/features/care-family/components/ShareLinkManagement.tsx',
      'src/features/care-family/components/trajectory/TrajectoryEntryForm.tsx',
      'src/features/dementia-care/pages/DementiaCarePage.tsx',
      'src/features/labs/pages/LabResultsPage.tsx',
      'src/features/medication/components/ExistingPlanForm.tsx',
      'src/features/medication/components/MedicationAdminFormFields.tsx',
      'src/features/medication/components/MedicationAppearanceOverridePanel.tsx',
      'src/features/medication/components/MedicationHoldDose.tsx',
      'src/features/medication/components/MedicationHoldEditor.tsx',
      'src/features/medication/components/MedicationHoldFacts.tsx',
      'src/features/medication/components/MedicationInstructionEditor.tsx',
      'src/features/medication/components/MedicationPlanBatchForm.tsx',
      'src/features/medication/components/MedicationSequenceEditor.tsx',
      'src/features/medication/components/MedicationSequenceEvidence.tsx',
      'src/features/medication/components/MedicationSequenceRunCard.tsx',
      'src/features/medication/components/MedicationSequenceSection.tsx',
      'src/features/medication/components/NewMedicationForm.tsx',
      'src/features/medication/components/PrnMedicationSection.tsx',
      'src/features/nutrition/pages/NutritionPage.tsx',
      'src/features/pet-care/pages/PetAppetitePage.tsx',
      'src/features/pet-care/pages/PetDigestionPage.tsx',
      'src/features/pet-care/pages/PetEndocrinePage.tsx',
      'src/features/pet-care/pages/PetFluidTherapyPage.tsx',
      'src/features/pet-care/pages/PetLiquidIntakePage.tsx',
      'src/features/postop-care/pages/FluidBalancePage.tsx',
      'src/features/reminders/components/ReminderSourcePicker.tsx',
      'src/features/reminders/pages/CareDueRemindersPage.tsx',
      'src/features/stool-care/pages/StoolBloodPage.tsx',
      'src/features/subscription/components/UpgradeDisclosure.tsx',
      'src/features/system-admin/components/AdminBloodPressurePanel.tsx',
      'src/features/system-admin/components/HouseholdPremiumCard.tsx',
      'src/features/system-admin/components/MedicationCatalogCurationPanel.tsx',
      'src/features/system-admin/components/MissionControlPanel.tsx',
      'src/features/system-admin/pages/AdminPage.tsx',
      'src/features/vitals/components/VoiceInputDraft.tsx',
    ])

    const actualFiles = tsxFiles
      .filter(f => findTagViolations(f.path, f.source, 'label', 'htmlFor') > 0)
      .map(f => f.path)
      .sort()

    expect(actualFiles).toEqual([...allowedLegacyFiles].sort())
  })

  test('no test file outside reactHookHarness.ts calls mock.module("react", ...)', () => {
    // 為什麼：消融條件 B 2/3 試驗在測試檔直接 mock.module('react')，會覆寫 bunfig preload 的全域 hook harness（#608）。
    const testFiles = collectFiles('tests', /\.(ts|tsx)$/)
    const offenders = testFiles
      .filter(f => f.path !== 'tests/unit/helpers/reactHookHarness.ts' && hasMockModuleReactCall(f.path, f.source))
      .map(f => f.path)
      .sort()
    expect(offenders).toEqual([])
  })
})
