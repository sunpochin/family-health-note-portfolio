/*
檔案用途：把登入者目前 App 語言同步為個人照護 Telegram 通知語言。
所在層：src/hooks；只同步帳號偏好，不改照護資料。
主要關聯：App.tsx、i18n.tsx、user_settings.notification_locale 與 careRecordNotification.ts。
*/
import { useEffect } from 'react'
import type { Locale } from '../lib/i18n'
import { supabase } from '../lib/supabase'

export function useNotificationLocale(userId: string | undefined, locale: Locale, demo: boolean) {
  useEffect(() => {
    if (!userId || demo) return
    // 恢復前景也重試；只 sparse upsert 自己的偏好，不能覆蓋其他設定。
    const sync = () => {
      void supabase.from('user_settings').upsert({ user_id: userId, notification_locale: locale }, { onConflict: 'user_id' })
        .then(({ error }) => { if (error) console.warn('[notification_locale_sync_failed]') })
    }
    sync()
    window.addEventListener('focus', sync)
    return () => window.removeEventListener('focus', sync)
  }, [userId, locale, demo])
}
