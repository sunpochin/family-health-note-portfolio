/*
檔案用途：隔離手冊載入、更新與授權失效；晚到回應不可恢復已清除的內容。
所在層：care-family hook；頁面以 patient＋user UID 掛載，草稿沒有持久儲存。
主要關聯：careHandbookSnapshot、careHandbook、useSaveStatus、CareHandbookPage。
*/
import { useCallback, useEffect, useRef, useState } from 'react'
import { loadCareHandbook, type HandbookSnapshot } from '../../../lib/careHandbookSnapshot'
import { saveCarePreference, type PreferenceDraft } from '../../../lib/careHandbook'
import { describeReadError, readErrorFields } from '../../../lib/dataErrors'
import { useSaveStatus } from '../../../hooks/useSaveStatus'
import { useI18n, type LocalizedText } from '../../../lib/i18n'
import { handbookCopy as copy } from '../components/handbook/copy'

export function useCareHandbook(patientId: string, userId: string, demoName?: string) {
  const { text } = useI18n()
  const [snapshot, setSnapshot] = useState<HandbookSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<LocalizedText | null>(null)
  const [editorEpoch, setEditorEpoch] = useState(0)
  const alive = useRef(true)
  const version = useRef(0)
  const accessEpoch = useRef(0)
  const busy = useRef(false)
  const reading = useRef(false)
  const invalidate = useCallback(() => { ++version.current; ++accessEpoch.current; reading.current = false }, [])
  const save = useSaveStatus()
  const { reset, begin, succeed, fail } = save
  const clear = useCallback((error: LocalizedText | null) => {
    invalidate()
    setSnapshot(null); setLoadError(error); setLoading(false); setEditorEpoch(e => e + 1); reset()
  }, [reset, invalidate])
  const refresh = useCallback(async (): Promise<HandbookSnapshot | null> => {
    const ticket = ++version.current
    reading.current = true
    setLoading(true)
    try {
      if (!navigator.onLine) throw new Error('handbook_offline')
      const next = await loadCareHandbook(patientId, userId, demoName)
      if (!alive.current || ticket !== version.current) return null
      setSnapshot(next); setLoadError(null)
      if (!next.preferences.can_record) { ++accessEpoch.current; setEditorEpoch(e => e + 1); reset() }
      return next
    } catch (error) {
      if (alive.current && ticket === version.current) clear(!navigator.onLine ? copy.offline : describeReadError(error))
      return null
    } finally {
      if (alive.current && ticket === version.current) { reading.current = false; setLoading(false) }
    }
  }, [patientId, userId, demoName, clear, reset])
  useEffect(() => {
    alive.current = true
    void refresh()
    const update = () => { if (document.visibilityState !== 'hidden') void refresh() }
    const offline = () => clear(copy.offline)
    const visibility = () => { if (document.visibilityState === 'hidden') clear(null); else update() }
    // loadCareHandbook() 依序等待授權、多來源與最終複驗，慢網下可能超過 30 秒；
    // 輪詢時若已有讀取或送出在途，跳過本次觸發（比照 useTodayHandoff），避免不斷遞增 version 作廢合法請求。
    const timer = setInterval(() => {
      if (!reading.current && !busy.current && document.visibilityState !== 'hidden' && navigator.onLine) update()
    }, 30_000)
    window.addEventListener('focus', update); window.addEventListener('online', update); window.addEventListener('offline', offline)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      alive.current = false; invalidate(); clearInterval(timer)
      window.removeEventListener('focus', update); window.removeEventListener('online', update); window.removeEventListener('offline', offline)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [refresh, clear, invalidate])
  const submit = async (draft: PreferenceDraft, remove = false): Promise<boolean> => {
    if (busy.current || !snapshot?.preferences.can_record || !navigator.onLine) return false
    busy.current = true; ++version.current; reading.current = false
    const epoch = accessEpoch.current
    begin()
    try {
      await saveCarePreference(patientId, draft, remove)
      if (!alive.current || epoch !== accessEpoch.current) return false
      succeed(text(copy.saved))
      await refresh()
      return alive.current && epoch === accessEpoch.current
    } catch (error) {
      if (!alive.current || epoch !== accessEpoch.current) return false
      const fields = readErrorFields(error)
      const message = fields.code === '40001' ? copy.conflict : fields.message === 'handbook_limit' ? copy.limit : copy.saveUnknown
      fail(text(message))
      await refresh()
      return false
    } finally { busy.current = false }
  }
  return { snapshot, loading, loadError, refresh, editorEpoch, submit, save }
}
