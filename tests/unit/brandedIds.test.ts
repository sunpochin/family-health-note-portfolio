/*
檔案用途：驗證 PatientId／UserId Branded Type 的執行期守門與編譯期負向型別斷言（issue #1458）。
所在層：tests/unit；同時覆蓋執行期解析行為與 tsc 編譯期對 @ts-expect-error 的實際檢查。
主要關聯：src/types/ids.ts、tests/unit/fixtures/brandedIdsTypeAssertions.ts。
*/
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { asPatientId, asUserId, parsePatientId, parseUserId } from '../../src/types/ids'

describe('branded PatientId / UserId runtime guards', () => {
  test('accepts non-empty trimmed identifiers with zero runtime transformation', () => {
    const raw = '11111111-1111-4111-8111-111111111111'
    expect(parsePatientId(raw)).toBe(raw)
    expect(asPatientId(raw)).toBe(raw)
    expect(parseUserId(raw)).toBe(raw)
    expect(asUserId(raw)).toBe(raw)
  })

  test('rejects empty, whitespace-padded, and non-string values', () => {
    for (const invalid of ['', '   ', ' patient-1', 'patient-1 ', null, undefined, 123, {}, []]) {
      expect(parsePatientId(invalid)).toBeNull()
      expect(parseUserId(invalid)).toBeNull()
    }
    expect(() => asPatientId('')).toThrow('Invalid PatientId')
    expect(() => asPatientId('  padded  ')).toThrow('Invalid PatientId')
    expect(() => asUserId('')).toThrow('Invalid UserId')
    expect(() => asUserId('\tuser\n')).toThrow('Invalid UserId')
  })
})

describe('branded PatientId / UserId compile-time type boundaries', () => {
  test('tsc rejects passing UserId or bare string to PatientId boundaries via @ts-expect-error fixture', () => {
    const repoRoot = resolve(import.meta.dir, '../..')
    const fixturePath = resolve(repoRoot, 'tests/unit/fixtures/brandedIdsTypeAssertions.ts')
    const tscBin = resolve(repoRoot, 'node_modules/.bin/tsc')
    const tempDir = mkdtempSync(join(tmpdir(), 'branded-ids-tsc-'))
    const tempConfig = join(tempDir, 'tsconfig.json')
    // 為什麼用暫存 tsconfig extends tsconfig.app.json：直接繼承專案實際編譯設定與嚴格度，
    // 並僅納入 fixture 與其依賴模組所需的全域宣告檔，避免 tsc 掃描整包不相關的 src/ UI 元件而於 CI 逾時。
    // 若未來 fixture 依賴新的全域宣告檔，tsc 會直接報 TS2304／TS2339，不會靜默誤過。
    writeFileSync(tempConfig, JSON.stringify({
      extends: resolve(repoRoot, 'tsconfig.app.json'),
      compilerOptions: {
        typeRoots: [resolve(repoRoot, 'node_modules/@types')],
      },
      include: [
        resolve(repoRoot, 'src/types/env.d.ts'),
        resolve(repoRoot, 'src/vite-env.d.ts'),
        resolve(repoRoot, 'src/lib/googleIdentity.ts'),
        fixturePath,
      ],
    }))
    try {
      const proc = Bun.spawnSync([tscBin, '--noEmit', '-p', tempConfig], {
        cwd: repoRoot,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const output = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim()
      expect(proc.exitCode, output).toBe(0)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }, 20_000)
})
