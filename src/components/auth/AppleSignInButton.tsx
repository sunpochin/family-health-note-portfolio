/*
檔案用途：呈現符合 Apple 規範之 Sign in with Apple 按鈕，支援 Web 與 Capacitor 原生殼的 Supabase PKCE OAuth。
所在層：src/components/auth；供公開登入頁與需要重新登入的邀請入口共用。
主要關聯：src/lib/auth.ts（Web OAuth）、src/lib/nativeAuth.ts（原生系統瀏覽器 OAuth）、LoginScreen.tsx。
*/
import { useState } from 'react'
import { signInWithAppleOAuth } from '../../lib/auth'
import { isNativeApp, startNativeAppleOAuth } from '../../lib/nativeAuth'
import { analyticsLoginEntry, trackEvent } from '../../lib/analytics'
import { useI18n, type Locale, type LocalizedText } from '../../lib/i18n'

type AppleSignInButtonProps = {
  locale: Locale
  onError: (message: LocalizedText | null) => void
}

const signInError: LocalizedText = {
  id: 'Login Apple gagal. Silakan coba lagi.',
  zh: 'Apple 登入失敗，請再試一次。',
  en: 'Apple sign in failed, please try again.',
}

function resolveWebAppleRedirectUrl(): string | undefined {
  if (typeof window === 'undefined') return undefined
  // 邀請頁（/join、/patient-invite）依賴 URL hash token；回程必須保留 path + hash，避免登入後遺失邀請憑證。
  const isInvitation = window.location.pathname === '/join' || window.location.pathname === '/patient-invite'
  return isInvitation
    ? `${window.location.origin}${window.location.pathname}${window.location.hash}`
    : `${window.location.origin}/`
}

export function AppleSignInButton({ locale, onError }: AppleSignInButtonProps) {
  const { text } = useI18n()
  const [signingIn, setSigningIn] = useState(false)
  const nativeApp = isNativeApp()

  const handleClick = async () => {
    if (signingIn) return
    setSigningIn(true)
    onError(null)
    try {
      if (nativeApp) {
        await startNativeAppleOAuth()
        // 原生流程在 PKCE code exchange 完成後才 resolve，此時才記錄登入成功。
        trackEvent('login_success', { locale, entry: analyticsLoginEntry() })
        return
      }
      const { error } = await signInWithAppleOAuth(resolveWebAppleRedirectUrl())
      if (error) {
        console.error('[apple oauth sign-in error]', error)
        onError(signInError)
        setSigningIn(false)
      }
    } catch {
      console.error('[apple sign-in failed]')
      // 不論取消或失敗都要解除 busy 狀態，避免按鈕永久鎖死。
      onError(signInError)
      setSigningIn(false)
    }
  }

  return (
    <div className="flex w-full flex-col items-center justify-center gap-2" data-testid="apple-sign-in-entry">
      <button
        type="button"
        disabled={signingIn}
        onClick={() => void handleClick()}
        className="inline-flex min-h-11 w-full max-w-[384px] items-center justify-center gap-2.5 rounded-full bg-black px-5 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-neutral-900 active:bg-neutral-800 disabled:cursor-wait disabled:opacity-60"
      >
        <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0 fill-current" aria-hidden="true">
          <path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z" />
        </svg>
        <span>{text({ id: 'Masuk dengan Apple', zh: '使用 Apple 登入', en: 'Sign in with Apple' })}</span>
      </button>
      {signingIn && (
        <p role="status" aria-live="polite" className="text-xs text-slate-500">
          {text({ id: 'Menyelesaikan login…', zh: '正在完成登入…', en: 'Completing sign in...' })}
        </p>
      )}
    </div>
  )
}
