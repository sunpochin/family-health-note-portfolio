/*
檔案用途：讓真 CLI fixture 使用現有四個 QA sockets，保留 production 的 canonical mutex 演算法。
所在層：tests/unit/helpers；只選合成 repo 路徑，不提供 runtime port override。
主要關聯：missionControlCloudCli.test.ts、missionControlLifecycle.test.ts、store.ts、Issue #1373。
*/
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'

export async function qaRepository(temp: string, name: string) {
  const canonical = await realpath(temp)
  let index = 0, root: string
  // 與既有 lifecycle fixture 相同：選路徑使真 mutex 落在固定 QA socket，不改 lock／policy。
  do { root = join(canonical, name + index++) } while (49152 + createHash('sha256').update(join(root, '.git/mission-control')).digest().readUInt16BE(0) % 16384 !== 62074)
  return root
}
