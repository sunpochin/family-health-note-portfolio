/*
檔案用途：提供假的私有 Git metadata 布局給 lifecycle／publisher 單元測試。
所在層：tests/unit/helpers；真實 Git 與 OS 隔離另由整合案例驗證。
主要關聯：missionControl.test.ts、missionControlPublish.test.ts、missionControlWorktree.test.ts。
*/
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function syntheticWorktree(container: string) {
  await mkdir(container, { recursive: true })
  const root = await realpath(container), workspace = join(root, 'checkout'), common = join(root, 'repository/.git'), git = join(common, 'worktrees/checkout')
  await mkdir(workspace, { recursive: true })
  await mkdir(git, { recursive: true })
  await mkdir(join(common, 'objects/info'), { recursive: true })
  await writeFile(join(common, 'config'), '')
  await writeFile(join(workspace, '.git'), `gitdir: ${git}\n`)
  await writeFile(join(git, 'commondir'), '../..\n')
  await writeFile(join(git, 'gitdir'), join(workspace, '.git') + '\n')
  return workspace
}
