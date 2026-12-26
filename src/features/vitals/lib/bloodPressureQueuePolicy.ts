/*
檔案用途：血壓離線佇列協調器的型別契約、跨分頁 Web Locks 補送鎖、拒絕原因轉移、連不到伺服器計時與同帳號重掛載世代追蹤。
所在層：src/features/vitals/lib；純策略與執行期輔助層，不含 React state，供 useBloodPressureQueueCoordinator 組合使用。
主要關聯：useBloodPressureQueueCoordinator、lib/bloodPressurePendingQueue、lib/dataErrors、pages/InputPage.utils。
*/
import { isPermissionError } from '../../../lib/dataErrors'
import type { LocalizedText } from '../../../lib/i18n'
import {
  readAllPendingBloodPressureRecords,
  readPendingBloodPressureRecords,
  type PendingBloodPressureFlushResult,
  type PendingBloodPressureRecord,
} from '../../../lib/bloodPressurePendingQueue'
import type { PatientId } from '../../../types/ids'
import type { LimitBlockedReading } from '../components/BpLimitBlockedNotice'
import type { FamilyDeliveryState } from '../components/BpSaveNotices'
import { queuedRejectionText } from '../pages/InputPage.utils'

// 手機自認有網路、補送卻一直暫時性失敗多久之後，改說「有網路但連不到伺服器」（issue #1125）。
// 太短會把收訊差的電梯口誤判成被擋；兩分鐘大約是退避排程的第三次嘗試（立即、30 秒、再 2 分鐘），
// 已經不是一兩次偶發的掉線。
export const PENDING_UNREACHABLE_AFTER_MS = 2 * 60_000

// 一旦連續兩次失敗之間隔了這麼久（例如 App 在背景好幾小時、這段期間沒有任何嘗試），中間的狀況不明，重新計時；
// 否則醒來後第一次偶發失敗就會被算成「已經連不到好幾小時」。比最長退避（10 分鐘）長，持續被擋時不會被誤重置。
const PENDING_UNREACHABLE_GAP_RESET_MS = 15 * 60_000

// 跨分頁的補送鎖名稱（Web Locks API）。兩個分頁各自讀到 notified: false 就會對同一筆各送一次通知請求：
// 伺服器帳本（ADR-007）會去重，家人不會收到兩則，但每個分頁都會短暫顯示「正在同步」、多打一倍請求（issue #1138）。
const FLUSH_LOCK_NAME = 'family-health-note.pending-blood-pressure.flush'

export const NO_RECORDS: PendingBloodPressureRecord[] = []
export const EMPTY_REJECTIONS: Record<string, PendingRejection> = {}

// 以 module 層追蹤目前「尚未登出也未換人」的帳號世代：refreshIdentity() 暫時卸載殼層 provider 時
// owner 與 epoch 都不變，已寫入並移出佇列的通知失敗必須保留給重掛載後的同帳號協調器；
// 一旦切換帳號（含 A→B→A）或 clearSessionPhiStorage() 觸發，舊通知結果一律丟棄。
let activeBpQueueOwner = ''
let activeBpQueueOwnerEpoch = 0
const activeNotifyProblemListeners = new Map<string, Set<(patientId: string) => void>>()

export function syncActiveBpQueueOwner(enabled: boolean, owner: string): void {
  if (enabled && activeBpQueueOwner !== owner) {
    // 只有真正換成另一個已登入帳號時才推進 epoch；同帳號因 refreshIdentity() 暫時卸載重掛載時保持不變。
    activeBpQueueOwner = owner
    activeBpQueueOwnerEpoch += 1
  }
}

export function getActiveBpQueueOwnerEpoch(): number {
  return activeBpQueueOwnerEpoch
}

export function isActiveBpQueueOwnerSession(owner: string, epoch: number): boolean {
  return activeBpQueueOwner === owner && activeBpQueueOwnerEpoch === epoch
}

export function subscribeActiveOwnerNotifyProblems(
  owner: string,
  listener: (patientId: string) => void,
): () => void {
  let listeners = activeNotifyProblemListeners.get(owner)
  if (!listeners) {
    listeners = new Set()
    activeNotifyProblemListeners.set(owner, listeners)
  }
  listeners.add(listener)
  return () => {
    listeners?.delete(listener)
    if (listeners && listeners.size === 0) activeNotifyProblemListeners.delete(owner)
  }
}

export function notifyActiveOwnerListeners(owner: string, patientId: string): void {
  const listeners = activeNotifyProblemListeners.get(owner)
  if (!listeners) return
  for (const listener of [...listeners]) {
    try {
      listener(patientId)
    } catch {
      // 單一監聽器失敗不得阻擋其他同帳號實例接收點名提示。
    }
  }
}

export function createDrainAbortedError(): Error & { code: string; status: number } {
  return Object.assign(new Error('AbortError: blood pressure queue drain aborted'), { name: 'AbortError', code: '', status: 0 })
}

/** 瀏覽器分頁在前景嗎；沒有 document（原生殼以外的測試環境）當成在前景。 */
export function isDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

/**
 * 這個帳號的待送清單：畫面上這位直接讀她自己的桶，其他人才靠列舉。localStorage.key 不可用（舊 WebView、受限的儲存替身）時
 * 列舉會落空，眼前這位的待送清單不能因此消失（與共用佇列 flushAll 的 remaining 同一個理由）。
 */
export function readQueueRecords(enabled: boolean, owner: string, patientId: PatientId | undefined): PendingBloodPressureRecord[] {
  if (!enabled) return NO_RECORDS
  // 尚未選定照護對象時略過單一病人桶讀取，僅列舉帳號內其他對象的待送項目（#1459）。
  const mine = patientId ? readPendingBloodPressureRecords(patientId, owner) : NO_RECORDS
  const others = readAllPendingBloodPressureRecords(owner).filter(record => record.patient_id !== patientId)
  return mine.length + others.length === 0 ? NO_RECORDS : [...mine, ...others]
}

export function nextUnreachableWindow(
  previous: { since: number; last: number } | null,
  now: number,
): { window: { since: number; last: number }; unreachable: boolean } {
  const since = previous && now - previous.last <= PENDING_UNREACHABLE_GAP_RESET_MS ? previous.since : now
  return {
    window: { since, last: now },
    unreachable: now - since >= PENDING_UNREACHABLE_AFTER_MS,
  }
}

export interface PendingRejection {
  /** 狀態列要講的原因（三語）。 */
  text: LocalizedText
  /**
   * 再試也不會成功嗎（每日上限、資料格式）。權限類（401／403／42501）不算：登入過期，或 token 換新那一下剛好失敗、
   * supabase-js 退回 anon key 送出時都長這樣，重新登入或下一輪就可能成功，所以仍照常退避重試、仍算「在等」
   * （審查發現：一律當成定局時，這種讀數就停在佇列裡等外部事件，staging 原本會自己在 30 秒／2 分鐘後再試）。
   */
  settled: boolean
}

/**
 * 一輪補送後，各待送紀錄「被伺服器拒絕的原因」（issue #1125）。
 * 這一輪被永久拒絕的寫入新原因；已不在佇列的（送到了、被移除）丟掉；這一輪沒嘗試到的保留上一輪的原因，
 * 否則前面一筆先斷線時，後面那筆的原因會一下有一下沒有。這一輪又試過、而且是暫時性失敗的丟掉舊原因：
 * 舊原因已不是現況（例如當時登入過期、現在只是斷線），留著會讓它被當成定局而不再自動重試。
 */
export function nextPendingRejections(
  previous: Readonly<Record<string, PendingRejection>>,
  result: Pick<PendingBloodPressureFlushResult, 'remaining' | 'failures'>,
): Record<string, PendingRejection> {
  const stillQueued = new Set(result.remaining.map(record => record.id))
  const retriedTemporarily = new Set(result.failures.filter(failure => failure.retryable).map(failure => failure.record.id))
  const next: Record<string, PendingRejection> = {}
  for (const [id, rejection] of Object.entries(previous)) {
    if (stillQueued.has(id) && !retriedTemporarily.has(id)) next[id] = rejection
  }
  for (const failure of result.failures) {
    if (failure.retryable || !stillQueued.has(failure.record.id)) continue
    next[failure.record.id] = { text: queuedRejectionText(failure.error), settled: !isPermissionError(failure.error) }
  }
  return next
}

/**
 * 補送期間掛著的血壓輸入畫面（issue #1138 的訂閱橋）。補送器不知道畫面上有沒有輸入頁、也不知道誰擁有「這筆」的提示，
 * 所以把兩個決定交給畫面：補送這筆的通知前先 claimNotice，畫面若判定這筆的病人就在眼前就領一個序號並回傳
 * 「結果回來時還擁有提示嗎」；沒有畫面、或畫面說不是它的，結果一律改走點名提示（flagNotifyProblem），不會被吞掉。
 */
export interface BloodPressureQueueScreen {
  /** 這筆補送的紀錄現在在畫面上嗎？是的話領「這筆」提示的序號並回傳擁有權判斷；不是回 null。 */
  claimNotice: (recordPatientId: string) => (() => boolean) | null
  onFamilyAlertSkipped: () => void
  onFamilyDelivery: (state: FamilyDeliveryState) => void
  onNotifyFailed: () => void
  /** 這一輪送到的紀錄（每筆帶自己的 patient_id）；畫面用它重抓今日清單與最新讀值、補第一筆埋點。 */
  onSynced: (records: readonly PendingBloodPressureRecord[]) => void
}

/**
 * 看護離開頁面或換了病人之後才被拒絕的線上儲存（issue #1117）。輸入頁已卸載、或畫面上已是別人，這個結果寫不進任何畫面；
 * 以前直接丟掉（一筆可能是危險讀數的紀錄無聲消失，北極星鐵律 4）。現在交給殼層保管：回到那位病人的輸入頁就接手顯示，
 * 沒開輸入頁時殼層橫幅點名提醒。每一筆各自保留、各自清（以紀錄 id 為鍵）：連續兩筆都在離開後被拒絕時，
 * 後到的結果不能把先到的（可能是危險讀數加「請打電話」）蓋掉（PR #1219 Codex 第三輪 P1）。
 */
export interface RejectedBloodPressureSave {
  /** 被拒絕那筆的 client UUID；同一筆的結果只會回來一次，拿它當鍵、也拿它清。 */
  recordId: string
  patientId: string
  /** 原始錯誤；畫面顯示時才用 saveErrorMessage 轉成當下語言，不存已翻譯的字串（換語言後也要對）。 */
  error: unknown
  /** 被每日上限擋下時保留讀數，讓畫面能用這位的標準顯示等級、危險時請看護打電話；其他拒絕不留數值。 */
  limitBlockedReading: LimitBlockedReading | null
  /**
   * 結果不明（PR #1219 Codex P1）：寫入遇到暫時性失敗（含 15 秒逾時——伺服器可能其實已經寫入）、本機佇列又存不進去。
   * 這種不能叫看護「重新輸入」：新一筆會拿新的 UUID，資料庫裡可能就多了一筆；文案改成「先看今日紀錄，沒有再輸入」。
   */
  uncertain?: boolean
  /**
   * 被上限擋下的那筆是不是「要立刻聯絡家人」的等級（在輸入頁、用那位自己的標準判定後記下）。
   * 那位不在畫面上（已封存、切不到）時橫幅不能畫數值、也不能用別人的標準重判，只能靠這個旗標講「請直接打電話」（Codex 第四輪 P1）。
   */
  callFamily?: boolean
  /** 回來的時間（epoch ms）；橫幅與接手都依先到在前。 */
  at: number
}

export interface BloodPressureQueue {
  /** 這個帳號在這台裝置上所有病人的待送血壓；畫面只能顯示目前病人的數值，別人的只能算筆數（§ 3.5）。 */
  records: readonly PendingBloodPressureRecord[]
  syncing: boolean
  lastAttemptAt: number | null
  /** 最近一輪以暫時性失敗收場（斷線、5xx）：之後會自動再試，畫面講「網路」或「連不到伺服器」。 */
  retryFailed: boolean
  /** 手機自認有網路、暫時性失敗卻持續超過 PENDING_UNREACHABLE_AFTER_MS（issue #1125）。 */
  unreachable: boolean
  /** 被伺服器永久拒絕的待送紀錄 → 真正的原因，以紀錄 id 為鍵（issue #1125）。 */
  rejections: Readonly<Record<string, PendingRejection>>
  /**
   * 家人可能沒收到通知、但寫不進「這筆」提示的病人 id（issue #1125／#1138）：那筆的病人不在畫面上、輸入頁沒掛著、
   * 或那則提示已被較新的一筆接手。下一次儲存時清掉；換病人時刻意不清（看護在 B 看到「A：…」後切到 A 去處理時，提示不能正好消失）。
   */
  notifyProblems: readonly string[]
  /** 手動「現在同步」與自動觸發共用同一個防重入入口。 */
  retryNow: () => Promise<void>
  /** 線上儲存遇到暫時性失敗、剛把一筆放進佇列：重讀清單並讓狀態列講「請確認網路」。 */
  noteQueued: () => void
  flagNotifyProblem: (patientId: string) => void
  clearNotifyProblems: () => void
  /** 輸入頁掛載期間登記自己；卸載時傳 null。同一時間只會有一個輸入頁，後登記的蓋掉先前的。 */
  setScreen: (screen: BloodPressureQueueScreen | null) => void
  /** 離開頁面或換病人後才被拒絕的線上儲存（issue #1117），先到的在前；輸入頁接手或看護按「知道了」後逐筆清掉。 */
  rejectedSaves: readonly RejectedBloodPressureSave[]
  /** 瀏覽器分頁在前景嗎（visibilitychange 同步）；背景分頁不接手殼層保管的拒絕，前景分頁才看得到。 */
  documentVisible: boolean
  reportRejectedSave: (rejection: RejectedBloodPressureSave) => void
  clearRejectedSave: (recordId: string) => void
}

/**
 * 跨分頁只讓一個分頁跑這一輪（Web Locks）。拿不到鎖＝另一個分頁正在送，這一輪直接讓給它（whenHeld）；
 * 舊 WebView 沒有 navigator.locks 時退回不鎖，行為與以前相同。
 * locks.request 本身也可能拒絕（文件不是 fully active 時，例如 bfcache 還原途中的 pageshow 觸發，Chrome／WebKit 會丟
 * InvalidStateError／SecurityError）：那不是「別人持有鎖」，一樣退回不鎖直接跑，不能讓這一輪變成沒人處理的 rejected promise
 * （觸發器的退避排程在 await 之後，promise 一掉，這一輪就沒有下一輪，佇列裡的危險讀數要等下一個外部事件；PR #1218 審查）。
 * 鎖只在一輪補送期間持有，而每筆寫入都有 15 秒逾時（#1117），所以另一個分頁卡住最多讓這邊等一輪的長度，不會永遠讓。
 */
export async function withFlushLock<T>(run: () => Promise<T>, whenHeld: () => T): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (!locks) return run()
  // run() 丟出的例外要照樣往外傳（呼叫端自己 catch）；只有「取鎖這個動作」失敗才退回不鎖。
  let acquired: { held: boolean } | null = null
  try {
    return await locks.request(FLUSH_LOCK_NAME, { ifAvailable: true }, lock => {
      acquired = { held: lock !== null }
      return lock ? run() : Promise.resolve(whenHeld())
    })
  } catch (error) {
    if (acquired !== null) throw error
    console.warn('[blood pressure pending queue lock unavailable]', error)
    return run()
  }
}
