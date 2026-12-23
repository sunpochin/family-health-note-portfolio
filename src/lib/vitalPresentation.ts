/*
檔案用途：定義血壓與心跳指標的共用識別色常數與 CSS class 名稱。
所在層：src/lib 共用呈現層。
主要關聯：src/features/vitals/ 顯示元件、src/lib/alertPresentation.ts、tests/unit/vitalPresentation.test.ts。
*/
/**
 * 血壓指標色只用來辨識「哪一種數值」，不承擔正常或危險的醫療判定；
 * 警示狀態仍必須由 blood-pressure-spec.json 的規則與 Badge 表達，避免正常高壓看起來像警報。
 */
export const VITAL_COLORS = {
  systolic: { light: '#C23B3B', dark: '#F87171' },
  diastolic: { light: '#2563EB', dark: '#60A5FA' },
  pulse: { light: '#7C3AED', dark: '#C084FC' },
} as const

export const VITAL_VALUE_CLASSES = {
  systolic: 'vital-systolic',
  diastolic: 'vital-diastolic',
  pulse: 'vital-pulse',
} as const
