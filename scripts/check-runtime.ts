/*
檔案用途：在 CI／Vercel 建置前確認真正執行的 Node 與 Bun 已包含安全修補。
所在層：scripts；供 package.json 的 check:runtime 與工程師本機檢查使用。
主要關聯：runtimeSecurity.ts、.node-version、.bun-version、docs/operations/runtime-security-2026-10.md。
*/
import { spawnSync } from 'node:child_process'
import { hasSecurityPatch, MINIMUM_BUN_VERSION, MINIMUM_NODE_VERSIONS } from './runtimeSecurity'

// 為什麼另查 PATH 裡的 Node：Bun 的 process.versions.node 是相容性版本，不能證明 tsc／vite 的執行器已修補。
const node = spawnSync('node', ['-p', "process.versions.bun ? '' : process.versions.node"], {
  encoding: 'utf8',
  timeout: 5_000,
})
const nodeVersion = node.status === 0 && !node.error ? node.stdout.trim() : ''
const bunVersion = process.versions.bun ?? ''
const problems: string[] = []
if (!hasSecurityPatch('node', nodeVersion)) {
  problems.push(`Node ${nodeVersion || '(unavailable)'}: install ${Object.values(MINIMUM_NODE_VERSIONS).join(' / ')} or a later patch in the same release line; use .node-version for this project.`)
}
if (!hasSecurityPatch('bun', bunVersion)) {
  problems.push(`Bun ${bunVersion || '(unavailable)'}: install >= ${MINIMUM_BUN_VERSION} (see .bun-version).`)
}
if (problems.length) {
  console.error(`Runtime security check failed:\n${problems.join('\n')}`)
  process.exitCode = 1
} else {
  console.log(`Runtime security check passed: Node ${nodeVersion}, Bun ${bunVersion}.`)
}
