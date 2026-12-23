/*
檔案用途：以事件保存的實際劑量單位產生三語文字，供 PRN 與交接手冊共用。
所在層：medication 純呈現函式；不從現行目錄劑型回推歷史服用單位。
主要關聯：prnMedication、PrnMedicationSection、HandbookMedication。
*/
import type { Locale, LocalizedText } from '../i18n'

const labels: Record<string, LocalizedText> = {
  drop: { zh: '滴', id: 'tetes', en: 'drops' },
  application: { zh: '次塗抹（依醫囑用量）', id: 'olesan (sesuai petunjuk)', en: 'applications (as directed)' },
  capsule: { zh: '膠囊', id: 'kapsul', en: 'capsules' },
  dose: { zh: '份', id: 'dosis', en: 'doses' },
  ml: { zh: '毫升', id: 'ml', en: 'ml' },
  sachet: { zh: '包', id: 'sachet', en: 'sachets' },
  tablet: { zh: '錠', id: 'tablet', en: 'tablets' },
}
export function doseUnitLabel(unit: string, locale: Locale): string {
  // 自由輸入的未知單位保持原文；不能悄悄轉成錠或毫升而改變紀錄意義。
  return labels[unit]?.[locale] ?? unit
}
