/*
檔案用途：以緊縮棘輪鎖住 ESLint 型別級非同步規則、react-hooks/exhaustive-deps inline disable 與 UI 層裸 supabase.from(...) 邊界，防止既有清單膨脹或被繞過。
所在層：tests/unit 治理與靜態護欄測試層。
主要關聯：eslint.config.js、eslint-ratchet-allowlist.js、docs/agents/code-conventions.md。
*/
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ESLint } from 'eslint'
import ts from 'typescript'
import {
  DIRECT_SUPABASE_FROM_ALLOWLIST,
  EXHAUSTIVE_DEPS_DISABLE_ALLOWLIST,
  FLOATING_PROMISES_ALLOWLIST,
  MISUSED_PROMISES_ATTR_ALLOWLIST,
} from '../../eslint-ratchet-allowlist.js'

const root = join(import.meta.dir, '../..')

// 初始基準上限：即使有人同時改動 allowlist，也必須在本檔明確解釋並通過人工審查才能放寬。
const BASELINE_CEILINGS = {
  floatingPromisesFiles: 9,
  misusedPromisesAttrFiles: 36,
  exhaustiveDepsDisableFiles: 21,
  exhaustiveDepsDisableCount: 23,
  directSupabaseFromFiles: 18,
  directSupabaseFromCalls: 43,
}

const GUARDED_RULES = [
  'react-hooks/exhaustive-deps',
  '@typescript-eslint/no-floating-promises',
  '@typescript-eslint/no-misused-promises',
  'no-restricted-syntax',
]

function collectFiles(baseDir: string, extPattern: RegExp): string[] {
  const absBase = join(root, baseDir)
  if (!existsSync(absBase)) return []
  const out: string[] = []
  const visit = (absDir: string, relDir: string) => {
    for (const entry of readdirSync(absDir).sort()) {
      const absPath = join(absDir, entry)
      const relPath = `${relDir}/${entry}`
      if (statSync(absPath).isDirectory()) {
        if (entry === 'node_modules' || entry === 'dist') continue
        visit(absPath, relPath)
      } else if (extPattern.test(entry)) {
        out.push(relPath)
      }
    }
  }
  visit(absBase, baseDir)
  return out
}

function isUiLayerFile(relPath: string): boolean {
  return (
    relPath.startsWith('src/components/')
    || /^src\/features\/[^/]+\/(components|pages)\//.test(relPath)
  )
}

function assertSortedUniqueExisting(list: string[], label: string): void {
  const sorted = [...list].sort()
  expect(list, `${label} must stay sorted`).toEqual(sorted)
  expect(new Set(list).size, `${label} must not contain duplicates`).toBe(list.length)
  for (const relPath of list) {
    expect(existsSync(join(root, relPath)), `${label} entry missing on disk: ${relPath}`).toBe(true)
  }
}

function countDirectSupabaseFrom(relPath: string, source: string): number {
  const kind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, kind)
  let count = 0
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      // PropertyAccessExpression 同時涵蓋 supabase.from(...) 與 supabase?.from(...)；
      // ElementAccessExpression 涵蓋 supabase['from'](...) 與 supabase?.['from'](...)。
      const isDotFrom = ts.isPropertyAccessExpression(callee)
        && ts.isIdentifier(callee.expression)
        && callee.expression.text === 'supabase'
        && callee.name.text === 'from'
      const isBracketFrom = ts.isElementAccessExpression(callee)
        && ts.isIdentifier(callee.expression)
        && callee.expression.text === 'supabase'
        && ts.isStringLiteralLike(callee.argumentExpression)
        && callee.argumentExpression.text === 'from'
      if (isDotFrom || isBracketFrom) {
        count += 1
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return count
}

function scanEslintDisableDirectives(source: string): {
  exhaustiveDepsCount: number
  forbiddenDisables: string[]
} {
  let exhaustiveDepsCount = 0
  const forbiddenDisables: string[] = []
  // 僅匹配實際註解起始符號（// ... 或 /* ... */），避免把 URL（如 https://）誤判為註解起始，也能抓到緊貼程式碼的 //eslint-disable。
  const directiveRegex = /(?:^|[^:])(?:\/\/|\/\*)\s*eslint-disable(?:-next-line|-line)?\b([^\n*]*)/gm
  for (const match of source.matchAll(directiveRegex)) {
    const rawRules = (match[1] ?? '').split('--')[0].trim()
    if (!rawRules) {
      forbiddenDisables.push('bare eslint-disable (disables all rules)')
      continue
    }
    const rules = rawRules.split(',').map(part => part.trim()).filter(Boolean)
    for (const rule of rules) {
      if (rule === 'react-hooks/exhaustive-deps') {
        exhaustiveDepsCount += 1
      } else if (
        rule === '@typescript-eslint/no-floating-promises'
        || rule === '@typescript-eslint/no-misused-promises'
        || rule === 'no-restricted-syntax'
      ) {
        forbiddenDisables.push(rule)
      }
    }
  }
  return { exhaustiveDepsCount, forbiddenDisables }
}

function getRuleSeverity(ruleConfig: unknown): number {
  if (typeof ruleConfig === 'number') return ruleConfig
  if (Array.isArray(ruleConfig)) return getRuleSeverity(ruleConfig[0])
  return 0
}

describe('ESLint AST / type-aware guardrail ratchets', () => {
  test('allowlists stay sorted, unique, existing on disk, and within baseline ceilings', () => {
    assertSortedUniqueExisting(FLOATING_PROMISES_ALLOWLIST, 'FLOATING_PROMISES_ALLOWLIST')
    assertSortedUniqueExisting(MISUSED_PROMISES_ATTR_ALLOWLIST, 'MISUSED_PROMISES_ATTR_ALLOWLIST')

    const exhaustiveKeys = Object.keys(EXHAUSTIVE_DEPS_DISABLE_ALLOWLIST)
    assertSortedUniqueExisting(exhaustiveKeys, 'EXHAUSTIVE_DEPS_DISABLE_ALLOWLIST')
    const exhaustiveTotal = Object.values(EXHAUSTIVE_DEPS_DISABLE_ALLOWLIST).reduce((a, b) => a + b, 0)

    const supabaseKeys = Object.keys(DIRECT_SUPABASE_FROM_ALLOWLIST)
    assertSortedUniqueExisting(supabaseKeys, 'DIRECT_SUPABASE_FROM_ALLOWLIST')
    const supabaseTotal = Object.values(DIRECT_SUPABASE_FROM_ALLOWLIST).reduce((a, b) => a + b, 0)

    expect(FLOATING_PROMISES_ALLOWLIST.length).toBeLessThanOrEqual(BASELINE_CEILINGS.floatingPromisesFiles)
    expect(MISUSED_PROMISES_ATTR_ALLOWLIST.length).toBeLessThanOrEqual(BASELINE_CEILINGS.misusedPromisesAttrFiles)
    expect(exhaustiveKeys.length).toBeLessThanOrEqual(BASELINE_CEILINGS.exhaustiveDepsDisableFiles)
    expect(exhaustiveTotal).toBeLessThanOrEqual(BASELINE_CEILINGS.exhaustiveDepsDisableCount)
    expect(supabaseKeys.length).toBeLessThanOrEqual(BASELINE_CEILINGS.directSupabaseFromFiles)
    expect(supabaseTotal).toBeLessThanOrEqual(BASELINE_CEILINGS.directSupabaseFromCalls)
  })

  test('eslint.config.js resolves expected error severities for guarded rules and allowlists', async () => {
    const eslint = new ESLint({ cwd: root })

    const normalUiConfig = await eslint.calculateConfigForFile('src/components/NewGuardrailProbe.tsx')
    expect(getRuleSeverity(normalUiConfig.rules?.['react-hooks/exhaustive-deps'])).toBe(2)
    expect(getRuleSeverity(normalUiConfig.rules?.['@typescript-eslint/no-floating-promises'])).toBe(2)
    expect(normalUiConfig.rules?.['@typescript-eslint/no-misused-promises']).toEqual([2])
    expect(getRuleSeverity(normalUiConfig.rules?.['no-restricted-syntax'])).toBe(2)

    const featurePageConfig = await eslint.calculateConfigForFile('src/features/vitals/pages/NewPageProbe.tsx')
    expect(getRuleSeverity(featurePageConfig.rules?.['no-restricted-syntax'])).toBe(2)

    const featureComponentConfig = await eslint.calculateConfigForFile('src/features/vitals/components/NewComponentProbe.tsx')
    expect(getRuleSeverity(featureComponentConfig.rules?.['no-restricted-syntax'])).toBe(2)

    const libConfig = await eslint.calculateConfigForFile('src/lib/newDataLayerProbe.ts')
    expect(getRuleSeverity(libConfig.rules?.['@typescript-eslint/no-floating-promises'])).toBe(2)
    expect(getRuleSeverity(libConfig.rules?.['no-restricted-syntax'])).toBe(0)

    const apiConfig = await eslint.calculateConfigForFile('api/newEndpointProbe.ts')
    expect(getRuleSeverity(apiConfig.rules?.['@typescript-eslint/no-floating-promises'])).toBe(2)

    // 既有 misused-promises 放行檔只允許放寬 checksVoidReturn.attributes，其餘誤用仍維持 error。
    const misusedAllowlistedConfig = await eslint.calculateConfigForFile(MISUSED_PROMISES_ATTR_ALLOWLIST[0])
    expect(misusedAllowlistedConfig.rules?.['@typescript-eslint/no-misused-promises']).toEqual([
      2,
      { checksVoidReturn: { attributes: false } },
    ])

    const floatingAllowlistedConfig = await eslint.calculateConfigForFile(FLOATING_PROMISES_ALLOWLIST[0])
    expect(getRuleSeverity(floatingAllowlistedConfig.rules?.['@typescript-eslint/no-floating-promises'])).toBe(0)

    // 非 app 檔案（tests/）不套用 tsconfig.app.json 型別感知解析，但仍維持 exhaustive-deps 為 error。
    const testConfig = await eslint.calculateConfigForFile('tests/unit/newTestProbe.ts')
    expect(getRuleSeverity(testConfig.rules?.['react-hooks/exhaustive-deps'])).toBe(2)
    expect(getRuleSeverity(testConfig.rules?.['@typescript-eslint/no-floating-promises'])).toBe(0)
  })

  test('direct supabase.from(...) calls in UI layers match the shrinking allowlist exactly', () => {
    const uiFiles = collectFiles('src', /\.(ts|tsx)$/).filter(isUiLayerFile)
    const actualCounts: Record<string, number> = {}
    for (const relPath of uiFiles) {
      const source = readFileSync(join(root, relPath), 'utf8')
      const count = countDirectSupabaseFrom(relPath, source)
      if (count > 0) {
        actualCounts[relPath] = count
      }
    }
    expect(actualCounts).toEqual(DIRECT_SUPABASE_FROM_ALLOWLIST)
  })

  test('eslint-disable directives do not expand exhaustive-deps debt or bypass guarded rules', () => {
    const scanDirs = ['src', 'scripts', 'tests', 'packages', 'api', 'supabase']
    const actualExhaustive: Record<string, number> = {}
    const forbiddenHits: string[] = []

    for (const dir of scanDirs) {
      for (const relPath of collectFiles(dir, /\.(ts|tsx)$/)) {
        if (relPath === 'tests/unit/eslintRatchet.test.ts') continue
        const source = readFileSync(join(root, relPath), 'utf8')
        const { exhaustiveDepsCount, forbiddenDisables } = scanEslintDisableDirectives(source)
        if (exhaustiveDepsCount > 0) {
          actualExhaustive[relPath] = exhaustiveDepsCount
        }
        for (const hit of forbiddenDisables) {
          forbiddenHits.push(`${relPath}: ${hit}`)
        }
      }
    }

    expect(actualExhaustive).toEqual(EXHAUSTIVE_DEPS_DISABLE_ALLOWLIST)
    expect(forbiddenHits, `Forbidden disables targeting ${GUARDED_RULES.join(', ')}`).toEqual([])
  })

  test('ESLint catches direct supabase.from variants and exhaustive-deps as errors on synthetic probes', async () => {
    // 合成探針只測非型別感知規則（以 parserOptions.project: null 覆寫避免整個 tsconfig 重編），維持單元測試毫秒級速度。
    const eslint = new ESLint({
      cwd: root,
      overrideConfig: [
        {
          files: ['src/**/*.{ts,tsx}'],
          languageOptions: { parserOptions: { project: null } },
          rules: {
            '@typescript-eslint/no-floating-promises': 'off',
            '@typescript-eslint/no-misused-promises': 'off',
          },
        },
      ],
    })

    const uiProbe = `
      import { supabase } from '../lib/supabase'
      export function run(id: string) {
        void supabase.from('blood_pressure_records').select('id').eq('patient_id', id)
        void supabase?.from('blood_pressure_records').select('id').eq('patient_id', id)
        void supabase['from']('blood_pressure_records').select('id').eq('patient_id', id)
        return supabase.storage.from('photos').getPublicUrl('a.png')
      }
    `
    const [uiResult] = await eslint.lintText(uiProbe, { filePath: 'src/components/SyntheticProbe.tsx' })
    const restrictedErrors = uiResult.messages.filter(m => m.ruleId === 'no-restricted-syntax' && m.severity === 2)
    expect(restrictedErrors.length).toBe(3)

    const [libResult] = await eslint.lintText(uiProbe, { filePath: 'src/lib/SyntheticProbe.ts' })
    expect(libResult.messages.filter(m => m.ruleId === 'no-restricted-syntax').length).toBe(0)

    const hookProbe = `
      import { useEffect } from 'react'
      export function Probe({ patientId }: { patientId: string }) {
        useEffect(() => {
          console.log(patientId)
        }, [])
        return null
      }
    `
    const [hookResult] = await eslint.lintText(hookProbe, { filePath: 'tests/unit/SyntheticHookProbe.tsx' })
    const depsErrors = hookResult.messages.filter(m => m.ruleId === 'react-hooks/exhaustive-deps' && m.severity === 2)
    expect(depsErrors.length).toBe(1)
  })
})
