/*
檔案用途：血壓離線佇列的常駐補送器（issue #1138）——只要登入就一直在，不管看護停在哪個分頁、哪個區段，
  連線恢復／回前景／退避重試時都會補送這個帳號所有照護對象的待送血壓並通知家屬；同一時間只有一個補送器在跑
  （同分頁靠觸發器 hook 的防重入，跨分頁靠 Web Locks），並把「家人可能沒收到」的結果放到看得到的地方。
所在層：src/features/vitals/hooks；狀態容器 hook（AGENTS.md Rule A），由 BloodPressureQueueProvider 掛在 App 殼層，
  輸入頁的表單 hook 經 context 讀它的狀態、按「現在同步」、並在掛載期間登記成「這筆」提示的主人（screen）。
主要關聯：lib/bloodPressureQueuePolicy（型別、Web Locks 與同帳號世代）、lib/bloodPressurePendingQueue（佇列讀寫與補送）、
  lib/bloodPressureRecords（冪等 INSERT）、lib/telegramNotification（家屬通知）、hooks/usePendingWriteFlush（什麼時候補送）、
  useBloodPressureInputForm（畫面、「這筆」提示、線上儲存）、useBpEvaluator（畫面上這位的判讀標準）。

為什麼搬出表單 hook：補送原本住在 useBloodPressureInputForm，而那個 hook 只在每日照護頁的血壓區段掛載。看護離線存了 185/105、
切到今天頁，連線恢復時沒有任何監聽器在，家人要等有人再打開血壓區段才收到通知（issue #1138）。
*/
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useBpEvaluator } from './useBpEvaluator'
import { usePerKeyStoreState } from './usePerKeyStoreState'
import { createNotifyProblemsStore, createRejectedSavesStore } from '../lib/bloodPressureShellNoticeStores'
import {
  EMPTY_REJECTIONS,
  NO_RECORDS,
  PENDING_UNREACHABLE_AFTER_MS,
  createDrainAbortedError,
  getActiveBpQueueOwnerEpoch,
  isActiveBpQueueOwnerSession,
  isDocumentVisible,
  nextPendingRejections,
  nextUnreachableWindow,
  notifyActiveOwnerListeners,
  readQueueRecords,
  subscribeActiveOwnerNotifyProblems,
  syncActiveBpQueueOwner,
  withFlushLock,
  type BloodPressureQueue,
  type BloodPressureQueueScreen,
  type PendingRejection,
  type RejectedBloodPressureSave,
} from '../lib/bloodPressureQueuePolicy'
import { useI18n } from '../../../lib/i18n'
import { isDemoMode } from '../../../lib/demoStorage'
import { trackFirstRecordSaved } from '../../../lib/analytics'
import { hasOtherBloodPressureRecord, insertBloodPressureRecord } from '../../../lib/bloodPressureRecords'
import type { PatientId } from '../../../types/ids'
import {
  enqueuePendingBloodPressureRecord,
  flushAllPendingBloodPressureRecords,
  isPendingBloodPressureStorageKey,
  readPendingBloodPressureRecords,
  type PendingBloodPressureRecord,
} from '../../../lib/bloodPressurePendingQueue'
import { getSessionTeardownGeneration, subscribeSessionTeardown } from '../../../lib/sessionPhiCleanup'
import { usePendingWriteFlush } from '../../../hooks/usePendingWriteFlush'
import {
  pollDirectDeliveryStatus,
  readPersonalDeliveryState,
  sendTelegramNotification,
  type PersonalDeliveryState,
  type TelegramNotificationResult,
} from '../../../lib/telegramNotification'
import type { FamilyDeliveryState } from '../components/BpSaveNotices'
import { isFamilyAlertLevelReading } from '../pages/InputPage.utils'

export {
  PENDING_UNREACHABLE_AFTER_MS,
  isDocumentVisible,
  nextPendingRejections,
  type BloodPressureQueue,
  type BloodPressureQueueScreen,
  type PendingRejection,
  type RejectedBloodPressureSave,
}

/**
 * 一筆待送讀數需不需要通知家人；undefined＝不知道（issue #1126 的判讀順序，issue #1125 抽出來共用）。
 * evaluator 只能是**這筆紀錄自己病人**的標準：畫面上那位的紀錄才傳，別人的紀錄傳 null，只看入佇列時用那位自己的標準
 * 記下的 family_alert——拿畫面上這位的標準評別人的數值，等於用 B 的目標判讀 A（§ 3.5）。
 */
export function queuedRecordAlertLevel(
  record: PendingBloodPressureRecord,
  evaluator: Pick<ReturnType<typeof useBpEvaluator>, 'evaluateAt'> | null,
): boolean | undefined {
  if (evaluator) {
    const evaluation = evaluator.evaluateAt(record.systolic, record.diastolic, record.pulse, record.measured_at)
    if (!evaluation.resolved.unavailable) return isFamilyAlertLevelReading(evaluation)
  }
  return record.family_alert
}

// 送達結果寫不進「這筆」的提示時，哪些結果要改用點名提示（issue #1125）。
// 與 BpSaveNotices 的 URGENT_FAMILY_DELIVERY 同一組，但扣掉「個人通知已送達」：那兩種畫面上的文案本來就不要看護打電話
// （家人已經收到了），點名提示卻會說「請直接聯絡家人」，等於多叫一通不必要的電話（北極星鐵律 3）。
export function familyMayNotKnow(state: FamilyDeliveryState): boolean {
  return state !== 'idle' && state !== 'in_progress' && state !== 'unconfirmed_personal_delivered' && state !== 'not_sent_personal_delivered'
}

/**
 * 兩條送出路徑（線上、離線補送）共用同一套送達結果處理：先問 isCurrent，再依 sharedDelivery 把狀態交給 onState。
 * in_progress 時回看帳本：持續重查到終局或 M 到期；回看期間畫面顯示「送出中」，不是成功。
 * onState 由呼叫端分流：寫進「這筆」的提示，或（那筆不在它的病人畫面上時）改成點名提示。
 */
export function applyFamilyDeliveryResult(
  result: TelegramNotificationResult,
  request: { recordId: string; patientId: string },
  isCurrent: () => boolean,
  onState: (state: FamilyDeliveryState) => void,
): void {
  if (!isCurrent()) return
  // 個人化通知已排入時，「沒送」「不明」只指共用群組那一則。
  // 有任何一則個人通知不明就以不明為準（PR #988 Codex P2）：混合結局（一位在路上、一位不明）不能承諾「會自動送出」。
  // 優先序：不明 > 在路上 > 已送達 > 沒有個人通知。已送達（drain 已 sent）不能說「已排入、會自動送出」（PR #988 Codex P2）。
  const notSentFor = (personal: PersonalDeliveryState) => (personal.personalUnknown ? 'not_sent_personal_unknown' : personal.personalQueued ? 'not_sent_personal_queued' : personal.personalDelivered ? 'not_sent_personal_delivered' : 'not_sent')
  const unconfirmedFor = (personal: PersonalDeliveryState) => (personal.personalUnknown ? 'unconfirmed_personal_unknown' : personal.personalQueued ? 'unconfirmed_personal_queued' : personal.personalDelivered ? 'unconfirmed_personal_delivered' : 'unconfirmed')
  if (result.sharedDelivery === 'in_progress') {
    onState('in_progress')
    // 期限用伺服器算好的剩餘時長（PR #988 Codex P2），只跟自己的時鐘比；沒帶就退回完整的 M。
    void pollDirectDeliveryStatus(request, result.sharedRemainingMs !== null ? { deadlineMs: result.sharedRemainingMs } : {}).then(async outcome => {
      if (!isCurrent()) return
      if (outcome === 'delivered') {
        onState('idle')
        return
      }
      // 回看可能長達 M，回看前的個人快照可能已被 drain 改掉（PR #988 Codex P2）：用最終共用結果重新讀一次個人狀態；
      // 讀不到就當「個人那一則不明」——不能拿舊快照承諾「會自動送出」。
      const personal = await readPersonalDeliveryState(request).catch((): PersonalDeliveryState => ({ personalQueued: false, personalUnknown: true, personalDelivered: false }))
      if (!isCurrent()) return
      onState(outcome === 'failed' ? notSentFor(personal) : unconfirmedFor(personal))
    })
    return
  }
  if (result.sharedDelivery === 'unknown') onState(unconfirmedFor(result))
  else if (result.sharedDelivery === 'failed') onState(notSentFor(result))
  // 未訂閱共用群組、個人那一則又不明：沒有任何一則被確認送達，不能什麼都不說（PR #988 Codex P2）。
  else if (result.sharedDelivery === 'not_subscribed' && result.personalUnknown) onState('personal_unknown')
}

export function useBloodPressureQueueCoordinator({ patientId, userEmail }: {
  /** 畫面上這位；補送時優先送她、她的紀錄可以用目前載入的判讀標準評等級。尚未選定病人時為 undefined（#1459）。 */
  patientId: PatientId | undefined
  userEmail?: string
}): BloodPressureQueue {
  const { locale } = useI18n()
  // 畫面上這位的判讀標準（App 殼層的 BpStandardProvider）；只能拿來評**這位**的紀錄，別人的只看入佇列時記下的 family_alert。
  const evaluator = useBpEvaluator()
  const evaluatorRef = useRef(evaluator)
  evaluatorRef.current = evaluator
  // 補送是非同步流程，結束時看護可能已切到別的病人；用 ref 讓結果以「現在」畫面上的病人為準。
  const patientIdRef = useRef(patientId)
  patientIdRef.current = patientId
  const owner = userEmail?.trim().toLowerCase() ?? ''
  // demo 模式或尚未取得登入者 email 時完全不需要離線佇列。
  const enabled = Boolean(owner) && !isDemoMode()
  syncActiveBpQueueOwner(enabled, owner)
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const drainGenerationRef = useRef(0)
  const drainOwnerRef = useRef(owner)
  const requestControllerRef = useRef<AbortController | null>(null)
  if (drainOwnerRef.current !== owner) {
    // A→B→A 也必須讓 A 的舊請求失效，否則字串相同會讓舊輪次誤以為仍可繼續。
    drainOwnerRef.current = owner
    drainGenerationRef.current += 1
    requestControllerRef.current?.abort()
    requestControllerRef.current = null
  }
  const statusOwnerRef = useRef(owner)

  // 第一次 render 就從本機讀，不等 effect：觸發器掛載時會立刻探測一次並排 30 秒退避，若 records 先是空的、effect 才補讀，
  // hasPending 會在探測之後才從 false 變 true、再觸發一次立即探測，把剛排好的 30 秒計時器清掉並推進到 2 分鐘，
  // 暫時性斷線時下一次補送與家屬通知平白晚 90 秒（PR #1218 Codex P2）。
  const [records, setRecords] = useState<PendingBloodPressureRecord[]>(() => readQueueRecords(enabled, owner, patientId))
  // 同步鏡像：storage 事件回呼要拿「事件前」的清單跟重讀後的比，才知道哪些是別的分頁送走的。
  const recordsRef = useRef(records)
  recordsRef.current = records
  const [retryFailed, setRetryFailed] = useState(false)
  const [unreachable, setUnreachable] = useState(false)
  const onlineFailureRef = useRef<{ since: number; last: number } | null>(null)
  // ref 是同一份資料的同步鏡像：一輪結束時要立刻用新結果判斷「還有沒有重試能修好的紀錄」，不能等下一次 render。
  const [rejections, setRejections] = useState<Record<string, PendingRejection>>({})
  const rejectionsRef = useRef<Record<string, PendingRejection>>({})
  // 兩種提示共用逐鍵保存與事件同步；codec 保留舊 namespace 與各自的讀回順序（#1227）。
  const notifyStore = useMemo(() => createNotifyProblemsStore(owner), [owner])
  const rejectedStore = useMemo(() => createRejectedSavesStore(owner), [owner])
  const { values: notifyProblems, add: flagNotifyProblem, clearAll: clearNotifyProblems } = usePerKeyStoreState(
    notifyStore, enabled, { mergeStoredOnWrite: true },
  )
  const { values: rejectedSaves, add: reportRejectedSave, remove: clearRejectedSave } = usePerKeyStoreState(
    rejectedStore, enabled, { sortOnStorageEvent: true },
  )
  const flagNotifyProblemRef = useRef(flagNotifyProblem)
  flagNotifyProblemRef.current = flagNotifyProblem
  useEffect(() => {
    if (!enabled) return
    return subscribeActiveOwnerNotifyProblems(owner, targetPatientId => flagNotifyProblemRef.current(targetPatientId))
  }, [enabled, owner])
  // 分頁在不在前景（visibilitychange）：背景分頁不接手殼層保管的拒絕，否則會把別的分頁也看得到的那筆收進自己的 state。
  const [documentVisible, setDocumentVisible] = useState(() => isDocumentVisible())
  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
    const handleVisibility = () => setDocumentVisible(isDocumentVisible())
    document.addEventListener('visibilitychange', handleVisibility)
    return () => document.removeEventListener('visibilitychange', handleVisibility)
  }, [])
  const screenRef = useRef<BloodPressureQueueScreen | null>(null)

  useEffect(() => {
    const unsubscribeTeardown = subscribeSessionTeardown(() => {
      // signOut() 在非同步卸載完成前就先清 storage；立刻遞增世代並中止請求，避免背景寫入把紀錄寫回本機或送出通知。
      drainGenerationRef.current += 1
      requestControllerRef.current?.abort()
      requestControllerRef.current = null
      recordsRef.current = NO_RECORDS
      setRecords(NO_RECORDS)
      setRetryFailed(false)
      setUnreachable(false)
      onlineFailureRef.current = null
      rejectionsRef.current = {}
      setRejections({})
    })
    return () => {
      // 登出會卸載 App 殼層 provider；owner 字串不變時也要讓等待中的舊輪次停止。
      unsubscribeTeardown()
      drainGenerationRef.current += 1
      requestControllerRef.current?.abort()
      requestControllerRef.current = null
    }
  }, [owner])

  // patientId 放進依賴：換病人要立刻讀新病人的桶，不等觸發器的重探測（demo 與測試替身不會重探測）。
  const refresh = useCallback(() => {
    setRecords(readQueueRecords(enabled, owner, patientId))
  }, [enabled, owner, patientId])

  useEffect(() => {
    refresh()
  }, [refresh])

  useEffect(() => {
    // 切換帳號時不沿用上一個帳號的同步錯誤與拒絕提示；切病人時刻意保留，以免抹掉另一筆的拒絕原因。
    setRetryFailed(false)
    setUnreachable(false)
    onlineFailureRef.current = null
    rejectionsRef.current = {}
    setRejections({})
    statusOwnerRef.current = owner
  }, [owner])

  // 另一個分頁／視窗送完（或新存了一筆）會改 localStorage；storage 事件只在**其他**分頁觸發，正好用來同步這邊的清單，
  // 不然這個分頁要等自己的下一輪（最長 10 分鐘退避）才會發現「N 筆等待同步」早就送完了。
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return
    const handleStorage = (event: StorageEvent) => {
      // key 為 null 是另一個分頁 localStorage.clear()：佇列也被清了，清單要跟著空（PR #1218 審查）。
      if (event.key === null || isPendingBloodPressureStorageKey(event.key)) {
        const before = recordsRef.current
        const after = readQueueRecords(enabled, owner, patientId)
        setRecords(after)
        // 別的分頁把紀錄送走了（從佇列消失）：這邊掛著的輸入頁要重抓今日清單與最新讀值，否則待同步列消失、
        // 資料庫那筆又還沒抓到，看護會以為那筆不見了（第三輪 Codex P2）。清掉（localStorage.clear）的不算送走。
        if (event.key !== null) {
          const drained = before.filter(record => !after.some(candidate => candidate.id === record.id))
          if (drained.length > 0) screenRef.current?.onSynced(drained)
        }
      }
    }
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
  }, [enabled, owner, patientId])

  const setScreen = useCallback((screen: BloodPressureQueueScreen | null) => { screenRef.current = screen }, [])

  // 補送成功的那筆通知家人，並把結果放到看得到的地方（issue #1125／#1138）。
  // 這筆的病人就在畫面上時，才可以用目前載入的判讀標準評它的等級；其他病人的紀錄只看入佇列時用那位自己的標準記下的 family_alert
  // （拿畫面上這位的標準評別人等於用 B 的目標判讀 A，§ 3.5）。
  // 「這筆」的提示由掛著的輸入頁決定要不要接手（claimNotice）；沒有輸入頁、不是它的、或提示已被較新的一筆接手時，
  // 「家人可能沒收到」改成點名病人、不帶數值的提示，不能因為畫面不在就不講。
  const notifyQueuedRecord = useCallback((
    record: PendingBloodPressureRecord,
    isCurrentDrain: () => boolean = () => ownerRef.current === owner,
    isSameAccountSession: () => boolean = () => ownerRef.current === owner,
  ) => {
    if (!isCurrentDrain()) return
    const request = { recordId: record.id, patientId: record.patient_id }
    // 用量測當下（measured_at）生效的標準判讀：補送可能晚了好幾小時，期間病人標準可能已換。
    // 標準讀不到時退回入佇列時記下的判讀，不拿一般成人門檻冒充（與畫面上 queuedFamilyAlert 同一套順序）。
    // 兩者都沒有（不知道）時當成可能危險：「這筆不會自動通知家人」與點名提示的文案本來就是「若危險／可能沒收到，請聯絡家人」，
    // 而 App 一開就補送時個別標準常常還在載入，只認確定的 true 會讓這兩句在最需要時都不出現（審查發現）。
    const onScreenPatient = record.patient_id === patientIdRef.current
    const alertLevelReading = queuedRecordAlertLevel(record, onScreenPatient ? evaluatorRef.current : null) !== false
    // 送出前就問畫面要不要接手：序號要在送出當下領，較慢的舊結果回來時才分得出「已被較新的一筆接手」。
    const ownsNotice = screenRef.current?.claimNotice(record.patient_id) ?? null
    const persistRemountNotice = () => {
      // 同帳號因 refreshIdentity() 暫時卸載時，先寫回 notifyStore 讓重掛載讀取，並同步通知已重新掛載的同帳號實例。
      notifyStore.write(record.patient_id, record.patient_id)
      notifyActiveOwnerListeners(owner, record.patient_id)
    }
    const toScreen = (apply: (screen: BloodPressureQueueScreen) => void, nameOtherwise: boolean) => {
      if (!isSameAccountSession()) return
      if (!isCurrentDrain()) {
        if (nameOtherwise) persistRemountNotice()
        return
      }
      const screen = screenRef.current
      if (screen && ownsNotice !== null && ownsNotice()) apply(screen)
      else if (nameOtherwise) flagNotifyProblem(record.patient_id)
    }
    // 不 await，避免 Telegram 延遲拖慢佇列處理下一筆。
    void sendTelegramNotification(request).then(result => {
      if (!isSameAccountSession()) return
      // 警示級讀數、而且沒有任何家屬通知送出：寫進「這筆」的提示，寫不進就點名（以前這裡直接不講，危險讀數就沒人知道）。
      if (result.familyAlertSkipped && alertLevelReading) toScreen(screen => screen.onFamilyAlertSkipped(), true)
      // 綁定 isSameAccountSession：登出／刪帳或換帳號後丟棄，但同帳號重掛載仍保留送達失敗的點名提示。
      applyFamilyDeliveryResult(result, request, isSameAccountSession, state => toScreen(screen => screen.onFamilyDelivery(state), familyMayNotKnow(state)))
    }).catch(err => {
      if (!isSameAccountSession()) return
      console.error('[telegram notification function error]', err)
      // notifyFailed 會蓋過其他所有通知提示，掛到較新的一筆上會把那一筆真正的送達結果藏起來；寫不進就點名。
      toScreen(screen => screen.onNotifyFailed(), true)
    })
  }, [flagNotifyProblem, notifyStore, owner])

  // 實際同步一輪；回傳「佇列是否已清空」給觸發器 hook 決定要不要排程退避重試。
  // 連線恢復、分頁回前景、原生殼回前景等「何時該呼叫這個函式」的判斷完全交給觸發器 hook，這裡只負責「怎麼同步」。
  const performPendingSync = useCallback(async (): Promise<boolean> => {
    const generation = drainGenerationRef.current
    const teardownGeneration = getSessionTeardownGeneration()
    const sessionEpoch = getActiveBpQueueOwnerEpoch()
    const isCurrentDrain = () => (
      ownerRef.current === owner
      && drainGenerationRef.current === generation
      && getSessionTeardownGeneration() === teardownGeneration
    )
    const isSameAccountSession = () => (
      getSessionTeardownGeneration() === teardownGeneration
      && isActiveBpQueueOwnerSession(owner, sessionEpoch)
    )
    if (!enabled || !isCurrentDrain()) return true
    refresh()
    // navigator.onLine 是 UX 提示，不是安全邊界；真正的寫入仍由 Supabase 回應確認。
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      // 手機自己知道沒網路：這是單純離線，不是「有網路卻連不到伺服器」，計時歸零。
      onlineFailureRef.current = null
      setUnreachable(false)
      return false
    }
    // 另一個分頁正在送：這一輪讓給它、回「還沒清空」讓觸發器照常排下一輪；它送完會觸發 storage 事件讓這邊重讀清單。
    // 不能回 true：那會清掉退避，萬一它那一輪中途失敗，這邊就要等下一個外部事件才會再試。
    return withFlushLock(async () => {
      // 等鎖期間可能登出、卸載 provider 或換帳號；舊輪次不得再拿新 session 補送。
      if (!isCurrentDrain()) return true
      // 這一輪開始時先收起「連線」那一句，同步中只顯示「正在同步」；結果回來再依這一輪決定要不要講。
      // 被拒絕的原因不收：那是那一筆的狀態，不是這一輪的。
      setRetryFailed(false)
      try {
        // 這個帳號在這台裝置上所有病人的佇列都要補送（issue #1125），畫面上這位優先。
        const result = await flushAllPendingBloodPressureRecords({
          recordedBy: owner,
          firstPatientId: patientIdRef.current,
          shouldContinue: isCurrentDrain,
          save: async record => {
            if (!isCurrentDrain()) throw createDrainAbortedError()
            const controller = new AbortController()
            requestControllerRef.current = controller
            try {
              // record 帶著自己的 patient_id；寫入與通知一律用它，不用畫面上的病人。
              // 帳號的第一筆紀錄在補送時才真正寫入：埋點不能依賴輸入頁掛著（PR #1218 Codex P2）。
              // 入佇列時輸入頁已判斷過「歷史為空」才會記 first_record；舊版 build 排進的紀錄沒有這個欄位（undefined），
              // 就在寫入成功後問一次資料庫有沒有別的紀錄（第二輪 Codex P2）。不 await：埋點不能拖慢或擋住後面的補送與通知，
              // 問不到（斷線、權限）只放棄埋點。analytics 的一次性 marker 讓輸入頁那邊再埋一次也不會重複。
              const outcome = await insertBloodPressureRecord(record, { signal: controller.signal })
              // 寫入回應回來時可能已完成登出或切換帳號；不得再寫回 { notified: true }、發送推播或埋點。
              if (!isCurrentDrain()) return outcome
              if (record.first_record === true) trackFirstRecordSaved({ locale, record_type: 'blood_pressure' })
              else if (record.first_record === undefined) {
                // 排除這位病人整個佇列（含自己）：兩筆舊紀錄都已在伺服器、只是回應遺失時，各自只排除自己會互相看到對方。
                const queuedIds = readPendingBloodPressureRecords(record.patient_id, owner).map(queued => queued.id)
                void hasOtherBloodPressureRecord(record.patient_id, queuedIds.includes(record.id) ? queuedIds : [...queuedIds, record.id])
                  .then(exists => { if (isCurrentDrain() && !exists) trackFirstRecordSaved({ locale, record_type: 'blood_pressure' }) })
                  .catch(error => { if (isCurrentDrain()) console.warn('[blood pressure first record check failed]', error) })
              }
              // 離線補送成功時也要通知家人；用 record.notified 而非 outcome 判斷是否要送，
              // 因為 'already-existed' 可能來自「這筆本來就是這次才真正寫入，只是先前伺服器
              // 回應遺失」──那種情況一樣從未通知過，只看 outcome 會讓這類紀錄永遠沒通知。
              if (!record.notified) {
                // 標記已嘗試通知要先落地：就算等一下 flush 把這筆從佇列移除時 localStorage
                // 寫入失敗而殘留，下一次重試也能靠這個欄位避免對家人重複發送同一筆通知。
                enqueuePendingBloodPressureRecord({ ...record, notified: true })
                notifyQueuedRecord(record, isCurrentDrain, isSameAccountSession)
              }
              return outcome
            } finally {
              if (requestControllerRef.current === controller) requestControllerRef.current = null
            }
          },
        })
        if (!isCurrentDrain()) return true
        refresh()
        const retryFailedNow = result.failures.some(failure => failure.retryable)
        setRetryFailed(retryFailedNow)
        const nextRejections = nextPendingRejections(rejectionsRef.current, result)
        rejectionsRef.current = nextRejections
        setRejections(nextRejections)
        if (result.synced.length > 0 || !retryFailedNow) {
          // 至少有一筆送到、或失敗都是伺服器明確拒絕：伺服器連得上，不是被擋。
          onlineFailureRef.current = null
          setUnreachable(false)
        } else {
          const nextUnreachable = nextUnreachableWindow(onlineFailureRef.current, Date.now())
          onlineFailureRef.current = nextUnreachable.window
          setUnreachable(nextUnreachable.unreachable)
        }
        // 畫面（若掛著）用「現在」畫面上的病人決定要不要重抓今日清單；這裡不替它判斷。
        if (result.synced.length > 0) screenRef.current?.onSynced(result.synced)
        // 剩下的若都是再試也不會成功的（settled），就當作這一輪已清空、不排退避重試：
        // 它們仍會在下一次連線恢復、回前景、換病人或按「現在同步」時再試一次。權限類拒絕照常退避重試。
        return result.remaining.every(record => nextRejections[record.id]?.settled === true)
      } catch (error) {
        if (!isCurrentDrain()) return true
        // queue adapter 會保留原始資料；這裡只留下可診斷的 console 訊息與同步提示。
        console.error('[blood pressure pending sync error]', error)
        setRetryFailed(true)
        return false
      }
    }, () => false)
  }, [enabled, locale, notifyQueuedRecord, owner, refresh])

  const ownerMatches = statusOwnerRef.current === owner
  const visibleRecords = ownerMatches ? records : NO_RECORDS
  const visibleRetryFailed = ownerMatches ? retryFailed : false
  const visibleUnreachable = ownerMatches ? unreachable : false
  const visibleRejections = ownerMatches ? rejections : EMPTY_REJECTIONS

  // 被伺服器拒絕、再試也不會成功的紀錄（settled）仍留在佇列、仍算在畫面筆數裡，但不算「還在等自動重試」：
  // 否則一筆卡住的紀錄（任何一位病人的）會讓整個帳號永遠卡在 10 分鐘退避，
  // 另一位病人新的離線危險讀數也等不到「第一次進佇列就立刻試一次」的探測（issue #1125 審查）。
  const retryablePending = visibleRecords.some(record => !visibleRejections[record.id]?.settled)

  const { syncing, lastAttemptAt, retryNow } = usePendingWriteFlush({
    enabled,
    hasPending: retryablePending,
    sync: performPendingSync,
    // 切換病人或帳號時都要立刻重探測並從頭退避，避免沿用前一位帳號的節奏。
    resetKey: `${owner}:${patientId ?? ''}`,
  })

  const noteQueued = useCallback(() => {
    refresh()
    // 送出當下遇到暫時性錯誤才第一次進佇列時，navigator.onLine 多半仍是 true、不會有 online 事件；
    // 狀態列要立刻講「請確認網路」，不能等退避重試回來才講。
    setRetryFailed(true)
  }, [refresh])

  return useMemo<BloodPressureQueue>(() => ({
    records: visibleRecords,
    syncing,
    lastAttemptAt,
    retryFailed: visibleRetryFailed,
    unreachable: visibleUnreachable,
    rejections: visibleRejections,
    notifyProblems,
    retryNow,
    noteQueued,
    flagNotifyProblem,
    clearNotifyProblems,
    setScreen,
    rejectedSaves,
    documentVisible,
    reportRejectedSave,
    clearRejectedSave,
  }), [visibleRecords, syncing, lastAttemptAt, visibleRetryFailed, visibleUnreachable, visibleRejections, notifyProblems, retryNow, noteQueued, flagNotifyProblem, clearNotifyProblems, setScreen, rejectedSaves, documentVisible, reportRejectedSave, clearRejectedSave])
}
