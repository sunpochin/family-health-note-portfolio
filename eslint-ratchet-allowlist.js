/*
檔案用途：集中維護 ESLint 型別級非同步規則、exhaustive-deps inline disable 與 UI 層裸 supabase.from(...) 的緊縮棘輪清單（單一真相來源）。
所在層：repository root 靜態護欄設定層；由 eslint.config.js 與 tests/unit/eslintRatchet.test.ts 共同引用。
主要關聯：eslint.config.js、tests/unit/eslintRatchet.test.ts、docs/agents/code-conventions.md。
*/

// 既有未 await／未 void 的 Promise 呼叫（僅限這 9 檔暫時放行，新檔案一律攔截；修好後必須移除以緊縮清單）。
export const FLOATING_PROMISES_ALLOWLIST = [
  'src/features/system-admin/hooks/useAccountEntitlements.ts',
  'src/features/system-admin/hooks/useAdminBloodPressureRecords.ts',
  'src/features/system-admin/hooks/useMedicationCatalogCuration.ts',
  'src/features/system-admin/pages/AdminPage.tsx',
  'src/features/vitals/components/BloodPressureReportPanel.tsx',
  'src/features/vitals/hooks/usePreVisitSources.ts',
  'src/features/vitals/pages/InputPage.tsx',
  'src/hooks/useBpRecords.ts',
  'src/hooks/useLatestBpRecord.ts',
]

// 既有在 JSX 屬性（如 onClick/onSubmit）直接傳入 async 函式的檔案；
// 僅放寬 checksVoidReturn.attributes，條件式／spread／callback 等其他誤用 Promise 仍維持 error。
export const MISUSED_PROMISES_ATTR_ALLOWLIST = [
  'src/components/auth/UnauthorizedScreen.tsx',
  'src/components/modals/DeleteAccountModal.tsx',
  'src/components/modals/ExportCsvModal.tsx',
  'src/features/care-family/components/CareRecipientManagement.tsx',
  'src/features/care-family/components/CaregiverInvitationManagement.tsx',
  'src/features/care-family/components/HealthDataConsentScreen.tsx',
  'src/features/care-family/components/PrivacyPolicyUpdateScreen.tsx',
  'src/features/care-family/components/trajectory/TrajectoryEntryForm.tsx',
  'src/features/care-family/components/trajectory/TrajectoryEventList.tsx',
  'src/features/dementia-care/pages/DementiaCarePage.tsx',
  'src/features/labs/pages/LabResultsPage.tsx',
  'src/features/medication/components/ExistingPlanForm.tsx',
  'src/features/medication/components/MedicationAdminFormFields.tsx',
  'src/features/medication/components/MedicationAdminSection.tsx',
  'src/features/medication/components/MedicationAppearanceOverridePanel.tsx',
  'src/features/medication/components/MedicationSequenceEditor.tsx',
  'src/features/medication/components/MedicationSequenceRunCard.tsx',
  'src/features/medication/components/MedicationSequenceSection.tsx',
  'src/features/medication/components/MedicationTodayCard.tsx',
  'src/features/medication/components/NewMedicationForm.tsx',
  'src/features/medication/components/PrnMedicationSection.tsx',
  'src/features/pet-care/pages/PetAppetitePage.tsx',
  'src/features/pet-care/pages/PetDigestionPage.tsx',
  'src/features/pet-care/pages/PetEndocrinePage.tsx',
  'src/features/pet-care/pages/PetFluidTherapyPage.tsx',
  'src/features/pet-care/pages/PetLiquidIntakePage.tsx',
  'src/features/postop-care/pages/FluidBalancePage.tsx',
  'src/features/reminders/pages/CareDueRemindersPage.tsx',
  'src/features/reminders/pages/VisitQuestionsPage.tsx',
  'src/features/stool-care/pages/StoolBloodPage.tsx',
  'src/features/system-admin/components/AdminBloodPressurePanel.tsx',
  'src/features/system-admin/components/MedicationCatalogCurationPanel.tsx',
  'src/features/system-admin/pages/AdminPage.tsx',
  'src/features/system-admin/pages/SettingsPage.tsx',
  'src/features/vitals/components/BloodPressureReportPanel.tsx',
  'src/features/vitals/pages/WeightPage.tsx',
]

// 既有以 eslint-disable 跳過 react-hooks/exhaustive-deps 的檔案與次數；
// 防止新增未經檢視的依賴忽略註解（含在同一檔案裡多加一處）。
export const EXHAUSTIVE_DEPS_DISABLE_ALLOWLIST = {
  'src/components/settings/DailyCareDisplaySettings.tsx': 1,
  'src/features/care-family/components/ShareLinkManagement.tsx': 1,
  'src/features/care-family/pages/DailyCarePage.tsx': 2,
  'src/features/dementia-care/pages/DementiaCarePage.tsx': 1,
  'src/features/medication/components/MedicationInstructionEditor.tsx': 1,
  'src/features/medication/hooks/useMedicationAdminForm.ts': 2,
  'src/features/medication/hooks/useMedicationAppearanceOverride.ts': 1,
  'src/features/nutrition/pages/NutritionPage.tsx': 1,
  'src/features/pet-care/pages/PetAppetitePage.tsx': 1,
  'src/features/pet-care/pages/PetDigestionPage.tsx': 1,
  'src/features/pet-care/pages/PetEndocrinePage.tsx': 1,
  'src/features/pet-care/pages/PetFluidTherapyPage.tsx': 1,
  'src/features/pet-care/pages/PetLiquidIntakePage.tsx': 1,
  'src/features/postop-care/pages/FluidBalancePage.tsx': 1,
  'src/features/reminders/hooks/useReminderSources.ts': 1,
  'src/features/vitals/hooks/useBloodPressureInputForm.ts': 1,
  'src/features/vitals/pages/WeightPage.tsx': 1,
  'src/hooks/useActiveSubject.ts': 1,
  'src/hooks/useDailyCareOnboarding.ts': 1,
  'src/hooks/useMedicationDisplayPreferences.ts': 1,
  'src/hooks/usePendingWriteFlush.ts': 1,
}

// 既有於 UI 層（src/components/**、src/features/**/components/**、src/features/**/pages/**）直接呼叫裸 supabase.from(...) 的檔案與次數；
// 由 ESLint 阻擋新檔案，並由單元測試鎖定精確次數防止既有檔案再新增呼叫。
export const DIRECT_SUPABASE_FROM_ALLOWLIST = {
  'src/features/care-family/components/trajectory/TrajectoryEventReview.tsx': 1,
  'src/features/dementia-care/pages/DementiaCarePage.tsx': 2,
  'src/features/medication/components/MedicationDoseHistoryPanel.tsx': 1,
  'src/features/medication/components/MedicationHoldFacts.tsx': 3,
  'src/features/nutrition/components/NutritionTrendPanel.tsx': 2,
  'src/features/nutrition/pages/NutritionPage.tsx': 2,
  'src/features/pet-care/components/PetTrendPanel.tsx': 6,
  'src/features/pet-care/pages/PetAppetitePage.tsx': 2,
  'src/features/pet-care/pages/PetDigestionPage.tsx': 3,
  'src/features/pet-care/pages/PetEndocrinePage.tsx': 3,
  'src/features/pet-care/pages/PetFluidTherapyPage.tsx': 2,
  'src/features/pet-care/pages/PetLiquidIntakePage.tsx': 3,
  'src/features/postop-care/pages/FluidBalancePage.tsx': 2,
  'src/features/vitals/components/DailyBloodPressureRecords.tsx': 3,
  'src/features/vitals/components/WeightTrendPanel.tsx': 1,
  'src/features/vitals/pages/InputPage.utils.ts': 1,
  'src/features/vitals/pages/TemperaturePage.tsx': 3,
  'src/features/vitals/pages/WeightPage.tsx': 3,
}

// 分層邊界規則的目標範圍：統一匯出避免 eslint.config.js 與單元測試各自維護一份 glob。
export const UI_LAYER_FILES = [
  'src/components/**/*.{ts,tsx}',
  'src/features/**/components/**/*.{ts,tsx}',
  'src/features/**/pages/**/*.{ts,tsx}',
]

export const TYPE_AWARE_FILES = [
  'src/**/*.{ts,tsx}',
  'api/**/*.ts',
]
