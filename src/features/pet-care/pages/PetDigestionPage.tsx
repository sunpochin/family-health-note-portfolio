/*
檔案用途：記錄寵物排便次數、便便健康評分與嘔吐次數，監測消化系統。
所在層：src/features/pet-care/pages；提供消化健康照護流程。
主要關聯：DailyCarePage、PetDigestionRecord 與 Supabase pet_digestion_records（每個病人每天只有一筆，UNIQUE patient_id+recorded_date）。
*/
import { lazy, useEffect, useRef, useState } from 'react'
import { ModuleTrendSection } from '../../../components/daily-care/ModuleTrendSection'
import { useI18n } from '../../../lib/i18n'
import { supabase } from '../../../lib/supabase'
import { calendarDateKey } from '../../../lib/careDay'
import { isDemoMode, readDemoPetDigestionRecord, saveDemoPetDigestionRecord } from '../../../lib/demoStorage'
import type { PetDigestionRecord } from '../../../types/database'

// 圖表只在照護者展開回顧時才載入，讓日常輸入仍維持輕量且快速。
const PetTrendPanel = lazy(() => import('../components/PetTrendPanel').then(module => ({ default: module.PetTrendPanel })))

interface FormData {
  defecationCount: number | ''
  stoolScore: 1 | 2 | 3 | 4 | 5 | ''
  vomitingCount: number | ''
}

const EMPTY_FORM: FormData = { defecationCount: '', stoolScore: '', vomitingCount: '' }

export function PetDigestionPage({ patientId, userEmail }: {
  patientId: string
  patientName?: string
  userEmail?: string
}) {
  const { text } = useI18n()
  const [formData, setFormData] = useState<FormData>(EMPTY_FORM)
  const [todayRecord, setTodayRecord] = useState<PetDigestionRecord | null>(null)
  const [status, setStatus] = useState<'loading' | 'idle' | 'saving' | 'ok' | 'err'>('loading')
  const [loadError, setLoadError] = useState(false)
  const [message, setMessage] = useState('')
  // 獨立追蹤世代與成功訊息計時器，避免換病人後前一位的在途儲存或 2 秒復原計時器覆寫新病人狀態。
  const activePatientIdRef = useRef(patientId)
  const patientEpochRef = useRef(0)
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  activePatientIdRef.current = patientId

  const clearResetTimer = () => {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current)
      resetTimerRef.current = null
    }
  }

  useEffect(() => {
    let cancelled = false
    activePatientIdRef.current = patientId
    clearResetTimer()
    // 切換病人時立即清空舊紀錄與表單，避免讀取中或失敗時保留病人 A 的列 UUID 並誤導成正在編輯 B。
    setLoadError(false)
    setTodayRecord(null)
    setFormData(EMPTY_FORM)
    setStatus('loading')
    setMessage('')
    if (isDemoMode()) {
      const record = readDemoPetDigestionRecord(patientId)
      setTodayRecord(record)
      setFormData(record
        ? { defecationCount: record.defecation_count ?? '', stoolScore: record.stool_score ?? '', vomitingCount: record.vomiting_count ?? '' }
        : EMPTY_FORM)
      setStatus('idle')
      return () => {
        cancelled = true
        patientEpochRef.current += 1
        clearResetTimer()
      }
    }
    void supabase.from('pet_digestion_records')
      .select('*')
      .eq('patient_id', patientId)
      .eq('recorded_date', calendarDateKey())
      .maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return
        if (error) {
          console.error('[pet digestion load error]', error)
          // 讀取失敗時明確保持空資料並停用儲存，避免照護者誤覆蓋或重複建立今日紀錄。
          setTodayRecord(null)
          setFormData(EMPTY_FORM)
          setLoadError(true)
          setStatus('err')
          setMessage(text({ id: 'Tidak dapat memuat data.', zh: '暫時無法讀取資料。' ,en: 'Unable to load data right now.' }))
          return
        }
        const record = data as PetDigestionRecord | null
        setLoadError(false)
        setTodayRecord(record)
        setFormData(record
          ? { defecationCount: record.defecation_count ?? '', stoolScore: record.stool_score ?? '', vomitingCount: record.vomiting_count ?? '' }
          : EMPTY_FORM)
        setStatus('idle')
      })
    return () => {
      cancelled = true
      patientEpochRef.current += 1
      clearResetTimer()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [patientId])

  const handleInputChange = (field: keyof FormData, value: string) => {
    setFormData(prev => ({ ...prev, [field]: value === '' ? '' : Number(value) }))
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!userEmail || status === 'loading' || status === 'saving' || loadError) return
    const requestPatientId = patientId
    const requestEpoch = patientEpochRef.current
    if (todayRecord?.patient_id && todayRecord.patient_id !== requestPatientId) return

    if (formData.defecationCount === '' && formData.stoolScore === '' && formData.vomitingCount === '') {
      // 至少輸入一項提示英文修正
      setMessage(text({ id: 'Masukkan setidaknya satu nilai.', zh: '請至少輸入一個值。' ,en: "Please enter at least one value." }))
      return
    }

    clearResetTimer()
    setStatus('saving')
    setMessage('')

    const payload = {
      patient_id: requestPatientId,
      recorded_date: calendarDateKey(),
      defecation_count: formData.defecationCount === '' ? null : formData.defecationCount,
      stool_score: formData.stoolScore === '' ? null : formData.stoolScore,
      vomiting_count: formData.vomitingCount === '' ? null : formData.vomitingCount,
      recorded_by: userEmail.toLowerCase(),
    }
    if (isDemoMode()) {
      const record: PetDigestionRecord = { id: todayRecord?.id ?? `demo-pet-digestion-${Date.now()}`, notes: null, created_at: todayRecord?.created_at ?? new Date().toISOString(), updated_at: new Date().toISOString(), ...payload }
      saveDemoPetDigestionRecord(record)
      setTodayRecord(record)
      setMessage(text({ id: 'Tersimpan.', zh: '已儲存。' ,en: "Saved." }))
      setStatus('ok')
      resetTimerRef.current = setTimeout(() => {
        resetTimerRef.current = null
        if (patientEpochRef.current !== requestEpoch || activePatientIdRef.current !== requestPatientId) return
        setStatus(current => current === 'ok' ? 'idle' : current)
      }, 2000)
      return
    }

    // 更新條件補齊 patient_id，與 DB 端 forbid_patient_id_change trigger 形成雙層防護（AGENTS.md § 3.5）。
    const request = todayRecord
      ? supabase.from('pet_digestion_records').update(payload).eq('id', todayRecord.id).eq('patient_id', requestPatientId)
      : supabase.from('pet_digestion_records').insert(payload)

    const { data, error } = await request.select('*').single()
    if (patientEpochRef.current !== requestEpoch || activePatientIdRef.current !== requestPatientId) return
    if (error) {
      console.error('[pet digestion save error]', error)
      setMessage(text({ id: 'Tidak dapat menyimpan. Coba lagi.', zh: '暫時無法儲存，請再試一次。' ,en: "Could not save. Please try again." }))
      setStatus('err')
      return
    }
    setTodayRecord(data as PetDigestionRecord)
    setMessage(text({ id: 'Tersimpan.', zh: '已儲存。' ,en: "Saved." }))
    setStatus('ok')
    resetTimerRef.current = setTimeout(() => {
      resetTimerRef.current = null
      if (patientEpochRef.current !== requestEpoch || activePatientIdRef.current !== requestPatientId) return
      setStatus(current => current === 'ok' ? 'idle' : current)
    }, 2000)
  }

  return (
    <section className="space-y-5 px-5 py-6">
      <form onSubmit={handleSubmit} className="space-y-4 rounded-2xl bg-white p-5 shadow-sm">
        {todayRecord && (
          <p className="text-xs font-semibold text-brand-700">
            {/* 編輯今日紀錄提示英文修正 */}
            {text({ id: 'Mengedit catatan hari ini.', zh: '目前正在修改今天已存的紀錄。' ,en: "Editing today's saved record." })}
          </p>
        )}
        <div>
          <label className="block text-sm font-semibold text-slate-800">
            {text({ id: 'Frekuensi buang air besar', zh: '排便次數' ,en: "Bowel movement frequency" })}
          </label>
          <input
            type="number"
            min="0"
            step="1"
            value={formData.defecationCount}
            onChange={e => handleInputChange('defecationCount', e.target.value)}
            // 為什麼：placeholder 也是畫面上的系統文字，不能寫死中文，否則印尼文／英文使用者會在輸入框看到中文（#1094）。
            placeholder={text({ id: 'Contoh: 1', zh: '例：1', en: 'e.g. 1' })}
            className="mt-1 w-full rounded-xl border-2 border-control-border px-3 py-2.5"
          />
        </div>

        <div>
          <label className="block text-sm font-semibold text-slate-800">
            {/* 糞便評分與各選項英文修正 */}
            {text({ id: 'Skor kesehatan feses (1-5)', zh: '糞便評分 (1-5)' ,en: "Stool consistency score (1-5)" })}
          </label>
          <p className="mt-1 text-xs text-slate-500">
            {text({ id: '1=diare, 3=normal, 5=sembelit', zh: '1=腹瀉, 3=正常, 5=便秘' ,en: "1=diarrhea, 3=normal, 5=constipation" })}
          </p>
          <select
            value={formData.stoolScore}
            onChange={e => handleInputChange('stoolScore', e.target.value)}
            className="mt-2 w-full rounded-xl border-2 border-control-border px-3 py-2.5"
          >
            <option value="">{text({ id: '(Opsional)', zh: '（可不填）' ,en: "(Optional)" })}</option>
            <option value="1">1 - {text({ id: 'Diare', zh: '腹瀉' ,en: "Diarrhea" })}</option>
            <option value="2">2 - {text({ id: 'Lembek', zh: '軟便' ,en: "Soft stool" })}</option>
            <option value="3">3 - {text({ id: 'Normal', zh: '正常' ,en: "Normal" })}</option>
            <option value="4">4 - {text({ id: 'Keras', zh: '硬便' ,en: "Hard stool" })}</option>
            <option value="5">5 - {text({ id: 'Sembelit', zh: '便秘' ,en: "Constipated" })}</option>
          </select>
        </div>

        <div>
          <label className="block text-sm font-semibold text-slate-800">
            {text({ id: 'Frekuensi muntah', zh: '嘔吐次數' ,en: "Vomiting frequency" })}
          </label>
          <input
            type="number"
            min="0"
            step="1"
            value={formData.vomitingCount}
            onChange={e => handleInputChange('vomitingCount', e.target.value)}
            placeholder={text({ id: 'Contoh: 0', zh: '例：0', en: 'e.g. 0' })}
            className="mt-1 w-full rounded-xl border-2 border-control-border px-3 py-2.5"
          />
        </div>

        {message && (
          <p className={`text-sm ${status === 'err' ? 'text-red-600' : 'text-emerald-700'}`}>
            {message}
          </p>
        )}

        <button
          type="submit"
          disabled={status === 'saving' || status === 'loading' || loadError}
          className="w-full rounded-xl bg-brand-700 px-4 py-3 text-sm font-bold text-white disabled:opacity-60"
        >
          {text({ id: 'Simpan', zh: '儲存' ,en: "Save" })}
        </button>
      </form>

      {/* 今天的輸入與過去的變化放在同一個模組，避免回顧時遺失目前病人的上下文。 */}
      <ModuleTrendSection moduleId="petDigestion" titleId="pet-digestion-trend-title">
        {days => <PetTrendPanel kind="digestion" patientId={patientId} days={days} refreshKey={todayRecord ? `${todayRecord.id}:${todayRecord.defecation_count}:${todayRecord.stool_score}:${todayRecord.vomiting_count}:${todayRecord.updated_at}` : ''} />}
      </ModuleTrendSection>
    </section>
  )
}
