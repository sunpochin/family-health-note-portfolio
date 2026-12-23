/*
檔案用途：定義全專案 ESLint flat config 靜態護欄，結合型別感知非同步安全規則、React Hooks 依賴檢查與 UI 層資料存取邊界棘輪。
所在層：repository root 品質檢查設定層；由 bun run lint 與 CI app-ci.yml（reviewdog/action-eslint）直接載入。
主要關聯：eslint-ratchet-allowlist.js、tests/unit/eslintRatchet.test.ts、tsconfig.app.json、.github/workflows/app-ci.yml。
*/
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'
import {
  DIRECT_SUPABASE_FROM_ALLOWLIST,
  FLOATING_PROMISES_ALLOWLIST,
  MISUSED_PROMISES_ATTR_ALLOWLIST,
  TYPE_AWARE_FILES,
  UI_LAYER_FILES,
} from './eslint-ratchet-allowlist.js'

const tsconfigRootDir = dirname(fileURLToPath(import.meta.url))

// 禁止 UI 層直接呼叫裸 supabase.from(...)（含 optional chaining 與字串索引存取）；
// 不攔截 supabase.storage.from(...)，因為 callee.object 必須是頂層 Identifier "supabase"。
export const DIRECT_SUPABASE_FROM_SELECTORS = [
  {
    selector:
      'CallExpression[callee.type="MemberExpression"][callee.object.type="Identifier"][callee.object.name="supabase"][callee.property.type="Identifier"][callee.property.name="from"]',
    message:
      '禁止在 UI 層（components/pages）直接呼叫 supabase.from(...)；請將資料存取封裝至 src/lib/ 並明確帶入 patient_id。',
  },
  {
    selector:
      'CallExpression[callee.type="MemberExpression"][callee.object.type="Identifier"][callee.object.name="supabase"][callee.property.type="Literal"][callee.property.value="from"]',
    message:
      '禁止在 UI 層（components/pages）直接呼叫 supabase["from"](...)；請將資料存取封裝至 src/lib/ 並明確帶入 patient_id。',
  },
]

export default tseslint.config(
  // 產物與相依套件不屬於本專案維護範圍，排除後才能讓檢查只回報可修正的原始碼問題。
  { ignores: ['dist', 'node_modules'] },
  // 過期的 eslint-disable 註解會掩蓋已修好的問題並累積無效雜訊，升級為 error 促成隨手清理。
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended],
    languageOptions: { ecmaVersion: 2020, parser: tseslint.parser, globals: { ...globals.browser, ...globals.node } },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      // TypeScript 編譯器已理解型別用法與 Bun 全域物件；交給它判斷可避免 ESLint 將合法型別誤報成未使用。
      'no-undef': 'off',
      'no-unused-vars': 'off',
      // Hooks 順序與依賴漏填會直接造成病人切換時讀到過期閉包資料，兩項皆升級為 error 阻擋新問題。
      // 既有 21 檔 23 處 inline disable 由 eslint-ratchet-allowlist.js 與單元測試鎖定防止擴張。
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  {
    // 僅對 tsconfig.app.json 涵蓋的應用與 API 原始碼開啟型別感知解析，
    // 避免 scripts/、tests/ 與 Deno Edge Functions 因缺少對應 tsconfig 造成誤報或拖慢 CI。
    files: TYPE_AWARE_FILES,
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: ['./tsconfig.app.json'],
        tsconfigRootDir,
      },
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      // 漏掉 await/void/catch 的非同步呼叫容易吞掉寫入失敗（如照護紀錄未存成功卻無錯誤提示）。
      '@typescript-eslint/no-floating-promises': 'error',
      // 嚴格攔截所有 Promise 誤用（條件判斷、spread、callback 以及 JSX 事件屬性直接傳入 async 函式）。
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
  {
    // Flat config 後續區塊若再次定義 no-restricted-syntax 會覆蓋而非合併，未來新增規則時須集中維護於此陣列。
    files: UI_LAYER_FILES,
    rules: {
      'no-restricted-syntax': ['error', ...DIRECT_SUPABASE_FROM_SELECTORS],
    },
  },
  // 以下三個區塊為「緊縮棘輪」既有債權放行清單；只能隨修復移除，不可隨意擴張（由 tests/unit/eslintRatchet.test.ts 守門）。
  {
    files: FLOATING_PROMISES_ALLOWLIST,
    rules: {
      '@typescript-eslint/no-floating-promises': 'off',
    },
  },
  {
    // 既有 36 檔僅放寬 JSX 事件屬性（voidReturnAttribute），條件判斷／spread 等其他 Promise 誤用仍維持 error。
    files: MISUSED_PROMISES_ATTR_ALLOWLIST,
    rules: {
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
    },
  },
  {
    files: Object.keys(DIRECT_SUPABASE_FROM_ALLOWLIST),
    rules: {
      'no-restricted-syntax': 'off',
    },
  },
)
