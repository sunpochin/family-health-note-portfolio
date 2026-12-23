/*
檔案用途：提供大便黑血觀察輸入與最近紀錄，明確區分有、沒有、不確定與尚未記錄。
所在層：src/features/stool-care/pages；每日照護的獨立、預設關閉模組。
主要關聯：DailyCarePage 以 patientId 作 key 隔離生命週期，stoolBlood adapter 與 useSaveStatus。
*/
import { useCallback, useEffect, useRef, useState } from 'react'
import dayjs from 'dayjs'
import { common, useI18n, type LocalizedText } from '../../../lib/i18n'
import { TZ } from '../../../lib/timezone'
import { useSaveStatus } from '../../../hooks/useSaveStatus'
import { createStoolBloodRecord, deleteStoolBloodRecord, listStoolBloodRecords, STOOL_BLOOD_LABEL, STOOL_BLOOD_OPTIONS, stoolBloodTimeInput } from '../../../lib/stoolBlood'
import type { StoolBloodObservation, StoolBloodRecord } from '../../../types/database'

const LOAD_ERROR = { zh: '暫時無法讀取紀錄，請重試。', id: 'Catatan tidak dapat dimuat. Coba lagi.', en: 'Unable to load records. Please retry.' }
const SAVE_ERROR = { zh: '暫時無法儲存，請再試一次。', id: 'Tidak dapat menyimpan. Coba lagi.', en: 'Unable to save. Please try again.' }
const SAVED = { zh: '已儲存。', id: 'Tersimpan.', en: 'Saved.' }
const DELETED = { zh: '已刪除。', id: 'Dihapus.', en: 'Deleted.' }
const DELETE_ERROR = { zh: '暫時無法刪除，請再試一次。', id: 'Tidak dapat menghapus. Coba lagi.', en: 'Unable to delete. Please try again.' }

export function StoolBloodPage({ patientId, userEmail, canRecord, visible }: { patientId: string; userEmail?: string; canRecord: boolean; visible: boolean }) {
  const { text } = useI18n()
  const [observation, setObservation] = useState<StoolBloodObservation | ''>('')
  const [time, setTime] = useState(stoolBloodTimeInput)
  const [notes, setNotes] = useState('')
  const [records, setRecords] = useState<StoolBloodRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const { status, message, begin, succeed, fail } = useSaveStatus()
  const mounted = useRef(false)
  const requestId = useRef(0)
  const saving = useRef(false)
  const timeEdited = useRef(false)
  // useSaveStatus 保留已翻譯字串；另保留原文案，切換語言時成功與錯誤訊息也才能立即更新。
  const notice = useRef<LocalizedText>(SAVED)

  useEffect(() => {
    // 每個模組都常駐掛載；真正打開黑血分頁時才更新尚未填寫的時間，避免把下午觀察記成早上。
    // 已選答案、備註或手動補登的時間都是草稿，切回分頁時不得覆蓋。
    if (visible && !timeEdited.current && !observation && !notes) setTime(stoolBloodTimeInput())
  }, [visible, observation, notes])

  const load = useCallback(async () => {
    const request = ++requestId.current
    setLoading(true)
    setLoadError(false)
    try {
      const rows = await listStoolBloodRecords(patientId)
      if (mounted.current && request === requestId.current) setRecords(rows)
    } catch {
      if (mounted.current && request === requestId.current) setLoadError(true)
    } finally {
      if (mounted.current && request === requestId.current) setLoading(false)
    }
  }, [patientId])

  useEffect(() => {
    mounted.current = true
    void load()
    // 舊病人的請求仍可完成資料庫操作，但不能回寫新畫面的紀錄、訊息或草稿。
    return () => { mounted.current = false }
  }, [load])

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (saving.current || !userEmail || !canRecord || !observation) return
    saving.current = true
    begin()
    try {
      const record = await createStoolBloodRecord({ patientId, observation, time, notes, recordedBy: userEmail })
      if (!mounted.current) return
      // INSERT 已回傳確定成功的列；清單刷新失敗也不把它說成儲存失敗，避免照護者再送出一份。
      setRecords(previous => [record, ...previous].sort((a, b) => b.occurred_at.localeCompare(a.occurred_at)).slice(0, 30))
      setObservation('')
      setNotes('')
      timeEdited.current = false
      setTime(stoolBloodTimeInput())
      notice.current = SAVED
      succeed(text(SAVED))
      await load()
    } catch {
      if (mounted.current) { notice.current = SAVE_ERROR; fail(text(SAVE_ERROR)) }
    } finally {
      saving.current = false
    }
  }

  const remove = async (record: StoolBloodRecord) => {
    if (saving.current || !canRecord || !window.confirm(text({ zh: '刪除這筆黑血觀察紀錄？', id: 'Hapus catatan pengamatan darah kehitaman ini?', en: 'Delete this dark-blood observation?' }))) return
    saving.current = true
    begin()
    try {
      await deleteStoolBloodRecord(patientId, record.id)
      if (!mounted.current) return
      setRecords(previous => previous.filter(row => row.id !== record.id))
      notice.current = DELETED
      succeed(text(DELETED))
      await load()
    } catch {
      if (mounted.current) { notice.current = DELETE_ERROR; fail(text(DELETE_ERROR)) }
    } finally { saving.current = false }
  }

  return (
    <section className="space-y-5 px-5 py-6">
      <form onSubmit={submit} className="space-y-4 rounded-2xl bg-white p-5 shadow-sm">
        {!canRecord && <p className="text-sm text-slate-600">{text({ zh: '你目前只能查看這位被照護者的紀錄。', id: 'Saat ini Anda hanya dapat melihat catatan orang ini.', en: 'You can currently only view records for this care recipient.' })}</p>}
        <fieldset disabled={status === 'saving' || !canRecord} className="space-y-4">
          <legend className="font-bold text-slate-900">{text(STOOL_BLOOD_LABEL)}</legend>
          <p className="text-sm text-slate-600">{text({ zh: '請依這次實際觀察選擇；未觀察或無法判斷時選「不確定」。', id: 'Pilih sesuai pengamatan kali ini. Jika belum diamati atau tidak dapat dinilai, pilih “Tidak yakin”.', en: 'Choose based on this observation. Select “Unsure” if not observed or unable to tell.' })}</p>
          <div className="grid grid-cols-3 gap-2">
            {(Object.keys(STOOL_BLOOD_OPTIONS) as StoolBloodObservation[]).map(option => (
              <label key={option} className={`flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border px-2 py-3 text-sm font-semibold ${observation === option ? 'border-brand-700 bg-brand-50' : 'border-slate-300'}`}>
                <input type="radio" name="stool-blood-observation" value={option} checked={observation === option} required onChange={() => setObservation(option)} className="accent-brand-700" />
                {text(STOOL_BLOOD_OPTIONS[option])}
              </label>
            ))}
          </div>
          <label className="block text-sm font-semibold text-slate-800">
            {text({ zh: '觀察時間（台北時間）', id: 'Waktu pengamatan (Taipei)', en: 'Observation time (Taipei)' })}
            <input type="datetime-local" value={time} required onChange={event => { timeEdited.current = true; setTime(event.target.value) }} className="mt-2 block min-h-11 w-full min-w-0 rounded-xl border-2 border-control-border px-3 py-2" />
          </label>
          <label className="block text-sm font-semibold text-slate-800">
            {text({ zh: '備註（可不填）', id: 'Catatan (opsional)', en: 'Notes (optional)' })}
            {/* 用明確最小高度保留多行輸入空間，不依賴 rows 與相對寬度推算觸控尺寸。 */}
            <textarea value={notes} maxLength={240} onChange={event => setNotes(event.target.value)} className="mt-2 block min-h-24 w-full rounded-xl border-2 border-control-border px-3 py-2" />
          </label>
          <button type="submit" disabled={!observation || !time || !userEmail} className="min-h-11 w-full rounded-xl bg-brand-700 px-4 py-3 font-bold text-white disabled:opacity-60">
            {text(status === 'saving' ? { zh: '儲存中…', id: 'Menyimpan…', en: 'Saving…' } : { zh: '儲存', id: 'Simpan', en: 'Save' })}
          </button>
        </fieldset>
        {message && <p role={status === 'err' ? 'alert' : 'status'} className="text-sm text-slate-800">{text(notice.current)}</p>}
      </form>
      <div className="rounded-2xl bg-white p-5 shadow-sm">
        <h3 className="font-bold text-slate-900">{text({ zh: '最近紀錄（最多 30 筆）', id: 'Catatan terbaru (maksimal 30)', en: 'Recent records (up to 30)' })}</h3>
        {loading && <p role="status" className="mt-3 text-sm">{text(common.loading)}</p>}
        {loadError && <div role="alert" className="mt-3 text-sm text-red-700"><p>{text(LOAD_ERROR)}</p><button type="button" onClick={() => void load()} className="mt-2 min-h-11 rounded-xl border px-4">{text(common.retry)}</button></div>}
        {!loading && !loadError && records.length === 0 && <p className="mt-3 text-sm text-slate-600">{text({ zh: '還沒有紀錄。', id: 'Belum ada catatan.', en: 'No records yet.' })}</p>}
        <ul className="mt-3 space-y-3">
          {records.map(record => <li key={record.id} className="rounded-xl bg-slate-50 p-3 text-sm">
            <div className="flex items-center justify-between gap-2">
              <div><time dateTime={record.occurred_at} className="block text-slate-600">{dayjs(record.occurred_at).tz(TZ).format('YYYY-MM-DD HH:mm')}</time><strong>{text(STOOL_BLOOD_OPTIONS[record.observation])}</strong></div>
              {canRecord && <button type="button" disabled={status === 'saving' || !userEmail} onClick={() => void remove(record)} className="min-h-11 rounded-xl px-3 text-red-700 disabled:opacity-60">{text({ zh: '刪除', id: 'Hapus', en: 'Delete' })}</button>}
            </div>
            {record.notes && <p className="mt-2 break-words whitespace-pre-wrap">{record.notes}</p>}
          </li>)}
        </ul>
      </div>
    </section>
  )
}
