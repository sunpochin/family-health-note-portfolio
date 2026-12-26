/*
檔案用途：管理目前帳號／病人的流程讀取、跨裝置刷新與伺服器時鐘。
所在層：用藥狀態 hook；不把上一位病人的回應投影到新畫面。
主要關聯：medicationSequenceStore、MedicationSequenceSection、MedicationSequenceBanner。
*/
import { useCallback, useEffect, useRef, useState } from 'react'
import { flushPendingSequenceUses, readMedicationSequences, SEQUENCE_CHANGED_EVENT } from '../../../lib/medication/medicationSequenceStore'
import { clearPendingSequenceUse, HOLD_STEP_RECORDED_ELSEWHERE, markSequenceUseForReview, pendingSequenceUses, projectPendingSequenceUses, sequenceUseEvidence, shouldClearPendingSequenceUse, shouldReviewHoldRequiredSequenceUse } from '../../../lib/medication/medicationSequencePending'
import type { SequenceState } from '../../../lib/medication/medicationSequence'

export function useMedicationSequences(patientId: string, owner: string) {
  const key = `${owner}:${patientId}`
  const current = useRef(key)
  current.current = key
  const generation = useRef(0)
  const [result, setResult] = useState<{ key: string; data: SequenceState; received: number; server: number } | null>(null)
  const [failure, setFailure] = useState<{ key: string; error: unknown } | null>(null)
  const [clock, setClock] = useState(() => performance.now())
  const refresh = useCallback(async () => {
    if (!patientId) return
    const version = ++generation.current
    try {
      await flushPendingSequenceUses(owner, patientId).catch(() => { /* 先重讀伺服器，不能讓待確認寫入擋住已保存的事實。 */ })
      const data = await readMedicationSequences(patientId)
      if (current.current !== key || version !== generation.current) return
      const server = Date.parse(data.server_now)
      if (!Number.isFinite(server)) throw new Error('sequence_invalid_time')
      for (const pending of pendingSequenceUses(owner, patientId)) {
        if (shouldClearPendingSequenceUse(pending, data.runs)) clearPendingSequenceUse(pending)
        // 步驟被其他紀錄填入時無法證明是同一次使用，轉 review 保留證據並提示核對，避免靜默抹除或重複給藥。
        else if (shouldReviewHoldRequiredSequenceUse(pending, data.runs)) markSequenceUseForReview(pending, HOLD_STEP_RECORDED_ELSEWHERE)
      }
      setResult({ key, data, server, received: performance.now() })
      setFailure(null)
    } catch (error) {
      if (current.current === key && version === generation.current) setFailure({ key, error })
    }
  }, [key, patientId, owner])
  useEffect(() => {
    void refresh()
    const resume = () => { if (document.visibilityState === 'visible') void refresh() }
    const change = (event: Event) => { if ((event as CustomEvent).detail === patientId) void refresh() }
    window.addEventListener(SEQUENCE_CHANGED_EVENT, change)
    window.addEventListener('online', resume)
    window.addEventListener('pageshow', resume)
    window.addEventListener('storage', resume)
    document.addEventListener('visibilitychange', resume)
    return () => {
      window.removeEventListener(SEQUENCE_CHANGED_EVENT, change)
      window.removeEventListener('online', resume)
      window.removeEventListener('pageshow', resume)
      window.removeEventListener('storage', resume)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [patientId, refresh])
  useEffect(() => { const timer = setInterval(() => setClock(performance.now()), 1000); return () => clearInterval(timer) }, [])
  const visible = result?.key === key ? result : null
  const hasSequences = (visible?.data.sequences.length ?? 1) > 0
  useEffect(() => {
    // 沒有任何用藥順序時不需每 15 秒輪詢，降為 60 秒節流，仍保留分頁切回與事件即時刷新（#1439）。
    const intervalMs = hasSequences ? 15_000 : 60_000
    const poll = setInterval(() => { if (document.visibilityState === 'visible') void refresh() }, intervalMs)
    return () => clearInterval(poll)
  }, [hasSequences, refresh])
  // 單調時鐘避免手機校時使倒數提早歸零；失聯超過一分鐘須重驗，不假裝仍知道最新跨裝置狀態。
  const trusted = !!visible && clock - visible.received < 60_000 && failure?.key !== key
  let pending: ReturnType<typeof pendingSequenceUses> = []
  let evidence: ReturnType<typeof sequenceUseEvidence> = []
  let storageError = false
  try { evidence = sequenceUseEvidence(owner, patientId); pending = evidence.filter(item => item.status !== 'resolved') } catch { storageError = true }
  const data = visible ? { ...visible.data, runs: projectPendingSequenceUses(visible.data.runs, pending) } : null
  // hold_required 不會背景自動重試，需與一般待同步／review 筆數分開提示，避免訊息誤導照護者等待連線補送。
  const holdRequiredCount = pending.filter(item => item.status === 'hold_required').length
  const pendingCount = pending.length - holdRequiredCount
  return { data, evidence, error: failure?.key === key || storageError, pendingCount, holdRequiredCount,
    loading: !visible && failure?.key !== key, now: trusted ? visible.server + Math.max(0, clock - visible.received) : NaN,
    trusted, refresh }
}
