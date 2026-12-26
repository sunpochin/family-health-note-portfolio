/*
檔案用途：依照護對象與天數載入血壓歷史紀錄列表，支援寫入後自動重新整理。
所在層：src/hooks；為讀取與寫入血壓紀錄資料的核心 Custom Hook。
主要關聯：由 BloodPressureReportPanel、EventsPage 與 InputPage 呼叫，並連線 lib/supabase 進行資料庫操作。
*/
import { useState, useEffect, useCallback, useRef } from 'react'
import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import { supabase } from '../lib/supabase'
import type { BpRecord } from '../types/database'
import type { PatientId } from '../types/ids'
import { isDemoPatientId, getFallbackDemoBpRecords } from '../lib/demoData'
import { getDemoBpRecords, isDemoMode } from '../lib/demoStorage'
import { careDayWindow } from '../lib/careDay'
import { useI18n } from '../lib/i18n'
import { DATA_ERROR_TEXT, describeReadError, isConnectionError, isFetchTransportFailure, isPermissionError, readErrorFields } from '../lib/dataErrors'
import { clearLocalCache, patientScopedCacheKey, readLocalCache, reviveCachedList, writeLocalCache } from '../lib/localCache'
import { subscribeSessionTeardown } from '../lib/sessionPhiCleanup'
import { useLatestRequest } from './useLatestRequest'

dayjs.extend(utc)
dayjs.extend(timezone)

const BP_TIMEZONE = 'Asia/Taipei'
const BP_RECORDS_CACHE_NAMESPACE = 'family-health-note.bp-records'

// 記住同一個尚未登出的帳號 user.id：離線期間若 token 剛好過期，supabase.auth.getSession() 會因 refresh 失敗回傳 session: null 與
// AuthRetryableFetchError；此時僅允許讀回「同一已驗證帳號」的快取，登出／刪帳或權限錯誤會立刻清空此值（fail closed）。
let lastVerifiedAuthUserId: string | null = null
subscribeSessionTeardown(() => {
  lastVerifiedAuthUserId = null
})

function isTransientSessionRefreshError(error: unknown): boolean {
  if (isBpAuthOrPermissionError(error)) return false
  const { status } = readErrorFields(error)
  const isRetryableAuthError = typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AuthRetryableFetchError'
  return isRetryableAuthError || isConnectionError(error) || isFetchTransportFailure(error) || status === 408 || status === 429 || status >= 500
}

// 讀取失敗的文案要兩種語言都存在，畫面只顯示看護目前選的那一種；不可把兩份文案用斜線串起來顯示。
const BP_READ_ERROR = {
  id: 'Gagal membaca tekanan darah. Periksa koneksi lalu coba lagi.',
  zh: '暫時無法讀取血壓紀錄，請確認網路後重試。', en: 'There was an error reading the blood pressure record, please check your network and try again.',
} as const

// 快取可能來自舊版本；缺少關鍵欄位的紀錄直接丟掉，不讓壞資料流進圖表與報告。
function isCachedBpRecord(item: unknown): item is BpRecord {
  if (typeof item !== 'object' || item === null) return false
  const record = item as Record<string, unknown>
  return typeof record.id === 'string' && typeof record.measured_at === 'string'
}

// PostgrestError 本身不帶 HTTP status；補掛頂層 status 才能正確辨識 401／403，同時保留原生 TypeError 實例。
function attachReadErrorStatus(error: unknown, status: number | undefined): unknown {
  if (typeof error !== 'object' || error === null) return error
  if (typeof status !== 'number' || status <= 0) return error
  return Object.assign(error, { status })
}

// PGRST301 代表 JWT 過期或無效；在資料讀取層必須與 401／403／42501 一樣視為認證／權限失敗，
// 不得像離線網路錯誤那樣回落顯示舊快取，也不改動共用的 isConnectionError 既有契約。
function isBpAuthOrPermissionError(error: unknown): boolean {
  const { code } = readErrorFields(error)
  return isPermissionError(error) || code === 'PGRST301'
}

// 血壓查詢只接受 patient UUID；不能再讓 UI 以可猜測的角色字串當資料邊界。
// refreshVersion：同頁其他元件寫入血壓後遞增，讓這份查詢重抓；每個 hook 實例各自持有 records，不會自動互相同步。
export function useBpRecords(days = 7, patientId?: PatientId, refreshVersion = 0) {
  const { text } = useI18n()
  const [records, setRecords] = useState<BpRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [isOfflineData, setIsOfflineData] = useState(false)
  const [cacheUpdatedAt, setCacheUpdatedAt] = useState<string | null>(null)
  const request = useLatestRequest()
  const scopeRef = useRef<string | null>(null)

  useEffect(() => subscribeSessionTeardown(() => {
    // 登出或刪帳時立即讓飛在半路的查詢失效並清空畫面，避免回應晚到時把前一位使用者的資料寫回畫面或快取。
    request.invalidate()
    scopeRef.current = null
    setRecords([])
    setCacheUpdatedAt(null)
    setIsOfflineData(false)
    setError(null)
    setLoading(false)
  }), [request])

  const fetch = useCallback(async () => {
    // 切換照護對象時前一位的查詢可能較晚回來；過期結果一律不得回寫，避免顯示錯人的血壓。
    const isCurrent = request.begin()
    // 「7 天」代表目前照護日往前的 7 個 04:00–04:00 區間；真實量測時間仍不會被改寫。
    const { start: since, end: until } = careDayWindow(days, dayjs().tz(BP_TIMEZONE))
    if (isDemoMode() && patientId && isDemoPatientId(patientId)) {
      // Demo 的本機變更要先於 Supabase fallback，否則匿名讀取只會重新拿到固定故事而看不到剛輸入的數值。
      if (!isCurrent()) return
      setRecords(getDemoBpRecords(days, patientId))
      setError(null)
      setIsOfflineData(false)
      setCacheUpdatedAt(null)
      setLoading(false)
      return
    }
    // 沒有 UUID 時不查詢也不讀匿名快取；呼叫端會先顯示安全提示，避免退回 legacy subject 全表篩選。
    if (!patientId) {
      if (!isCurrent()) return
      scopeRef.current = null
      setRecords([])
      setCacheUpdatedAt(null)
      setIsOfflineData(false)
      setError(null)
      setLoading(false)
      return
    }

    // 切換病人時在 await getSession 之前就先清空畫面，避免短暫殘留上一位對象的讀值。
    if (scopeRef.current !== null && !scopeRef.current.endsWith(`:${patientId}`)) {
      setRecords([])
      setCacheUpdatedAt(null)
      setIsOfflineData(false)
      setLoading(true)
    }

    let cacheKey: string | null = null
    let hasCache = false

    try {
      const sessionResult = await supabase.auth.getSession()
      if (!isCurrent()) return
      const authUserId = sessionResult.data?.session?.user?.id ?? null
      const sessionError = sessionResult.error ?? null

      if (sessionError && isBpAuthOrPermissionError(sessionError)) {
        lastVerifiedAuthUserId = null
        scopeRef.current = null
        setRecords([])
        setCacheUpdatedAt(null)
        setIsOfflineData(false)
        setError(text(DATA_ERROR_TEXT.reauth))
        return
      }

      if (authUserId) {
        lastVerifiedAuthUserId = authUserId
      } else if (sessionError && isTransientSessionRefreshError(sessionError) && lastVerifiedAuthUserId) {
        // 離線導致 access token refresh 失敗時，沿用尚未登出且已驗證過的同帳號 user.id 讀回離線快取；
        // 不得跨帳號讀取，也不能把權限錯誤或已登出狀態當成離線回落。
        cacheKey = patientScopedCacheKey(BP_RECORDS_CACHE_NAMESPACE, patientId, 'user', lastVerifiedAuthUserId, days)
        const cached = readLocalCache(cacheKey, parsed => reviveCachedList<BpRecord>(parsed, isCachedBpRecord))
        if (cached) {
          scopeRef.current = `${lastVerifiedAuthUserId}:${patientId}`
          setRecords(cached.value.filter(record => {
            const measuredAt = dayjs(record.measured_at)
            return !measuredAt.isBefore(since) && measuredAt.isBefore(until)
          }))
          setCacheUpdatedAt(cached.savedAt)
          setIsOfflineData(true)
          setError(null)
          console.warn('Session refresh failed while offline, using same-account cached data.')
          return
        }
        scopeRef.current = null
        setRecords([])
        setCacheUpdatedAt(null)
        setIsOfflineData(false)
        setError(text(describeReadError(sessionError, BP_READ_ERROR)))
        return
      } else {
        if (!sessionError) lastVerifiedAuthUserId = null
        scopeRef.current = null
        setCacheUpdatedAt(null)
        setIsOfflineData(false)
        if (isDemoPatientId(patientId) && !sessionError) {
          setRecords(getFallbackDemoBpRecords(days, patientId))
          setError(null)
        } else {
          // 無法確認登入身分時一律不讀取舊版未綁帳號的 bp-records-patient-* 快取，避免共用裝置跨帳號命中前人資料。
          setRecords([])
          setError(sessionError ? text(describeReadError(sessionError, BP_READ_ERROR)) : text(DATA_ERROR_TEXT.reauth))
        }
        return
      }

      const nextScope = `${authUserId}:${patientId}`
      if (scopeRef.current !== nextScope) {
        scopeRef.current = nextScope
        setRecords([])
        setCacheUpdatedAt(null)
        setIsOfflineData(false)
      }

      // 快取 key 綁定目前登入身分與 patient_id，避免共用裝置換人登入時讀到前一位帳號的快取。
      // 刻意不自動搬遷舊版未綁帳號的 bp-records-patient-* 鍵，因為無法判斷它原本屬於哪個登入帳號。
      cacheKey = patientScopedCacheKey(BP_RECORDS_CACHE_NAMESPACE, patientId, 'user', authUserId, days)
      const cached = readLocalCache(cacheKey, parsed => reviveCachedList<BpRecord>(parsed, isCachedBpRecord))
      hasCache = cached !== null
      if (!cached) {
        setCacheUpdatedAt(null)
      } else {
        setRecords(cached.value.filter(record => {
          const measuredAt = dayjs(record.measured_at)
          // 照護日窗是半開區間，隔日 04:00 必須留給下一頁，避免快取和 Supabase 查詢分組不同。
          return !measuredAt.isBefore(since) && measuredAt.isBefore(until)
        }))
        setCacheUpdatedAt(cached.savedAt)
      }

      // 如果沒有快取才顯示載入中，避免畫面閃爍；先清空上一位對象的資料，避免切換期間誤看錯人的血壓。
      if (!hasCache) {
        setLoading(true)
        setRecords([])
        setIsOfflineData(false)
      }
      setError(null)

      const { data, error: err, status } = await supabase
        .from('blood_pressure_records')
        .select('*')
        .gte('measured_at', since.toISOString())
        .lt('measured_at', until.toISOString())
        .order('measured_at', { ascending: false })
        .eq('patient_id', patientId)
      if (!isCurrent()) return

      const queryError = err ? attachReadErrorStatus(err, status) : null

      if (queryError) {
        if (isBpAuthOrPermissionError(queryError)) {
          // 401／403／42501／PGRST301 代表登入失效或權限被撤銷，絕不可回落舊快取，必須立刻清空畫面與對應快取。
          clearLocalCache(cacheKey)
          setRecords([])
          setCacheUpdatedAt(null)
          setIsOfflineData(false)
          console.error('[blood pressure record read auth error]', queryError)
          setError(text(DATA_ERROR_TEXT.reauth))
        } else if (isDemoPatientId(patientId)) {
          const fallback = getFallbackDemoBpRecords(days, patientId)
          setRecords(fallback)
          setIsOfflineData(false)
          setError(null)
        } else if (hasCache) {
          // 只有非權限類的暫時性／離線錯誤才回落同帳號快取，並標記為離線資料。
          setIsOfflineData(true)
          console.warn('Network fetch failed, using cached data.', readErrorFields(queryError).message)
        } else {
          // 沒有可回退的快取時必須清空狀態，避免查詢失敗仍短暫顯示上一位照護對象的讀值。
          setRecords([])
          setIsOfflineData(false)
          // 後端原始錯誤常含資料表或服務名稱，畫面只提供使用者可採取的下一步，細節留在 console。
          console.error('[blood pressure record read error]', queryError)
          setError(text(describeReadError(queryError, BP_READ_ERROR)))
        }
      } else if (!data || data.length === 0) {
        if (isDemoPatientId(patientId)) {
          const fallback = getFallbackDemoBpRecords(days, patientId)
          setRecords(fallback)
          setIsOfflineData(false)
          setError(null)
        } else {
          // 伺服器明確回傳空陣列（例如紀錄已全部刪除）時必須同步清除快取，避免重載或離線時復活已刪除紀錄。
          clearLocalCache(cacheKey)
          setRecords([])
          setCacheUpdatedAt(null)
          setIsOfflineData(false)
        }
      } else {
        setRecords(data)
        // 快取連同同步時間保存，離線交給醫師或 GPT 時才能判斷資料是否可能過期。
        setCacheUpdatedAt(writeLocalCache(cacheKey, data))
        setIsOfflineData(false) // 成功讀取真實資料，關閉離線資料標記
      }
    } catch (e) {
      // 捕捉網路斷線等連線異常；若為權限／認證例外，同樣不得回落舊快取。
      if (!isCurrent()) return
      if (isBpAuthOrPermissionError(e)) {
        if (cacheKey) clearLocalCache(cacheKey)
        setRecords([])
        setCacheUpdatedAt(null)
        setIsOfflineData(false)
        console.error('[blood pressure record read auth exception]', e)
        setError(text(DATA_ERROR_TEXT.reauth))
      } else if (hasCache) {
        setIsOfflineData(true)
        console.warn('Network fetch failed due to exception, using cached data.', e)
      } else {
        // 例外路徑也要清空舊資料；網路中斷不應讓畫面把上一位病人的資料當成目前結果。
        setRecords([])
        setIsOfflineData(false)
        console.error('[blood pressure record read exception]', e)
        setError(text(describeReadError(e, BP_READ_ERROR)))
      }
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [days, patientId, request, text])

  useEffect(() => { fetch() }, [fetch, refreshVersion])

  return { records, loading, error, isOfflineData, cacheUpdatedAt, refetch: fetch }
}
