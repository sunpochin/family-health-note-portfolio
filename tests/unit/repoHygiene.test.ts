/*
檔案用途：守住 Bun 套件管理與 --isolate 測試執行器衛生，防止 npm/yarn lockfile 或 vitest/jest 混入。
所在層：tests/unit 治理測試層。
主要關聯：package.json、.bun-version、AGENTS.md § 4。
*/
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '../..')

describe('repository package manager and test runner hygiene', () => {
  test('package.json pins bun packageManager matching .bun-version and runs test:unit with --isolate', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      packageManager?: string
      scripts?: Record<string, string>
    }
    const bunVersion = readFileSync(join(root, '.bun-version'), 'utf8').trim()

    expect(pkg.packageManager).toBe(`bun@${bunVersion}`)
    expect(pkg.scripts?.['test:unit']).toContain('--isolate')
    expect(pkg.scripts?.['test:coverage']).toContain('--isolate')
  })

  test('git index does not track foreign npm/yarn lockfiles or vitest/jest test imports', () => {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean)

    expect(tracked).not.toContain('package-lock.json')
    expect(tracked).not.toContain('yarn.lock')

    const unitTests = tracked.filter(p => p.startsWith('tests/unit/') && p.endsWith('.test.ts') && p !== 'tests/unit/repoHygiene.test.ts')
    const foreignImportOffenders: string[] = []
    for (const relPath of unitTests) {
      const content = readFileSync(join(root, relPath), 'utf8')
      if (/from\s+['"](?:vitest|@jest\/globals)['"]/.test(content)) {
        foreignImportOffenders.push(relPath)
      }
    }

    expect(foreignImportOffenders).toEqual([])
  })
})
