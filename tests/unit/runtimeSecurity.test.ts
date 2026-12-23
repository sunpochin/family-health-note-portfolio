/*
檔案用途：確保安全版本檢查不會放過舊 patch、錯誤 major 或預發行版。
所在層：tests/unit；只用合成版本字串，不觸網或執行漏洞 payload。
主要關聯：scripts/runtimeSecurity.ts、scripts/check-runtime.ts。
*/
import { describe, expect, test } from 'bun:test'
import { hasSecurityPatch } from '../../scripts/runtimeSecurity'

describe('October 2026 runtime security releases', () => {
  test.each(['22.23.4', '24.22.1', '26.12.1', 'v24.22.1', '24.22.2', '24.23.0'])('accepts patched Node %s', version => {
    expect(hasSecurityPatch('node', version)).toBe(true)
  })
  test.each(['22.23.3', '24.22.0', '26.12.0', '26.8.1', '20.99.99', '25.99.99', '27.0.0', '24.22.1-rc.1', '24.22', '', 'unknown', '24.22.1extra'])('rejects unverified Node %s', version => {
    expect(hasSecurityPatch('node', version)).toBe(false)
  })
  test.each(['1.4.4', '1.4.5', '1.5.0'])('accepts patched Bun %s', version => {
    expect(hasSecurityPatch('bun', version)).toBe(true)
  })
  test.each(['1.4.2', '1.4.3', '1.3.99', '1.4.4-canary.1', '2.0.0', '', '1.4.4\n'])('rejects unverified Bun %s', version => {
    expect(hasSecurityPatch('bun', version)).toBe(false)
  })
})
