/*
檔案用途：顯示家健錄公開支援中心（/support），供 App Store Support URL、照護者與家屬查詢聯絡管道、常見問題與隱私／刪帳入口。
所在層：src/features/system-admin/pages 公開頁面層；未登入也能閱讀，不會讀取任何照護資料或放置真實個資。
主要關聯：PublicRouteSwitch.tsx（路由掛載）、src/lib/publicRoutes.ts（預渲染與 sitemap）、accountDeletionDisclosure.ts（刪帳說明）、appInfo.ts（品牌與公開聯絡網址）。
*/
import { useI18n, type LocalizedText } from '../../../lib/i18n'
import { LanguageSwitcher } from '../../../components/ui/LanguageSwitcher'
import { ReleaseVersion } from '../../../components/system/ReleaseVersion'
import { Icon } from '../../../components/ui/Icon'
import { APP_AUTHOR_URL } from '../../../lib/appInfo'
import { ACCOUNT_DELETION_DISCLOSURE } from '../accountDeletionDisclosure'

const APP_ISSUES_URL = 'https://github.com/sunpochin/family-health-note/issues'

type FaqItem = {
  key: string
  question: LocalizedText
  answer: LocalizedText
}

const FAQ_ITEMS: ReadonlyArray<FaqItem> = [
  {
    key: 'demo',
    question: {
      id: 'Bagaimana cara mencoba aplikasi tanpa masuk akun?',
      zh: '如何免登入先試用家健錄？',
      en: 'How can I try the app without signing in?',
    },
    answer: {
      id: 'Buka mode demo di /demo untuk melihat contoh data fiktif tekanan darah, obat, dan perawatan harian di perangkat Anda tanpa membuat akun.',
      zh: '您可以直接前往 /demo 展示模式，使用本機虛構長輩資料體驗血壓、用藥與每日照護紀錄，無需建立帳號。',
      en: 'Open /demo to explore blood pressure, medication, and daily care workflows with fictional sample data stored locally without creating an account.',
    },
  },
  {
    key: 'signin-language',
    question: {
      id: 'Bagaimana cara masuk dan mengganti bahasa?',
      zh: '如何登入以及切換介面語言？',
      en: 'How do I sign in and switch languages?',
    },
    answer: {
      id: 'Anda dapat masuk menggunakan akun Google atau akun Apple (di iOS), lalu mengganti bahasa antara Bahasa Indonesia, Mandarin Tradisional, dan Inggris di bagian atas halaman atau di Pengaturan.',
      zh: '您可以使用 Google 帳號或 Sign in with Apple（iOS）登入，並隨時透過頁面上方語言切換器或「設定」在繁體中文、印尼文與英文之間切換。',
      en: 'You can sign in with Google or Sign in with Apple (on iOS), and switch between Traditional Chinese, Indonesian, and English anytime from the top language switcher or Settings.',
    },
  },
  {
    key: 'care-sharing',
    question: {
      id: 'Bagaimana keluarga dan pengasuh berbagi catatan dengan aman?',
      zh: '家人與看護如何安全共用照護紀錄？',
      en: 'How do family members and caregivers share records safely?',
    },
    answer: {
      id: 'Pemilik keluarga dapat membuat tautan undangan khusus pengasuh atau penerima perawatan. Akses data selalu dibatasi berdasarkan izin pasien yang disetujui secara eksplisit.',
      zh: '家庭管理員可建立一次性的照護者或被照顧者邀請連結，所有資料存取皆嚴格依據已核准的照護對象權限控管。',
      en: 'Household owners can generate one-time caregiver or care-recipient invitation links. Data access is strictly scoped to explicitly approved care-recipient permissions.',
    },
  },
  {
    key: 'medical-disclaimer',
    question: {
      id: 'Apakah peringatan di aplikasi merupakan diagnosis medis?',
      zh: '系統上的警示或分級標籤算是醫療診斷嗎？',
      en: 'Are in-app alerts or labels considered a medical diagnosis?',
    },
    answer: {
      id: 'Bukan. Family Health Note adalah alat bantu pencatatan harian dan bukan perangkat medis. Selalu konsultasikan dengan dokter sebelum mengubah dosis obat atau rencana perawatan.',
      zh: '不是。家健錄僅為日常健康紀錄與照護輔助工具，並非醫療器材。調整任何藥物劑量或療程前，請務必諮詢專業醫師。',
      en: 'No. Family Health Note is a daily care logging aid, not a medical device. Always consult a qualified doctor before changing any medication dose or care plan.',
    },
  },
]

export function SupportPage() {
  const { text } = useI18n()

  const goHome = () => {
    window.location.href = '/'
  }

  return (
    <div className="min-h-dvh bg-slate-50 text-slate-900">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white px-4 py-3 shadow-xs">
        <div className="mx-auto flex max-w-2xl items-center justify-between">
          <button
            onClick={goHome}
            className="flex min-h-11 items-center gap-1 text-sm font-bold text-slate-700 hover:text-slate-900 active:text-brand-700"
          >
            <span>←</span>
            <span>{text({ id: 'Kembali ke Beranda', zh: '返回首頁', en: 'Back to Home' })}</span>
          </button>
          <LanguageSwitcher />
        </div>
      </header>

      <main className="mx-auto max-w-2xl px-5 py-8">
        <article className="space-y-6 rounded-3xl border border-slate-200 bg-white p-6 shadow-sm md:p-8">
          <div>
            <span className="inline-flex items-center gap-1.5 rounded-lg bg-brand-50 px-2.5 py-1 text-xs font-extrabold text-brand-700">
              <Icon name="help-circle" className="h-3.5 w-3.5" />
              <span>{text({ id: 'Bantuan & Dukungan', zh: '支援與協助', en: 'Support & Help' })}</span>
            </span>
            <h1 className="mt-2 text-2xl font-black tracking-tight text-slate-900 md:text-3xl">
              {text({
                id: 'Pusat Dukungan Family Health Note',
                zh: '家健錄支援中心',
                en: 'Family Health Note Support',
              })}
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-slate-600">
              {text({
                id: 'Temukan saluran kontak resmi, jawaban atas pertanyaan umum, serta informasi privasi dan penghapusan akun untuk aplikasi web dan iOS.',
                zh: '提供家健錄網頁版與 iOS 應用程式的官方聯絡管道、常見問題解答，以及隱私權與帳號刪除指引。',
                en: 'Find official contact channels, answers to frequently asked questions, and privacy or account deletion guidance for the web and iOS app.',
              })}
            </p>
          </div>

          <hr className="border-slate-100" />

          {/* 1. 聯絡管道（不放真實個人 email 或電話，統一導向公開專案與作者頁面） */}
          <section className="space-y-3">
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
              <Icon name="globe" className="h-4 w-4 text-brand-600" />
              <span>1. {text({ id: 'Saluran Kontak', zh: '聯絡管道', en: 'Contact Channels' })}</span>
            </h2>
            <p className="text-sm leading-relaxed text-slate-600">
              {text({
                id: 'Jika Anda mengalami kendala teknis, menemukan bug, atau memiliki masukan fitur, silakan hubungi pengembang melalui saluran resmi berikut:',
                zh: '若您遇到操作問題、發現系統異常或有功能建議，請透過以下公開管道聯繫維護團隊：',
                en: 'If you encounter technical problems, bugs, or have feature feedback, please reach out through the official channels below:',
              })}
            </p>
            <div className="flex flex-col gap-2 rounded-2xl border border-slate-200 bg-slate-50 p-4">
              <a
                href={APP_ISSUES_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-brand-700 underline"
              >
                <Icon name="info" className="h-4 w-4 shrink-0" />
                <span>{text({ id: 'Laporkan Masalah di GitHub', zh: 'GitHub Issues 問題回報', en: 'Report a Problem on GitHub' })}</span>
              </a>
              <a
                href={APP_AUTHOR_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-brand-700 underline"
              >
                <Icon name="user" className="h-4 w-4 shrink-0" />
                <span>{text({ id: 'Situs Resmi Pengembang', zh: '開發者個人網站', en: 'Developer Official Website' })}</span>
              </a>
            </div>
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm leading-relaxed text-amber-900">
              <p className="font-bold">
                <Icon name="alert-triangle" className="mr-1.5 inline-block h-4 w-4 align-text-bottom" />
                {text({
                  id: 'Demi keamanan privasi keluarga, jangan cantumkan data kesehatan asli, nama lengkap pasien, foto, atau token akun saat mengirim laporan publik.',
                  zh: '為保護家人隱私，公開回報問題時請勿附上真實健康數值、病患全名、照片或任何帳號憑證。',
                  en: 'To protect family privacy, please never include real health readings, patient full names, photos, or account tokens in public issue reports.',
                })}
              </p>
            </div>
          </section>

          {/* 2. 常見問題 */}
          <section className="space-y-3">
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
              <Icon name="help-circle" className="h-4 w-4 text-brand-600" />
              <span>2. {text({ id: 'Pertanyaan Umum (FAQ)', zh: '常見問題 (FAQ)', en: 'Frequently Asked Questions' })}</span>
            </h2>
            <div className="space-y-3">
              {FAQ_ITEMS.map(item => (
                <div key={item.key} className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 space-y-1.5">
                  <h3 className="text-sm font-bold text-slate-900">{text(item.question)}</h3>
                  <p className="text-sm leading-relaxed text-slate-600">{text(item.answer)}</p>
                </div>
              ))}
            </div>
          </section>

          {/* 3. 隱私權與帳號刪除入口 */}
          <section className="space-y-3">
            <h2 className="flex items-center gap-2 text-base font-bold text-slate-900">
              <Icon name="lock" className="h-4 w-4 text-brand-600" />
              <span>3. {text({ id: 'Privasi & Penghapusan Akun', zh: '隱私權與帳號刪除入口', en: 'Privacy & Account Deletion' })}</span>
            </h2>
            <p className="text-sm leading-relaxed text-slate-600">
              {text(ACCOUNT_DELETION_DISCLOSURE)}
            </p>
            <div className="flex flex-wrap gap-x-5 gap-y-1 border-t border-slate-100 pt-3">
              <a href="/privacy" className="inline-flex min-h-11 items-center text-sm font-semibold text-brand-700 underline">
                {text({ id: 'Kebijakan Privasi', zh: '隱私權政策', en: 'Privacy Policy' })}
              </a>
              <a href="/terms" className="inline-flex min-h-11 items-center text-sm font-semibold text-brand-700 underline">
                {text({ id: 'Syarat Layanan', zh: '服務條款', en: 'Terms of Service' })}
              </a>
              <a href="/health-data-notice" className="inline-flex min-h-11 items-center text-sm font-semibold text-brand-700 underline">
                {text({ id: 'Pemberitahuan Data Kesehatan', zh: '個人資料蒐集告知事項', en: 'Health Data Notice' })}
              </a>
              <a href="/demo" className="inline-flex min-h-11 items-center text-sm font-semibold text-brand-700 underline">
                {text({ id: 'Coba Mode Demo', zh: '免登入體驗展示模式', en: 'Try Demo Mode' })}
              </a>
            </div>
          </section>

          <section className="border-t border-slate-100 pt-5 text-sm text-slate-600">
            <ReleaseVersion />
          </section>
        </article>
      </main>
    </div>
  )
}
