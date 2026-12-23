/*
檔案用途：保護手冊與 PRN 共用的歷史單位，不讓現行劑型改寫實際給藥事實。
所在層：Bun isolated unit；三語事件呈現另在 careHandbook.spec.ts 驗證。
主要關聯：prnDoseUnit、PrnMedicationSection、HandbookMedication。
*/
import { expect, test } from 'bun:test'
import { doseUnitLabel } from '../../src/lib/medication/prnDoseUnit'
test('keeps the event unit and localizes established units in all three languages',()=>{
  expect(['zh','id','en'].map(locale=>doseUnitLabel('capsule',locale as 'zh'|'id'|'en'))).toEqual(['膠囊','kapsul','capsules'])
  expect(['zh','id','en'].map(locale=>doseUnitLabel('ml',locale as 'zh'|'id'|'en'))).toEqual(['毫升','ml','ml'])
  expect(doseUnitLabel('custom recorded unit','en')).toBe('custom recorded unit')
})
