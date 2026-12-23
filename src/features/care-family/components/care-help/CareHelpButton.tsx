/*
檔案用途：求助流程共用的手機按鈕，集中最小觸控高度與焦點樣式。
所在層：care-family 畫面元件；不持有求助資料或操作狀態。
主要關聯：CareHelpCard、CareHelpPanel、touchTargetInventory.test.ts。
*/
import type { ButtonHTMLAttributes } from 'react'

const base = 'min-h-11 rounded-xl border border-slate-300 px-4 py-2 text-sm font-bold text-slate-800 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-700'
export function CareHelpButton({ primary = false, type = 'button', ...props }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className'> & { primary?: boolean }) {
  // 原生按鈕與尺寸放同一處，確保每種操作都可觸碰，也能由既有靜態守門辨識。
  return <button {...props} type={type} className={primary ? `${base} border-brand-700 bg-brand-700 text-white` : base} />
}
