/*
檔案用途：隔離求助看板的讀取、送出、未知結果重試與撤權後清除。
所在層：care-family hook；畫面依病人與登入 UID 重新掛載，不使用持久快取。
主要關聯：CareHelpPanel、careHelp.ts、useSaveStatus。
*/
import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchCareHelpBoard, sendCareHelpCommand, careHelpResultIsUnknown, type CareHelpBoardData, type CareHelpCommand } from '../../../lib/careHelp'
import { describeReadError, describeSaveError, isPermissionError } from '../../../lib/dataErrors'
import { useI18n, type LocalizedText } from '../../../lib/i18n'
import { useSaveStatus } from '../../../hooks/useSaveStatus'
import { careHelpErrorText, helpCopy } from '../components/care-help/copy'

type Pending = { command: CareHelpCommand; onSuccess: () => void }
export function useCareHelp(patientId: string, userId: string) {
  const { text } = useI18n()
  const [board, setBoard] = useState<CareHelpBoardData | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<LocalizedText | null>(null)
  const [unknownResult, setUnknownResult] = useState(false)
  const [feedback, setFeedback] = useState<LocalizedText | null>(null)
  const pending = useRef<Pending | null>(null)
  const busy = useRef<Pending | null>(null)
  const alive = useRef(true)
  const readVersion = useRef(0)
  const save = useSaveStatus()
  const { begin, succeed, fail, reset } = save
  const clearPending = useCallback(() => {
    pending.current = null; busy.current = null
    setUnknownResult(false); setFeedback(null); reset()
  }, [reset])

  const refresh = useCallback(async () => {
    const version = ++readVersion.current
    setLoading(true)
    try {
      if (!navigator.onLine) throw new Error('care_help_offline')
      const result = await fetchCareHelpBoard(patientId, userId)
      if (!alive.current || version !== readVersion.current) return
      setBoard(result); setLoadError(null)
      // 撤去寫入權後也丟棄待重送命令，不能讓已卸載的草稿留在重試按鈕後面。
      if (!result.can_record) clearPending()
    } catch (error) {
      if (!alive.current || version !== readVersion.current) return
      // 失敗不能保留舊看板冒充已確認狀態；撤權後連草稿元件也會一併卸載。
      setBoard(null)
      setLoadError(!navigator.onLine ? helpCopy.offline : careHelpErrorText(error) ?? describeReadError(error))
      if (isPermissionError(error)) clearPending()
    } finally {
      if (alive.current && version === readVersion.current) setLoading(false)
    }
  }, [patientId, userId, clearPending])

  useEffect(() => {
    alive.current = true
    void refresh()
    const update = () => { if (document.visibilityState !== 'hidden') void refresh() }
    const offline = () => { ++readVersion.current; setBoard(null); setLoading(false); setLoadError(helpCopy.offline) }
    const timer = setInterval(update, 30_000)
    window.addEventListener('focus', update); window.addEventListener('online', update); window.addEventListener('offline', offline)
    document.addEventListener('visibilitychange', update)
    return () => {
      alive.current = false; clearInterval(timer)
      window.removeEventListener('focus', update); window.removeEventListener('online', update); window.removeEventListener('offline', offline)
      document.removeEventListener('visibilitychange', update)
    }
  }, [refresh])

  const execute = async (operation: Pending) => {
    if (busy.current || !alive.current) return
    if (!navigator.onLine) { setFeedback(helpCopy.offline); fail(text(helpCopy.offline)); return }
    busy.current = operation; ++readVersion.current; setFeedback(null); begin()
    pending.current = operation
    try {
      await sendCareHelpCommand(operation.command)
      // 背景撤權可能先丟棄命令；晚到的成功或失敗都不能復活舊草稿／重試狀態。
      if (!alive.current || pending.current !== operation) return
      pending.current = null; setUnknownResult(false)
      operation.onSuccess(); setFeedback(helpCopy.saved); succeed(text(helpCopy.saved))
      await refresh()
    } catch (error) {
      if (!alive.current || pending.current !== operation) return
      if (careHelpResultIsUnknown(error)) {
        setUnknownResult(true); setFeedback(helpCopy.unknown); fail(text(helpCopy.unknown))
      } else {
        pending.current = null; setUnknownResult(false)
        const copy = careHelpErrorText(error) ?? describeSaveError(error)
        setFeedback(copy); fail(text(copy))
      }
      // 即使 mutation 失敗，也重新確認另一位成員的接手或最新撤權；不自動重送寫入。
      await refresh()
    } finally { if (busy.current === operation) busy.current = null }
  }
  const run = (command: CareHelpCommand, onSuccess: () => void) => {
    if (pending.current || !board?.can_record || command.p_patient_id !== patientId) return
    void execute({ command, onSuccess })
  }
  const retry = () => { if (pending.current) void execute(pending.current) }
  const invalid = () => { setFeedback(helpCopy.invalid); fail(text(helpCopy.invalid)) }
  return { board, loading, loadError, refresh, run, retry, unknownResult, feedback, invalid, save, locked: save.status === 'saving' || unknownResult }
}
