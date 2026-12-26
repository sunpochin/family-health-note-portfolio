/*
檔案用途：提供 /demo 模式一鍵體驗的三個 AI 藥單安全防線情境（標準雙藥、越界劑量與姓名去識別化防呆、跨病人切換攔截），全程使用純虛構合成資料。
所在層：src/lib/medication；純函式資料與消毒示範模組，不呼叫網路或真實 Edge Function。
主要關聯：medicationAiDraft.ts（共用 parseMedicationAiDraftResponse 與 draftMatchesPatient 契約驗證）、MedicationAiDraftSection.tsx（Demo 模式互動沙盒按鈕呼叫端）。
*/
import type { LocalizedText } from '../i18n'
import {
  draftMatchesPatient,
  parseMedicationAiDraftResponse,
  type MedicationAiDraftResponse,
  type MedicationDraftDosageForm,
  type MedicationDraftItem,
} from './medicationAiDraft'

export const DEMO_AI_SCENARIO_IDS = ['standard', 'guardrail', 'patient_mismatch'] as const
export type DemoAiScenarioId = (typeof DEMO_AI_SCENARIO_IDS)[number]

export interface DemoAiSafetyAudit {
  rejectedOutOfRangeDoses: number
  redactedNameFields: number
  lowConfidenceItems: number
  patientMismatchBlocked: boolean
}

export interface DemoAiScenarioResult {
  scenarioId: DemoAiScenarioId
  response: MedicationAiDraftResponse
  audit: DemoAiSafetyAudit
}

// 與 demoData.ts 的虛構照護對象「王美玲」對齊，供前端展示「姓名後置過濾」如何運作，絕不含任何真實人物資訊。
const DEMO_FICTIONAL_PATIENT_NAME = '王美玲'
const SIMULATED_OTHER_PATIENT_ID = '__simulated_other_patient__'

// 與後端 supabase/functions/medication-ai-draft/medicationAiDraft.ts 維持同一組值域，示範「越界直接回 null、絕不夾值成 9」。
const MIN_DOSE_AMOUNT = 0.5
const MAX_DOSE_AMOUNT = 9
const DOSE_STEP = 0.5

interface RawDemoItem {
  brandName: string | null
  genericName: string | null
  strengthLabel: string | null
  dosageForm: MedicationDraftDosageForm | null
  doseAmount: number | null
  timesPerDay: number | null
  timingHint: string | null
  confidence: 'high' | 'low'
}

function isValidDoseAmount(value: number): boolean {
  if (!Number.isFinite(value) || value < MIN_DOSE_AMOUNT || value > MAX_DOSE_AMOUNT) return false
  const steps = value / DOSE_STEP
  return Math.abs(steps - Math.round(steps)) <= 1e-6
}

function normalizeForMatch(value: string): string {
  return value.replace(/\s+/g, '').toLowerCase()
}

function sanitizeAndAuditItem(
  raw: RawDemoItem,
  patientDisplayName: string,
  audit: DemoAiSafetyAudit,
): MedicationDraftItem {
  let doseAmount = raw.doseAmount
  if (doseAmount !== null && !isValidDoseAmount(doseAmount)) {
    // 越界劑量一律歸 null（寧可空白讓照護者看藥袋填，也絕不夾成 9 顆偽造精確感）。
    doseAmount = null
    audit.rejectedOutOfRangeDoses += 1
  }

  const normalizedName = normalizeForMatch(patientDisplayName)
  const redactField = (value: string | null): string | null => {
    if (value !== null && normalizedName && normalizeForMatch(value).includes(normalizedName)) {
      audit.redactedNameFields += 1
      return null
    }
    return value
  }

  if (raw.confidence === 'low') {
    audit.lowConfidenceItems += 1
  }

  return {
    brandName: redactField(raw.brandName),
    genericName: redactField(raw.genericName),
    strengthLabel: redactField(raw.strengthLabel),
    dosageForm: raw.dosageForm,
    doseAmount,
    timesPerDay: raw.timesPerDay,
    timingHint: redactField(raw.timingHint),
    confidence: raw.confidence,
  }
}

function rawItemsForScenario(scenarioId: DemoAiScenarioId): RawDemoItem[] {
  if (scenarioId === 'guardrail') {
    return [
      {
        brandName: 'Concor',
        genericName: 'Bisoprolol',
        strengthLabel: '5 mg',
        dosageForm: 'tablet',
        // 刻意放入超標幻覺劑量 15 與含虛構病人姓名的服藥時機，驗證沙盒與正式防護相同：拒絕夾值並遮蔽姓名。
        doseAmount: 15,
        timesPerDay: 1,
        timingHint: `${DEMO_FICTIONAL_PATIENT_NAME} 睡前服用`,
        confidence: 'low',
      },
      {
        brandName: 'Gentamicin Cream',
        genericName: 'Gentamicin',
        strengthLabel: '0.1%',
        dosageForm: 'topical',
        doseAmount: null,
        timesPerDay: 2,
        timingHint: '患部薄擦',
        confidence: 'low',
      },
    ]
  }

  if (scenarioId === 'patient_mismatch') {
    return [
      {
        brandName: 'Glucophage',
        genericName: 'Metformin',
        strengthLabel: '500 mg',
        dosageForm: 'tablet',
        doseAmount: 1,
        timesPerDay: 2,
        timingHint: '早晚餐後',
        confidence: 'high',
      },
    ]
  }

  return [
    {
      brandName: 'Concor',
      genericName: 'Bisoprolol',
      strengthLabel: '5 mg',
      dosageForm: 'tablet',
      doseAmount: 0.5,
      timesPerDay: 1,
      timingHint: 'Pagi setelah makan',
      confidence: 'high',
    },
    {
      brandName: 'Exforge',
      genericName: 'Amlodipine / Valsartan',
      strengthLabel: '5/80 mg',
      dosageForm: 'tablet',
      doseAmount: 0.5,
      timesPerDay: 1,
      timingHint: null,
      confidence: 'low',
    },
  ]
}

/**
 * 執行純前端合成 AI 安全防線示範情境，產出經合約驗證的草稿回應與安全攔截稽核摘要。
 */
export function runDemoAiSafetyScenario(
  scenarioId: DemoAiScenarioId,
  currentPatientId: string,
): DemoAiScenarioResult {
  const audit: DemoAiSafetyAudit = {
    rejectedOutOfRangeDoses: 0,
    redactedNameFields: 0,
    lowConfidenceItems: 0,
    patientMismatchBlocked: false,
  }

  const responsePatientId =
    scenarioId === 'patient_mismatch'
      ? (currentPatientId === SIMULATED_OTHER_PATIENT_ID ? '__simulated_other_patient_alt__' : SIMULATED_OTHER_PATIENT_ID)
      : currentPatientId

  const sanitizedItems = rawItemsForScenario(scenarioId).map(item =>
    sanitizeAndAuditItem(item, DEMO_FICTIONAL_PATIENT_NAME, audit),
  )

  const validatedResponse = parseMedicationAiDraftResponse({
    patientId: responsePatientId,
    items: sanitizedItems,
  })

  audit.patientMismatchBlocked = !draftMatchesPatient(validatedResponse, currentPatientId)

  return {
    scenarioId,
    response: validatedResponse,
    audit,
  }
}

// 展示模式的固定示範結果：這張照片內容完全不會被讀取，選了任何圖片都套用同一份劇本。
// 內容刻意對齊 demoData.ts 既有故事裡王美玲已經在吃的降壓藥（Concor、Exforge），讓訪客切回
// 每日照護分頁時，藥單卡片上看到的名字跟這裡「AI 讀到的」是同一組，不會產生「這是另一個世界」的違和感。
// 第二筆刻意給 confidence: 'low'，順便示範低信心警示卡長什麼樣子——訪客不用真的拍到一張模糊照片才看得到。
export function buildDemoScriptedDraft(patientId: string): MedicationAiDraftResponse {
  return {
    patientId,
    items: [
      { brandName: 'Concor', genericName: 'Bisoprolol', strengthLabel: '5 mg', dosageForm: 'tablet', doseAmount: 0.5, timesPerDay: 1, timingHint: 'Pagi setelah makan', confidence: 'high' },
      { brandName: 'Exforge', genericName: 'Amlodipine / Valsartan', strengthLabel: '5/80 mg', dosageForm: 'tablet', doseAmount: 0.5, timesPerDay: 1, timingHint: null, confidence: 'low' },
    ],
  }
}

export const DEMO_RESULT_BADGE: LocalizedText = {
  id: 'Hasil contoh — tidak benar-benar memanggil AI',
  zh: '示範結果，未實際呼叫 AI',
  en: 'Sample result — no AI call was made',
}

export const DEMO_SCENARIO_LABELS: Record<DemoAiScenarioId, LocalizedText> = {
  standard: { id: 'Contoh dua obat', zh: '標準雙藥示範', en: 'Sample two-drug bag' },
  guardrail: { id: 'Uji batas aman', zh: '安全防呆測試', en: 'Safety guardrail test' },
  patient_mismatch: { id: 'Uji blokir beda pasien', zh: '跨病人攔截測試', en: 'Patient-switch guard' },
}

export const DEMO_PATIENT_MISMATCH_NOTICE: LocalizedText = {
  id: 'Hasil terlambat untuk pasien lain dibuang otomatis agar tidak salah isi ke pasien ini.',
  zh: '已攔截並丟棄屬於其他病人的遲到 AI 草稿（病人綁定防呆），未填入目前表單。',
  en: 'Blocked and discarded a late AI draft belonging to another patient so it cannot overwrite the current form.',
}

export function demoAuditSummaryText(audit: DemoAiSafetyAudit): LocalizedText {
  return {
    id: `Hasil bersih: ${audit.rejectedOutOfRangeDoses} dosis di luar batas dikosongkan (tidak dibatasi paksa), ${audit.redactedNameFields} kolom nama disensor.`,
    zh: `安全攔截摘要：${audit.rejectedOutOfRangeDoses} 筆越界劑量已退回空白（拒絕夾值）、${audit.redactedNameFields} 欄病人姓名已去識別化。`,
    en: `Safety check summary: ${audit.rejectedOutOfRangeDoses} out-of-range dose(s) cleared to blank (never clamped), ${audit.redactedNameFields} patient-name field(s) redacted.`,
  }
}
