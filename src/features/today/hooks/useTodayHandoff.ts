/*
檔案用途：管理按需開啟的交班摘要，阻擋切人、切帳號與晚回應污染。
所在層：today 的唯讀 hook；不持久保存健康資料。
主要關聯：TodayHandoffSummary、todayHandoff.ts、careDay。
*/
import dayjs from 'dayjs'
import { useCallback, useEffect, useRef, useState } from 'react'
import { careDateKey } from '../../../lib/careDay'
import { isPermissionError } from '../../../lib/dataErrors'
import { supabase } from '../../../lib/supabase'
import { readTodayHandoff, type TodayHandoff } from '../../../lib/todayHandoff'

type Status = 'loading' | 'ready' | 'error' | 'forbidden' | 'offline' | 'hidden'
type State = { scope: string; date: string; status: Status; data: TodayHandoff | null; checkedAt: string | null }

export function useTodayHandoff(patientId: string, userId: string, previousDay: boolean) {
  const dateNow = useCallback(() => careDateKey(dayjs().subtract(previousDay ? 1 : 0, 'day')), [previousDay])
  const scope = `${patientId}:${userId}:${previousDay}`
  const [state, setState] = useState<State>(() => ({ scope, date: dateNow(), status: 'loading', data: null, checkedAt: null }))
  const sequence = useRef(0)
  const reading = useRef(false)
  const refresh = useCallback(async () => {
    const version = ++sequence.current
    const date = dateNow()
    const status = !navigator.onLine ? 'offline' : document.visibilityState === 'hidden' ? 'hidden' : 'loading'
    reading.current = status === 'loading'
    setState(old => ({ scope, date, status, data: null, checkedAt: old.scope === scope && old.date === date ? old.checkedAt : null }))
    if (status !== 'loading') return
    try {
      const data = await readTodayHandoff(patientId, userId, date)
      if (version !== sequence.current) return
      // 跨過 04:00 的舊請求不能把昨天的摘要貼到今天；下一次刷新再讀正確範圍。
      if (date !== dateNow()) { void refresh(); return }
      setState({ scope, date, status: 'ready', data, checkedAt: data.checkedAt })
    } catch (error) {
      if (version !== sequence.current) return
      setState({ scope, date, status: isPermissionError(error) ? 'forbidden' : 'error', data: null, checkedAt: null })
    } finally {
      if (version === sequence.current) reading.current = false
    }
  }, [patientId, userId, scope, dateNow])

  useEffect(() => {
    // 這是請求世代計數器，不是 DOM ref；cleanup 要使當時仍在途的所有回應失效。
    const requests = sequence
    void refresh()
    const update = () => { void refresh() }
    // 三段授權／來源讀取可能超過 30 秒；輪詢不能不停作廢仍在途的合法請求。
    const timer = window.setInterval(() => { if (!reading.current && document.visibilityState !== 'hidden' && navigator.onLine) update() }, 30_000)
    window.addEventListener('online', update); window.addEventListener('offline', update); window.addEventListener('focus', update)
    document.addEventListener('visibilitychange', update)
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT' || (event === 'SIGNED_IN' && session?.user.id !== userId)) {
        ++sequence.current
        setState({ scope, date: dateNow(), status: 'forbidden', data: null, checkedAt: null })
      }
    })
    return () => {
      ++requests.current; window.clearInterval(timer); subscription.unsubscribe()
      window.removeEventListener('online', update); window.removeEventListener('offline', update); window.removeEventListener('focus', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [refresh, scope, dateNow, userId])

  // render 當下就阻擋前一個範圍；不能等 passive effect 才把錯人的文字清掉。
  const current = state.scope === scope && state.date === dateNow()
    ? state : { scope, date: dateNow(), status: 'loading' as const, data: null, checkedAt: null }
  return { ...current, refresh }
}
