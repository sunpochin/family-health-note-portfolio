/*
檔案用途：機械化守住 src/ 與 scripts/ 人工維護檔案開頭的繁體中文導覽註解（檔案用途）。
所在層：tests/unit 治理測試層。
主要關聯：AGENTS.md § 2、docs/agents/code-conventions.md。
*/
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '../..')

function collectTsFiles(baseDir: string, skipDirs: Set<string>, skipFiles: Set<string>): string[] {
  const results: string[] = []
  const visit = (absDir: string, relDir: string) => {
    for (const entry of readdirSync(absDir).sort()) {
      const absPath = join(absDir, entry)
      const relPath = relDir ? `${relDir}/${entry}` : entry
      if (statSync(absPath).isDirectory()) {
        if (skipDirs.has(relPath)) continue
        visit(absPath, relPath)
      } else if (/\.(ts|tsx)$/.test(entry)) {
        if (skipFiles.has(relPath)) continue
        results.push(relPath)
      }
    }
  }
  visit(join(root, baseDir), baseDir)
  return results
}

describe('file header convention gate', () => {
  test('every manually maintained file in src/ and scripts/ declares 檔案用途 in its top lines', () => {
    // 自動產生的型別檔與測試 fixture 不屬於人工維護模組，排除以免誤報。
    const files = [
      ...collectTsFiles('src', new Set(), new Set(['src/lib/database.types.ts'])),
      ...collectTsFiles('scripts', new Set(['scripts/fixtures']), new Set()),
    ]
    expect(files.length).toBeGreaterThan(400)

    const missing: string[] = []
    for (const relPath of files) {
      const topLines = readFileSync(join(root, relPath), 'utf8').split('\n').slice(0, 20).join('\n')
      if (!topLines.includes('檔案用途')) {
        missing.push(relPath)
      }
    }

    expect(missing).toEqual([])
  })
})
