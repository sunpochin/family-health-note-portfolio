/*
檔案用途：建置期動態產生 iOS Universal Links（apple-app-site-association）與 Android App Links（assetlinks.json）設定內容的純函式。
所在層：src/lib 共用建置設定層；純資料轉換與格式驗證，由 vite.config.ts 在伺服器建置期呼叫，不注入前端 bundle。
主要關聯：src/lib/publicRoutes.ts（TOKEN_ENTRY_ROUTE_PATHS 單一來源）、src/lib/nativeAppLinks.ts、vite.config.ts、vercel.json（issue #820）。
*/
import { TOKEN_ENTRY_ROUTE_PATHS } from './publicRoutes'

export const DEFAULT_NATIVE_APP_BUNDLE_ID = 'com.sunpochin.familyhealthnote'
export const WELL_KNOWN_AASA_FILENAME = '.well-known/apple-app-site-association'
export const WELL_KNOWN_ASSETLINKS_FILENAME = '.well-known/assetlinks.json'
export const WELL_KNOWN_APP_LINK_FILES = [
  WELL_KNOWN_AASA_FILENAME,
  WELL_KNOWN_ASSETLINKS_FILENAME,
] as const

// Apple Team ID 固定為 10 碼大寫英數；Bundle ID／Android package name 至少兩段反向網域。
const APPLE_TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/
const BUNDLE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/
const ANDROID_SHA256_FINGERPRINT_PATTERN = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/i

export type AppleAppSiteAssociation = {
  applinks: {
    details: ReadonlyArray<{
      appIDs: readonly string[]
      components: ReadonlyArray<{ '/': string }>
    }>
  }
}

export type AndroidAssetLinkStatement = {
  relation: readonly ['delegate_permission/common.handle_all_urls']
  target: {
    namespace: 'android_app'
    package_name: string
    sha256_cert_fingerprints: readonly string[]
  }
}

export type WellKnownAppLinksInput = {
  /** 無 VITE_ 前綴的建置期 Apple Team ID；未設定時輸出空 details 陣列。 */
  appleTeamId?: string
  /** 雙平台共用的應用程式識別碼（預設對齊 capacitor.config.ts 的 appId）。 */
  bundleId?: string
  /** 逗號分隔的 Android 簽章憑證 SHA-256 指紋；未設定時輸出空陣列。 */
  androidSha256CertFingerprints?: string
  /**
   * 是否允許輸出真實 App 綁定宣告。
   * 為什麼預設由 vite.config.ts 依 environment === 'production' 控制：staging 與 production 共用同一個 bundle ID，
   * 若 Vercel 專案變數誤勾選到 Preview／Staging，關閉此開關可防止正式版手機誤攔截 staging 測試連結。
   */
  enabled?: boolean
}

function resolveValidatedBundleId(rawBundleId?: string): string {
  const trimmed = rawBundleId?.trim()
  const candidate = trimmed && trimmed.length > 0 ? trimmed : DEFAULT_NATIVE_APP_BUNDLE_ID
  if (!BUNDLE_ID_PATTERN.test(candidate)) {
    throw new Error(`[wellKnownAppLinks] 無效的 NATIVE_APP_BUNDLE_ID 格式：${candidate}`)
  }
  return candidate
}

/**
 * 產生 iOS Universal Links 的 AASA JSON 結構。
 * 為什麼未設定 APPLE_TEAM_ID 時仍輸出 `{"applinks":{"details":[]}}` 而非省略檔案：
 * 確保 `/.well-known/apple-app-site-association` 在所有環境皆穩定回傳 200 application/json，
 * 不會落入 404 或被瀏覽器誤判，同時明確向 iOS `swcd` 宣告該網域未綁定任何 App。
 */
export function buildAppleAppSiteAssociation(input: WellKnownAppLinksInput = {}): AppleAppSiteAssociation {
  if (input.enabled === false) {
    return { applinks: { details: [] } }
  }
  const teamId = input.appleTeamId?.trim() ?? ''
  if (!teamId) {
    return { applinks: { details: [] } }
  }
  // 一旦在允許啟用的建置環境提供了非空值卻格式錯誤，必須直接中斷建置（fail loudly），避免因手誤少打一碼而靜默部署空 AASA。
  if (!APPLE_TEAM_ID_PATTERN.test(teamId)) {
    throw new Error('[wellKnownAppLinks] APPLE_TEAM_ID 必須為 10 碼大寫英數字元（例如 ABCDE12345）')
  }
  const bundleId = resolveValidatedBundleId(input.bundleId)
  return {
    applinks: {
      details: [
        {
          appIDs: [`${teamId}.${bundleId}`],
          // 路徑直接取自 TOKEN_ENTRY_ROUTE_PATHS，與 nativeAppLinks.ts 及 vercel.json X-Robots-Tag 鎖定同源，不放行首頁或一般公開頁。
          components: TOKEN_ENTRY_ROUTE_PATHS.map(path => ({ '/': path })),
        },
      ],
    },
  }
}

/**
 * 產生 Android App Links 的 assetlinks.json 結構。
 * Android 網域驗證本身只核對網域與簽章指紋，實際允許攔截的三條路徑由 AndroidManifest.xml 的 `android:path` 精確限制。
 */
export function buildAndroidAssetLinks(input: WellKnownAppLinksInput = {}): AndroidAssetLinkStatement[] {
  if (input.enabled === false) {
    return []
  }
  const rawFingerprints = input.androidSha256CertFingerprints?.trim() ?? ''
  if (!rawFingerprints) {
    return []
  }
  const fingerprints: string[] = []
  for (const part of rawFingerprints.split(',')) {
    const candidate = part.trim().toUpperCase()
    if (!candidate) continue
    if (!ANDROID_SHA256_FINGERPRINT_PATTERN.test(candidate)) {
      throw new Error('[wellKnownAppLinks] ANDROID_APP_LINKS_SHA256_CERT_FINGERPRINTS 必須為冒號分隔的 32-byte SHA-256 hex 指紋')
    }
    if (!fingerprints.includes(candidate)) {
      fingerprints.push(candidate)
    }
  }
  if (fingerprints.length === 0) {
    return []
  }
  const bundleId = resolveValidatedBundleId(input.bundleId)
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: bundleId,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ]
}

export function buildWellKnownAppLinkAssets(input: WellKnownAppLinksInput = {}): {
  aasaJson: string
  assetLinksJson: string
} {
  return {
    aasaJson: JSON.stringify(buildAppleAppSiteAssociation(input), null, 2) + '\n',
    assetLinksJson: JSON.stringify(buildAndroidAssetLinks(input), null, 2) + '\n',
  }
}
