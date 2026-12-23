/*
檔案用途：判斷執行環境是否包含 2026-10 的已確認安全修補。
所在層：scripts；純版本判斷，不讀取秘密、不發出網路請求。
主要關聯：check-runtime.ts、.node-version、.bun-version、tests/unit/runtimeSecurity.test.ts。
*/
export const MINIMUM_BUN_VERSION = '1.4.4'
export const MINIMUM_NODE_VERSIONS: Readonly<Record<number, string>> = {
  22: '22.23.4',
  24: '24.22.1',
  26: '26.12.1',
}

function parseVersion(value: string): number[] | null {
  // 為什麼不使用 parseInt：它會把 rc／canary／不完整版本誤當穩定修補版；未知格式必須拒絕。
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value)
  if (!match || match[0] !== value) return null
  const parts = match.slice(1).map(Number)
  return parts.every(Number.isSafeInteger) ? parts : null
}

function atLeast(actual: number[], minimum: number[]): boolean {
  for (let i = 0; i < 3; i++) {
    if (actual[i] !== minimum[i]) return actual[i] > minimum[i]
  }
  return true
}

export function hasSecurityPatch(runtime: 'node' | 'bun', version: string): boolean {
  const actual = parseVersion(version)
  if (!actual) return false
  // 為什麼逐 release line 比較：26.8.1 雖然數字比 24.22.1 大，仍沒有這次 Brotli 修補。
  // 未列出的新 major 也不自動背書，須先確認官方公告與專案相容性。
  const minimum = runtime === 'node'
    ? MINIMUM_NODE_VERSIONS[actual[0]]
    : actual[0] === 1 ? MINIMUM_BUN_VERSION : undefined
  return minimum !== undefined && atLeast(actual, parseVersion(minimum)!)
}
