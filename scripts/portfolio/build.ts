/*
檔案用途：PORTFOLIO-01 產線的第一步——把私有 repo 依 allowlist 複製到本機輸出目錄，
套用替換規則後產生一份可供 portfolio:check 驗證的乾淨快照。純本機執行，絕不觸網、絕不 push。
所在層：scripts/portfolio，由 package.json 的 `portfolio:build` 呼叫。
主要關聯：docs/operations/portfolio-pipeline.md 第 3、4 節；allowlist.ts；
scripts/portfolio/README.public.md（公開版 README 原稿，人工撰寫）；
scripts/portfolio/replacements.local.json（私有、版控外，見 replacements.local.json.example）。
*/
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'

import {
  ALLOWLIST_DIRS,
  ALLOWLIST_FILES,
  ALLOWLIST_GLOB_SPEC_FILES,
  EXCLUDE_WITHIN_ALLOWLIST,
  KEPT_PACKAGE_JSON_SCRIPTS,
} from './allowlist'
// 為什麼沿用 checker 的文字判斷：副檔名白名單會漏掉 LICENSE 這類無副檔名文字檔，讓作者資料留在輸出。
import { isExcludedScanDir, isTextFile } from './checkLogic'
import { planTestPruning } from './testPruneLogic'

const REPO_ROOT = process.cwd()
const OUTPUT_DIR = join(REPO_ROOT, 'tmp', 'family-health-note-portfolio')
const REPLACEMENTS_PATH = join(REPO_ROOT, 'scripts', 'portfolio', 'replacements.local.json')
// 公開版 README 的原稿。為什麼是獨立的 Markdown 檔而不是寫死在這支腳本的字串裡：README 是面試官
// 打開公開 repo 第一眼看到的頁面，內容要能像一般文件那樣被審閱、diff 與修改；塞在 TypeScript 樣板
// 字串裡會讓每次改文案都變成改程式碼，反引號與 `${}` 還得逐一跳脫。它不在 allowlist 裡（公開 repo
// 只需要根目錄那份產生出來的 README.md），但會跟其他文字檔一起走 3.4 節的替換規則與 check 的禁字掃描。
const PUBLIC_README_SOURCE = join(REPO_ROOT, 'scripts', 'portfolio', 'README.public.md')

type ReplacementsConfig = {
  minEntries: number
  literalReplacements: Record<string, string>
}

// 為什麼一定要有這份私有設定才能 build：替換規則本身就是「哪些字串是真實個資」的清單，
// 沒有它，build 出來的東西就是原始資料原封不動地複製一份——這比明確報錯更危險，
// 所以設定缺失、格式錯誤或條目數不足時一律直接失敗，不當作「這次沒有東西要換」略過。
function loadReplacements(): ReplacementsConfig {
  if (!existsSync(REPLACEMENTS_PATH)) {
    console.error(`❌ PORTFOLIO BUILD FAILED: 找不到 ${relative(REPO_ROOT, REPLACEMENTS_PATH)}`)
    console.error('   請複製 scripts/portfolio/replacements.local.json.example 為 replacements.local.json，並填入真實的替換規則。')
    process.exit(1)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(REPLACEMENTS_PATH, 'utf8'))
  } catch (error) {
    console.error(`❌ PORTFOLIO BUILD FAILED: ${relative(REPO_ROOT, REPLACEMENTS_PATH)} 不是合法 JSON。`)
    console.error(`   ${(error as Error).message}`)
    process.exit(1)
  }

  const config = parsed as Partial<ReplacementsConfig>
  const literalReplacements = config.literalReplacements
  const minEntries = config.minEntries
  // 為什麼要求正整數：minEntries 是 0 或負數時，下面的 entryCount < minEntries 對空的
  // literalReplacements 永遠是 false，等於一份完全沒填替換規則的設定也會「通過」——
  // build 會靜默做零筆替換、把原始資料原封不動複製出去，比明確報錯更危險
  // （同一類邊界問題也出現在 checkLogic.ts 的 validateForbiddenConfig，見該檔案註解）。
  if (
    typeof minEntries !== 'number' ||
    !Number.isInteger(minEntries) ||
    minEntries <= 0 ||
    !literalReplacements ||
    typeof literalReplacements !== 'object'
  ) {
    console.error('❌ PORTFOLIO BUILD FAILED: replacements.local.json 缺少 literalReplacements 欄位，或 minEntries 不是正整數。')
    process.exit(1)
  }

  const entryCount = Object.keys(literalReplacements).length
  if (entryCount < minEntries) {
    console.error(`❌ PORTFOLIO BUILD FAILED: literalReplacements 只有 ${entryCount} 條，低於 minEntries=${minEntries}。`)
    console.error('   這通常代表範本被複製後沒有填入真實內容，直接視為設定不完整。')
    process.exit(1)
  }

  return { minEntries, literalReplacements: literalReplacements as Record<string, string> }
}

function listFilesRecursive(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...listFilesRecursive(fullPath))
    else files.push(fullPath)
  }
  return files
}

// 為什麼自動移除而不是只靠 allowlist.ts 的手動排除清單：這類「讀 supabase/migrations、import
// supabase/functions 或 scripts/」的測試每週都在增加，手動清單每次重新發布前都已經過期
// （2026-09 第二次發布時一次就多出 40 幾個），而且漏列的後果只是公開版測試紅燈、要人工逐一補。
// 判斷條件是「私有 repo 有、公開輸出沒有」（見 testPruneLogic.ts），不猜目錄名稱。
// 必須在所有 allowlist 檔案複製完之後、套用替換規則之前執行：前者才知道公開輸出最終有哪些檔案，
// 後者讓「某條替換只命中被移除的測試」照樣被判定為沒命中，而不是替已經不公開的檔案做白工。
function pruneTestsWithUnpublishedDependencies(): void {
  const testsDir = join(OUTPUT_DIR, 'tests', 'unit')
  if (!existsSync(testsDir)) return
  const files = new Map<string, string>()
  for (const path of listFilesRecursive(testsDir)) {
    if (!/\.tsx?$/.test(path)) continue
    files.set(relative(OUTPUT_DIR, path).split(sep).join('/'), readFileSync(path, 'utf8'))
  }
  const removed = planTestPruning(
    files,
    repoPath => existsSync(join(REPO_ROOT, repoPath)),
    repoPath => existsSync(join(OUTPUT_DIR, repoPath)),
  )
  for (const relPath of removed.keys()) rmSync(join(OUTPUT_DIR, relPath))
  if (removed.size === 0) return
  console.log(`→ 自動移除 ${removed.size} 個依賴未公開檔案的測試（私有 repo 仍完整執行它們）：`)
  for (const [relPath, reference] of removed) console.log(`   - ${relPath}（依賴 ${reference}）`)
}

// 有些程式碼把網域／字串包在 regex 常值裡（例如 /https:\/\/real-app\.vercel\.app\//），
// `.` 和 `/` 會被跳脫成 `\.`、`\/`——這時候純文字比對找不到，字面上根本是不同的字串。
// 所以每個 key 除了比對原始寫法，也要比對「跳脫過的」寫法，兩種都命中才算真的掃過。
function regexEscapedVariant(value: string): string {
  return value.replace(/[./]/g, '\\$&')
}

// 回傳每個 literalReplacements key 被實際套用的次數，讓呼叫端判斷有沒有「設定了但完全沒用到」的字串——
// 那通常代表範本沒改、或程式碼已經變了但設定忘記更新，兩種情況都不該悄悄放行。
export function applyReplacements(outputFiles: string[], literalReplacements: Record<string, string>): Map<string, number> {
  const matchCounts = new Map<string, number>(Object.keys(literalReplacements).map(key => [key, 0]))

  // 把每個 key 展開成「原始寫法」與「regex 跳脫寫法」兩筆，再一起由長到短排序。
  // 為什麼一定要長到短：例如 "demo.careapp.local" 是 "staging-demo.careapp.local" 的
  // 子字串，若先換短的，長字串裡的子字串會被提早吃掉，導致長字串本身永遠不會再命中——
  // 這正是 build.ts 自己的「設定了但完全沒命中」防呆會抓到的情境，但先排序可以避免這個假警報。
  const expandedEntries: { from: string; to: string; originalKey: string }[] = []
  for (const [from, to] of Object.entries(literalReplacements)) {
    expandedEntries.push({ from, to, originalKey: from })
    const escapedFrom = regexEscapedVariant(from)
    if (escapedFrom !== from) expandedEntries.push({ from: escapedFrom, to: regexEscapedVariant(to), originalKey: from })
  }
  expandedEntries.sort((a, b) => b.from.length - a.from.length)

  for (const filePath of outputFiles) {
    if (!isTextFile(filePath)) continue
    let content = readFileSync(filePath, 'utf8')
    let changed = false
    for (const { from, to, originalKey } of expandedEntries) {
      // 大小寫不敏感比對＋替換：真實案例是同一個 email 在不同測試檔案裡被打成不同大小寫
      // （形如 'real.person@example.com' vs 'Real.Person@example.com'；這支腳本本身會公開，
      // 註解裡不寫真實 email），原本大小寫敏感的 .includes()／
      // .split().join() 完全放過了後者，讓混合大小寫的真實 email 沒被換掉、也差點沒被
      // 禁字掃描攔下（見 checkLogic.ts findForbiddenHit 同一次修正）。這裡要保留原始大小寫
      // 的 `to` 值直接取代整段大小寫不同的命中內容，語意是「這個字串本身不該存在，不管
      // 打成什麼大小寫」，不是「盡量保留原大小寫」。
      const pattern = new RegExp(from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
      const occurrences = content.match(pattern)?.length ?? 0
      if (occurrences === 0) continue
      matchCounts.set(originalKey, (matchCounts.get(originalKey) ?? 0) + occurrences)
      // 用 replacer function 而不是直接把 `to` 傳給 replace()：字串型 replacement 裡的
      // `$&`／`$$`／$`／$' 會被 String.replace 當成特殊樣式展開（`$&` 會插回「原本命中的
      // 字串」本身），如果哪天 replacements.local.json 剛好填了含 `$` 的替換值，字面型 replace
      // 會把應該被隱藏的原始內容原封不動寫回輸出——sanitizer 自己造成洩漏，比沒替換到更糟。
      // Function replacer 的回傳值永遠當純文字插入，不會有這個問題（Codex PR #597 review finding）。
      content = content.replace(pattern, () => to)
      changed = true
    }
    if (changed) writeFileSync(filePath, content)
  }

  return matchCounts
}

// package.json 的 dependencies／devDependencies／overrides 原封不動保留，讓既有 bun.lock 仍然有效；
// 只砍掉指向 native app 建置與私有維運腳本（未進 allowlist）的 script 條目。
function writePrunedPackageJson(srcPath: string, destPath: string) {
  const pkg = JSON.parse(readFileSync(srcPath, 'utf8'))
  const prunedScripts: Record<string, string> = {}
  for (const key of KEPT_PACKAGE_JSON_SCRIPTS) {
    // 公開版的 `bun test` 一律補上 --isolate（跟 check.ts、portfolio-ci.yml 一致）：不帶的話公開版子集
    // 的 React hook harness mock 會跨檔外洩，nativeAuthFlow.test.ts 會無限重繪卡住（Codex review 在 PR #1011 抓到
    // 公開版 `bun run test:unit`／`test:coverage` 原樣複製私有版指令、繞過了這個修正）。
    if (pkg.scripts?.[key]) prunedScripts[key] = pkg.scripts[key].replace(/\bbun test(?! --isolate)/g, 'bun test --isolate')
  }
  pkg.scripts = prunedScripts
  writeFileSync(destPath, `${JSON.stringify(pkg, null, 2)}\n`)
}

// 公開版 README 直接複製人工撰寫的原稿；找不到原稿就直接失敗，而不是退回一份泛用樣板——
// 沒有 README 的公開 repo 比 build 失敗更糟（面試官看到的第一頁是空的），且靜默退回會讓
// 「原稿被誤刪／改名」這種錯誤一路溜到 push 之後才被發現。
// 必須在套用替換規則之前呼叫：README 要跟其他文字檔一樣經過 3.4 節的字面替換，再被 check 掃一次禁字，
// 讓原稿裡萬一寫進真實網域／email 也走同一條防線，而不是因為「最後才寫入」而繞過掃描。
function copyPublicReadme(destPath: string) {
  if (!existsSync(PUBLIC_README_SOURCE)) {
    console.error(`❌ PORTFOLIO BUILD FAILED: 找不到公開版 README 原稿 ${relative(REPO_ROOT, PUBLIC_README_SOURCE)}`)
    process.exit(1)
  }
  cpSync(PUBLIC_README_SOURCE, destPath)
}

function writeGeneratedGitignore(destPath: string) {
  writeFileSync(
    destPath,
    'node_modules\ndist\n.venv\n__pycache__/\n.pytest_cache/\n.mypy_cache/\n.ruff_cache/\n*.egg-info/\n.env\n.env.local\n.DS_Store\n/test-results/\n/playwright-report/\n',
  )
}

// 已知的 gitleaks 誤判：tests/unit/bloodPressureMeasurementSession.test.ts 裡的測試假資料
// sessionKey（日期＋場次＋假病患 id 組成的字串）熵值剛好高到被 generic-api-key 規則標記，
// 不是任何形式的真實密鑰。這裡用固定路徑／行號的 fingerprint（--no-git 模式格式，不含 commit
// hash——commit hash 要到 release.ts 建立新歷史時才會產生，無法在這裡預先算出，所以下面的
// portfolio-ci.yml 特意也改用同樣的 --no-git 模式掃描，才能吃到同一份 .gitleaksignore）。
// 路徑寫死用 /repo/ 開頭：check.ts 與 portfolio-ci.yml 的 docker 指令都用 `-v ...:/repo` 掛載、
// `--source /repo`（絕對路徑），gitleaks 的 Fingerprint 會直接印出這個絕對路徑，不是相對路徑
// （實測驗證過：曾經用相對路徑寫這份清單，結果比對不到，掃描依然回報找到 1 筆洩漏）。
function writeGeneratedGitleaksIgnore(destPath: string) {
  writeFileSync(
    destPath,
    '# gitleaks 誤判白名單（--no-git 模式的 path:rule:line fingerprint，不含 commit hash）：\n' +
      '# 下面這筆是測試假資料（日期＋場次＋假病患 id），熵值恰好觸發 generic-api-key 規則，不是真實密鑰。\n' +
      '# 路徑用 /repo/ 開頭：對應 docker run -v ...:/repo --source /repo（見 check.ts、portfolio-ci.yml）。\n' +
      '/repo/tests/unit/bloodPressureMeasurementSession.test.ts:generic-api-key:79\n',
  )
}

function writeGeneratedCiWorkflow(destPath: string) {
  mkdirSync(dirname(destPath), { recursive: true })
  const content = `# 公開作品集的精簡 CI：只做 lint／typecheck／test／build／gitleaks，不含任何身分掃描。
# 為什麼不掃身分字串：禁字清單本身就是要隱藏的識別資訊，放進公開 repo 的 CI 等於直接公布；
# 身分掃描永遠只留在私有側的 portfolio:check（見 docs/operations/portfolio-pipeline.md 3.3、5.5 節）。
# gitleaks 特意用 --no-git（掃工作目錄，不掃 git 歷史）而不是官方 gitleaks-action：
# --no-git 的 fingerprint 只跟檔案路徑／行號有關、不含 commit hash，才能跟 repo 根目錄的
# .gitleaksignore（build.ts 產生）用同一份格式對得上，不受每次 push 產生新 commit hash 影響。
name: portfolio-ci
on: [push, pull_request]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # 為什麼另外安裝 Node：bun run 的 CLI shebang 仍可能呼叫 Node，不能依賴 runner 預裝版本。
      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6
        with:
          node-version-file: .node-version
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version-file: .bun-version
      - run: bun run check:runtime
      - run: bun install --frozen-lockfile
      - run: bun run lint
      - run: npx tsc --noEmit
      - run: bun test --isolate tests/unit
      - run: bun run build
      - run: docker run --rm -v "\${{ github.workspace }}:/repo" ghcr.io/gitleaks/gitleaks:v8.30.0 detect --source /repo --no-git
  python-ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: astral-sh/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951 # v10.4.2
        with:
          python-version: '3.13'
          enable-cache: true
      - name: Verify ai-eval offline safety & TypeScript parity
        working-directory: ai-eval
        run: |
          uv sync --frozen
          uv run ruff check .
          uv run mypy src tests
          uv run pytest -v
          uv run family-health-note-eval --format markdown
      - name: Verify python-sidecar FastAPI & OpenAPI parity
        working-directory: python-sidecar
        run: |
          uv sync --frozen
          uv run ruff check .
          uv run mypy src tests
          uv run pytest -v
          uv run family-health-note-voice-openapi --check
`
  writeFileSync(destPath, content)
}

function main() {
  const { literalReplacements } = loadReplacements()

  rmSync(OUTPUT_DIR, { recursive: true, force: true })
  mkdirSync(OUTPUT_DIR, { recursive: true })

  for (const dir of ALLOWLIST_DIRS) {
    const srcDir = join(REPO_ROOT, dir)
    if (!existsSync(srcDir)) continue
    // 為什麼在複製階段就過濾 .venv／__pycache__：避免私有開發環境產生的虛擬環境或快取一併複製進輸出目錄。
    cpSync(srcDir, join(OUTPUT_DIR, dir), {
      recursive: true,
      filter: src => !isExcludedScanDir(basename(src)),
    })
  }
  for (const excluded of EXCLUDE_WITHIN_ALLOWLIST) {
    const target = join(OUTPUT_DIR, excluded)
    if (existsSync(target)) rmSync(target)
  }
  // 若 EXCLUDE_WITHIN_ALLOWLIST 把子目錄清空（例如 ai-eval/docs），移除空目錄以免公開快照殘留空資料夾。
  const aiEvalDocsDir = join(OUTPUT_DIR, 'ai-eval', 'docs')
  if (existsSync(aiEvalDocsDir) && readdirSync(aiEvalDocsDir).length === 0) rmSync(aiEvalDocsDir, { recursive: true })
  for (const file of [...ALLOWLIST_FILES, ...ALLOWLIST_GLOB_SPEC_FILES]) {
    const srcPath = join(REPO_ROOT, file)
    if (!existsSync(srcPath)) continue
    if (file === 'package.json') {
      writePrunedPackageJson(srcPath, join(OUTPUT_DIR, file))
      continue
    }
    mkdirSync(dirname(join(OUTPUT_DIR, file)), { recursive: true })
    cpSync(srcPath, join(OUTPUT_DIR, file))
  }

  pruneTestsWithUnpublishedDependencies()
  copyPublicReadme(join(OUTPUT_DIR, 'README.md'))

  const outputFiles = listFilesRecursive(OUTPUT_DIR).filter(path => statSync(path).isFile())
  const matchCounts = applyReplacements(outputFiles, literalReplacements)
  const unused = [...matchCounts.entries()].filter(([, count]) => count === 0).map(([key]) => key)
  if (unused.length > 0) {
    console.error(`❌ PORTFOLIO BUILD FAILED: ${unused.length} 條 literalReplacements 完全沒有在輸出內容中命中：`)
    for (const key of unused) console.error(`   - (${key.length} chars, 不印出真實內容)`)
    console.error('   這通常代表範本沒改、或程式碼已經變了但設定忘記更新，兩種都需要人工確認，不應該悄悄通過。')
    process.exit(1)
  }

  writeGeneratedGitignore(join(OUTPUT_DIR, '.gitignore'))
  writeGeneratedGitleaksIgnore(join(OUTPUT_DIR, '.gitleaksignore'))
  writeGeneratedCiWorkflow(join(OUTPUT_DIR, '.github', 'workflows', 'portfolio-ci.yml'))

  if (existsSync(join(OUTPUT_DIR, '.git'))) {
    console.error('❌ PORTFOLIO BUILD FAILED: 輸出目錄不應該有 .git（不得繼承私有 repo 的歷史）。')
    process.exit(1)
  }

  console.log(`✅ portfolio:build 完成：${outputFiles.length} 個檔案已複製到 ${relative(REPO_ROOT, OUTPUT_DIR)}`)
  console.log('   下一步：bun run portfolio:check')
}

// 為什麼只在直接執行時建置：測試需要呼叫真正的替換流程，但匯入模組不能順便清掉或重建作品集輸出。
if (import.meta.main) main()
