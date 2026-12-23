/*
檔案用途：呈現軌跡事件已附加的照片縮圖，並在點擊時延後簽署與顯示原圖。
所在層：src/features/care-family/components/trajectory；純呈現元件，不持有事件本身的狀態。
主要關聯：由 TrajectoryEventList.tsx 掛載，拆分自原 CareTimeline.tsx 的 TimelinePhotos（issue #735，#659 D 期）。
*/
import { useCallback, useEffect, useRef, useState } from 'react'
import { signCareEventPhotoPathsBestEffort } from '../../../../lib/careEventPhotos'
import { useI18n } from '../../../../lib/i18n'
import type { CareEventPhotoAttachment } from '../../../../types/database'

export function TrajectoryEventPhotos({ photos, isDemo = false }: { photos: CareEventPhotoAttachment[]; isDemo?: boolean }) {
  const { text } = useI18n()
  const [activePhoto, setActivePhoto] = useState<CareEventPhotoAttachment | null>(null)
  const [fullUrl, setFullUrl] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>(() => Object.fromEntries(photos.flatMap(photo => photo.thumbnailUrl ? [[photo.path, photo.thumbnailUrl] as const] : [])))
  const [previewLoadingPaths, setPreviewLoadingPaths] = useState<Set<string>>(new Set())
  const [unavailablePreviewPaths, setUnavailablePreviewPaths] = useState<Set<string>>(new Set())
  const requestRef = useRef(0)
  const previewRequestRef = useRef(0)
  const previewAttemptsRef = useRef(new Map<string, number>())
  const photosRef = useRef(photos)
  photosRef.current = photos
  // 照片集合的簽章（effect 的依賴）：欄位之間用 NUL 當分隔符，因為它不可能出現在 Storage 路徑或簽署網址裡，
  // 不會有兩組不同的照片串接後得到同一個字串，進而讓 effect 漏重跑、縮圖停在舊網址。
  // 一定要寫成跳脫序列 '\u0000'，不可把真正的 0x00 位元組貼進原始碼：git／GitHub 會把整個檔案當成二進位
  // （看不到 diff），rg／grep 預設也會跳過它，repo 範圍的掃描（例如 #1145 的 focus ring 清查）就會漏掉這個檔案。
  const photoSignature = photos.map(photo => `${photo.path}|${photo.thumbnail_path}|${photo.thumbnailUrl ?? ''}`).join('\u0000')

  const loadPreview = useCallback(async (photo: CareEventPhotoAttachment) => {
    // 展示模式的網址本來就是可以直接顯示的靜態圖片或 data URI，不是 Storage 相對路徑；
    // 呼叫 signCareEventPhotoPathsBestEffort 只會白跑一趟（甚至對正式 Storage API 送出不存在的路徑）。
    if (isDemo) {
      setPreviewUrls(current => ({ ...current, [photo.path]: photo.path }))
      return
    }
    const requestId = previewRequestRef.current
    const attempts = previewAttemptsRef.current.get(photo.path) ?? 0
    if (attempts >= 2) {
      // 實體檔案已刪除或權限確實不足時，重試次數用盡就要離開「載入中」，避免畫面永久卡住。
      setUnavailablePreviewPaths(current => new Set(current).add(photo.path))
      return
    }
    previewAttemptsRef.current.set(photo.path, attempts + 1)
    setPreviewLoadingPaths(current => new Set(current).add(photo.path))
    setUnavailablePreviewPaths(current => {
      const next = new Set(current)
      next.delete(photo.path)
      return next
    })
    try {
      // 縮圖失效時仍嘗試原圖，保住舊資料只剩原圖或縮圖未同步時的可見性。
      const urls = await signCareEventPhotoPathsBestEffort([photo.thumbnail_path, photo.path])
      if (previewRequestRef.current !== requestId) return
      const previewUrl = urls[photo.thumbnail_path] ?? urls[photo.path]
      if (!previewUrl) throw new Error('photo_preview_url_missing')
      setPreviewUrls(current => ({ ...current, [photo.path]: previewUrl }))
    } catch (previewError) {
      if (previewRequestRef.current !== requestId) return
      console.error('[care event photo preview error]', previewError)
      setUnavailablePreviewPaths(current => new Set(current).add(photo.path))
    } finally {
      if (previewRequestRef.current === requestId) {
        setPreviewLoadingPaths(current => {
          const next = new Set(current)
          next.delete(photo.path)
          return next
        })
      }
    }
  }, [isDemo])

  useEffect(() => {
    previewRequestRef.current += 1
    previewAttemptsRef.current.clear()
    setPreviewUrls(Object.fromEntries(photosRef.current.flatMap(photo => photo.thumbnailUrl ? [[photo.path, photo.thumbnailUrl] as const] : [])))
    setPreviewLoadingPaths(new Set())
    setUnavailablePreviewPaths(new Set())
    const missingPreviews = photosRef.current.filter(photo => !photo.thumbnailUrl)
    void Promise.all(missingPreviews.map(photo => loadPreview(photo)))
  }, [loadPreview, photoSignature])

  const openPhoto = async (photo: CareEventPhotoAttachment) => {
    const requestId = ++requestRef.current
    const previewUrl = previewUrls[photo.path] ?? photo.thumbnailUrl ?? ''
    setActivePhoto(photo); setFullUrl(previewUrl); setLoading(!previewUrl); setError(false)
    if (isDemo) {
      // 展示模式只保留一種解析度，「原圖」跟縮圖是同一個網址，不需要再簽一次。
      setFullUrl(photo.path); setLoading(false)
      return
    }
    try {
      // 原圖只在點擊時簽署，讓時間線日常瀏覽主要消耗縮圖流量。
      const urls = await signCareEventPhotoPathsBestEffort([photo.path])
      if (requestRef.current !== requestId) return
      // 原圖可能因舊資料不完整而不存在；已有可用縮圖時保留它，至少不讓整張照片從畫面消失。
      const signedUrl = urls[photo.path]
      if (!signedUrl) {
        if (previewUrl) return
        throw new Error('photo_signed_url_missing')
      }
      setFullUrl(signedUrl)
    } catch (photoError) {
      if (requestRef.current !== requestId) return
      console.error('[care event original photo URL error]', photoError)
      // 原圖簽署暫時失敗時仍保留已載入的縮圖，避免一次短暫網路錯誤讓照片看起來像遺失。
      if (previewUrl) setFullUrl(previewUrl)
      else setError(true)
    } finally {
      if (requestRef.current === requestId) setLoading(false)
    }
  }

  return <>
    <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label={text({ id: 'Foto peristiwa', zh: '事件照片' ,en: 'Photo of the incident' })}>
      {photos.map((photo, index) => <figure key={photo.path} className="min-w-0">
        <button type="button" onClick={() => { if (!previewUrls[photo.path]) void loadPreview(photo); void openPhoto(photo) }} className="block aspect-square w-full overflow-hidden rounded-lg border border-slate-200 bg-slate-100 focus:outline-none focus:ring-2 focus:ring-brand-700">
          {previewUrls[photo.path] ? <img src={previewUrls[photo.path]} onError={() => { setPreviewUrls(current => { const next = { ...current }; delete next[photo.path]; return next }); void loadPreview(photo) }} alt={text({ id: 'Foto peristiwa', zh: '照護事件照片' ,en: 'Photos of care events' })} loading="lazy" decoding="async" className="h-full w-full object-cover" /> : <span className="flex h-full items-center justify-center p-2 text-center text-xs font-semibold text-slate-500">{previewLoadingPaths.has(photo.path) ? text({ id: 'Memuat foto…', zh: '載入照片中…' ,en: 'Loading photo…' }) : unavailablePreviewPaths.has(photo.path) ? text({ id: 'Foto tidak tersedia', zh: '照片暫時無法載入' ,en: 'Photos are temporarily unavailable' }) : text({ id: 'Memuat foto…', zh: '載入照片中…' ,en: 'Loading photo…' })}</span>}
        </button>
        <figcaption className="mt-1 text-center text-xs text-slate-500">{text({ id: `Foto ${index + 1}`, zh: `照片 ${index + 1}` ,en: `Photo ${index + 1}` })}</figcaption>
      </figure>)}
    </div>
    {activePhoto && <div role="dialog" aria-modal="true" aria-label={text({ id: 'Foto peristiwa', zh: '事件照片' ,en: 'Photo of the incident' })} className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4">
      <div className="max-h-full w-full max-w-3xl rounded-2xl bg-white p-3 shadow-2xl">
        <div className="flex items-center justify-between gap-3"><p className="text-sm font-bold text-slate-900">{text({ id: 'Foto asli', zh: '原始照片' ,en: 'Original photo' })}</p><button type="button" onClick={() => { requestRef.current += 1; setActivePhoto(null); setFullUrl(''); setError(false) }} className="min-h-11 rounded-lg border border-slate-300 px-3 text-sm font-bold text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-700 focus-visible:ring-offset-2">{text({ id: 'Tutup', zh: '關閉' ,en: 'Close' })}</button></div>
        {loading && <p className="p-8 text-center text-sm text-slate-600">{text({ id: 'Memuat foto…', zh: '載入照片中…' ,en: 'Loading photo…' })}</p>}
        {error && <p role="alert" className="p-8 text-center text-sm text-red-700">{text({ id: 'Foto belum dapat dibuka. Periksa jaringan lalu coba lagi.', zh: '照片暫時無法開啟，請確認網路後再試。' ,en: 'The photo could not be opened at this time. Please check your network and try again.' })}</p>}
        {!loading && !error && fullUrl && <img src={fullUrl} onError={() => {
          const fallbackUrl = previewUrls[activePhoto.path] ?? activePhoto.thumbnailUrl
          if (fallbackUrl && fullUrl !== fallbackUrl) {
            // Storage 物件可能只保留縮圖；原圖載入失敗時退回已知可用的縮圖，仍讓照護者看得到事件照片。
            setFullUrl(fallbackUrl)
            return
          }
          setError(true)
        }} alt={text({ id: 'Foto asli peristiwa', zh: '照護事件原始照片' ,en: 'Original photo of the care incident' })} className="mt-3 max-h-[75vh] w-full rounded-xl object-contain" />}
      </div>
    </div>}
  </>
}
