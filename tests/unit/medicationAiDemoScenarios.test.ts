/*
檔案用途：驗證 Demo 模式三個一鍵 AI 安全防線情境之資料消毒、拒絕劑量夾值、姓名去識別化與跨病人攔截邏輯。
所在層：tests/unit 單元測試層。
主要關聯：src/lib/medication/medicationAiDemoScenarios.ts、src/lib/medication/medicationAiDraft.ts。
*/
import { describe, expect, test } from 'bun:test'
import { runDemoAiSafetyScenario } from '../../src/lib/medication/medicationAiDemoScenarios'
import { draftMatchesPatient, parseMedicationAiDraftResponse } from '../../src/lib/medication/medicationAiDraft'

describe('runDemoAiSafetyScenario', () => {
  test('standard scenario returns validated draft bound to currentPatientId', () => {
    const result = runDemoAiSafetyScenario('standard', 'demo-patient-1')
    expect(result.response.patientId).toBe('demo-patient-1')
    expect(result.response.items).toHaveLength(2)
    expect(draftMatchesPatient(result.response, 'demo-patient-1')).toBe(true)
    expect(parseMedicationAiDraftResponse(result.response)).toEqual(result.response)
    expect(result.audit).toEqual({
      rejectedOutOfRangeDoses: 0,
      redactedNameFields: 0,
      lowConfidenceItems: 1,
      patientMismatchBlocked: false,
    })
  })

  test('guardrail scenario nulls out-of-range dose (never clamps to 9) and redacts patient name', () => {
    const result = runDemoAiSafetyScenario('guardrail', 'demo-patient-1')
    expect(result.response.patientId).toBe('demo-patient-1')
    expect(result.response.items).toHaveLength(2)

    const [tabletItem, topicalItem] = result.response.items
    // 越界劑量 15 必須變成 null，絕不能夾值成 9
    expect(tabletItem.doseAmount).toBeNull()
    // 含虛構病人姓名的服藥時機欄位必須被遮蔽成 null
    expect(tabletItem.timingHint).toBeNull()
    expect(topicalItem.dosageForm).toBe('topical')
    expect(topicalItem.doseAmount).toBeNull()

    expect(result.audit).toEqual({
      rejectedOutOfRangeDoses: 1,
      redactedNameFields: 1,
      lowConfidenceItems: 2,
      patientMismatchBlocked: false,
    })
  })

  test('patient_mismatch scenario fails draftMatchesPatient and sets patientMismatchBlocked', () => {
    const result = runDemoAiSafetyScenario('patient_mismatch', 'demo-patient-1')
    expect(result.response.patientId).not.toBe('demo-patient-1')
    expect(draftMatchesPatient(result.response, 'demo-patient-1')).toBe(false)
    expect(result.audit.patientMismatchBlocked).toBe(true)
  })
})
