/*
檔案用途：記錄寵物飲水量、排尿與貓砂尿塊數，協助監測泌尿系統健康（如慢性腎病）。
所在層：src/features/pet-care/pages；提供液體管理照護流程。
主要關聯：DailyCarePage、PetLiquidIntakeRecord 與 Supabase pet_liquid_intake_records（每個病人每天只有一筆，UNIQUE patient_id+recorded_date）。
*/
import { lazy, useEffect, useRef, useState } from 'react'
import { ModuleTrendSection } from '../../../components/daily-care/ModuleTrendSection'
import { useI18n } from '../../../lib/i18n'
import { supabase } from '../../../lib/supabase'
import { calendarDateKey } from '../../../lib/careDay'
import { isDemoMode, readDemoPetLiquidIntakeRecord, saveDemoPetLiquidIntakeRecord } from '../../../lib/demoStorage'
import type { PetLiquidIntakeRecord } from '../../../types/database'

// 圖表只在照護者展開回顧時才載入，避免今天的輸入頁每次開啟都先下載較重的圖表套件。
const PetTrendPanel = lazy(() => import('../components/PetTrendPanel').then(module => ({ default: module.PetTrendPanel })))

interface FormData {
  waterIntakeMl: number | ''
  urinationCount: number | ''
  litterBoxUrineClumps: number | ''
}

const EMPTY_FORM: FormData = { waterIntakeMl: '', urinationCount: '', litterBoxUrineClumps: '' }

export function PetLiquidIntakePage({ patientId, userEmail }: {
  patientId: string
  patientName?: string
  userEmail?: string
}) {
  const { text } = useI18n()
  const [formData, setFormData] = useState<FormData>(EMPTY_FORM)
  // 今天已有的那一筆紀錄；有值時代表送出要走 update，避免違反 UNIQUE(patient_id, recorded_date)。
  const [todayRecord, setTodayRecord] = useState<PetLiquidIntakeRecord | null>(null)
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
      const record = readDemoPetLiquidIntakeRecord(patientId)
      setTodayRecord(record)
      setFormData(record
        ? { waterIntakeMl: record.water_intake_ml ?? '', urinationCount: record.urination_count ?? '', litterBoxUrineClumps: record.litter_box_urine_clumps ?? '' }
        : EMPTY_FORM)
      setStatus('idle')
      return () => {
        cancelled = true
        patientEpochRef.current += 1
        clearResetTimer()
      }
    }
    void supabase.from('pet_liquid_intake_records')
      .select('*')
      .eq('patient_id', patientId)
      .eq('recorded_date', calendarDateKey())
      .maybeSingle()
      .then(({ data, error }) => {
        if (cancelled) return
        if (error) {
          console.error('[pet liquid intake load error]', error)
          // 讀取失敗時明確保持空資料並停用儲存，避免照護者誤覆蓋或重複建立今日紀錄。
          setTodayRecord(null)
          setFormData(EMPTY_FORM)
          setLoadError(true)
          setStatus('err')
          setMessage(text({ id: 'Tidak dapat memuat data.', zh: '暫時無法讀取資料。' ,en: 'Unable to load data right now.' }))
          return
        }
        const record = data as PetLiquidIntakeRecord | null
        setLoadError(false)
        setTodayRecord(record)
        setFormData(record
          ? { waterIntakeMl: record.water_intake_ml ?? '', urinationCount: record.urination_count ?? '', litterBoxUrineClumps: record.litter_box_urine_clumps ?? '' }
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

    if (formData.waterIntakeMl === '' && formData.urinationCount === '' && formData.litterBoxUrineClumps === '') {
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
      water_intake_ml: formData.waterIntakeMl === '' ? null : formData.waterIntakeMl,
      urination_count: formData.urinationCount === '' ? null : formData.urinationCount,
      litter_box_urine_clumps: formData.litterBoxUrineClumps === '' ? null : formData.litterBoxUrineClumps,
      recorded_by: userEmail.toLowerCase(),
    }

    if (isDemoMode()) {
      const record: PetLiquidIntakeRecord = { id: todayRecord?.id ?? `demo-pet-liquid-${Date.now()}`, notes: null, created_at: todayRecord?.created_at ?? new Date().toISOString(), updated_at: new Date().toISOString(), ...payload }
      saveDemoPetLiquidIntakeRecord(record)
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

    // 今天已有紀錄就更新同一筆，否則新增；更新條件補齊 patient_id，與 DB trigger 形成雙層防護（AGENTS.md § 3.5）。
    const request = todayRecord
      ? supabase.from('pet_liquid_intake_records').update(payload).eq('id', todayRecord.id).eq('patient_id', requestPatientId)
      : supabase.from('pet_liquid_intake_records').insert(payload)

    const { data, error } = await request.select('*').single()
    if (patientEpochRef.current !== requestEpoch || activePatientIdRef.current !== requestPatientId) return
    if (error) {
      console.error('[pet liquid intake save error]', error)
      setMessage(text({ id: 'Tidak dapat menyimpan. Coba lagi.', zh: '暫時無法儲存，請再試一次。' ,en: "Could not save. Please try again." }))
      setStatus('err')
      return
    }
    setTodayRecord(data as PetLiquidIntakeRecord)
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
            {text({ id: 'Asupan air (ml)', zh: '飲水量（毫升）' ,en: "Water intake (ml)" })}
          </label>
          <input
            type="number"
            min="0"
            step="50"
            value={formData.waterIntakeMl}
            onChange={e => handleInputChange('waterIntakeMl', e.target.value)}
            // 為什麼：placeholder 也是畫面上的系統文字，不能寫死中文，否則印尼文／英文使用者會在輸入框看到中文（#1094）。
            placeholder={text({ id: 'Contoh: 250', zh: '例：250', en: 'e.g. 250' })}
            className="mt-1 w-full rounded-xl border-2 border-control-border px-3 py-2.5"
          />
        </div>

        <div>
          <label className="block text-sm font-semibold text-slate-800">
            {text({ id: 'Frekuensi buang air kecil', zh: '排尿次數' ,en: "Urination frequency" })}
          </label>
          <input
            type="number"
            min="0"
            step="1"
            value={formData.urinationCount}
            onChange={e => handleInputChange('urinationCount', e.target.value)}
            placeholder={text({ id: 'Contoh: 4', zh: '例：4', en: 'e.g. 4' })}
            className="mt-1 w-full rounded-xl border-2 border-control-border px-3 py-2.5"
          />
        </div>

        <div>
          <label className="block text-sm font-semibold text-slate-800">
            {text({ id: 'Jumlah gumpalan urin di kotak pasir', zh: '貓砂盆尿塊數' ,en: "Litter box urine clumps" })}
          </label>
          <p className="mt-1 text-xs text-slate-500">
            {text({ id: '(Opsional) Untuk kucing dengan kotak pasir', zh: '（可不填）適用於使用貓砂盆的貓咪' ,en: "(Optional) For cats using a litter box" })}
          </p>
          <input
            type="number"
            min="0"
            step="1"
            value={formData.litterBoxUrineClumps}
            onChange={e => handleInputChange('litterBoxUrineClumps', e.target.value)}
            placeholder={text({ id: 'Contoh: 3', zh: '例：3', en: 'e.g. 3' })}
            className="mt-2 w-full rounded-xl border-2 border-control-border px-3 py-2.5"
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

      {/* 今天的輸入與過去的變化放在同一個模組，照護者不必跳到另一個分頁才能比較。 */}
      <ModuleTrendSection moduleId="petLiquidIntake" titleId="pet-liquid-intake-trend-title">
        {days => <PetTrendPanel kind="liquid" patientId={patientId} days={days} refreshKey={todayRecord ? `${todayRecord.id}:${todayRecord.water_intake_ml}:${todayRecord.urination_count}:${todayRecord.litter_box_urine_clumps}:${todayRecord.updated_at}` : ''} />}
      </ModuleTrendSection>
    </section>
  )
}
