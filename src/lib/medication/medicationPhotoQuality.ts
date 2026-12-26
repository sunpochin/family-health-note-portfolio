/*
檔案用途：藥袋拍照送出 Gemini AI 辨識前的純瀏覽器本機品質預檢（解析度、亮度／過曝、Laplacian 銳利度）與單次解碼壓縮。
所在層：src/lib/medication；純前端像素運算，不發起任何網路請求，也不留存或上傳圖片。
主要關聯：src/lib/imageCompression.ts（共用 decodeImage／detectWebpEncodeSupport／renderCompressedImage）、
src/features/medication/components/MedicationAiDraftSection.tsx（攔截模糊／過暗照片以節省每日 AI 配額）、
tests/unit/medicationPhotoQuality.test.ts。
*/
import {
  decodeImage,
  detectWebpEncodeSupport,
  IMAGE_CONTENT_TYPE_BY_EXTENSION,
  renderCompressedImage,
  type ImageExtension,
} from '../imageCompression'

export type PhotoQualityIssue = 'low_resolution' | 'too_blurry' | 'too_dark' | 'too_bright'

export interface PhotoQualityMetrics {
  width: number
  height: number
  meanLuminance: number | null
  luminanceStdDev: number | null
  laplacianVariance: number | null
}

export interface PhotoQualityReport {
  ok: boolean
  issues: PhotoQualityIssue[]
  // 當執行環境不支援 getImageData（例如隱私瀏覽器限制 readback 或測試環境的極簡假 canvas）時採 fail-open，
  // 只保留解析度判定而不阻擋照護者送出辨識。
  skippedPixelCheck: boolean
  metrics: PhotoQualityMetrics
}

export interface PreparedMedicationDraftPhoto {
  blob: Blob
  contentType: string
  quality: PhotoQualityReport
}

export const MIN_PHOTO_SHORT_EDGE_PX = 320
export const MIN_PHOTO_LONG_EDGE_PX = 480
export const ANALYSIS_MAX_DIMENSION_PX = 256
export const BLUR_LAPLACIAN_VARIANCE_THRESHOLD = 45
export const DARK_LUMINANCE_THRESHOLD = 45
// 過曝須同時滿足「平均極亮」與「標準差極低（細節被白光吃掉）」：台灣藥袋多為白紙黑字，
// 正常白底藥袋平均亮度也很高，但黑字邊緣會拉高標準差，雙重門檻可避免白底黑字誤報過曝。
export const OVEREXPOSED_LUMINANCE_THRESHOLD = 235
export const OVEREXPOSED_STDDEV_THRESHOLD = 22

function checkResolution(width: number, height: number): PhotoQualityIssue[] {
  const shortEdge = Math.min(width, height)
  const longEdge = Math.max(width, height)
  if (shortEdge < MIN_PHOTO_SHORT_EDGE_PX || longEdge < MIN_PHOTO_LONG_EDGE_PX) {
    return ['low_resolution']
  }
  return []
}

function buildSkippedPixelReport(width: number, height: number, issues: PhotoQualityIssue[]): PhotoQualityReport {
  return {
    ok: issues.length === 0,
    issues,
    skippedPixelCheck: true,
    metrics: {
      width,
      height,
      meanLuminance: null,
      luminanceStdDev: null,
      laplacianVariance: null,
    },
  }
}

/**
 * 對 RGBA 像素陣列計算平均亮度、亮度標準差與 4 鄰域離散拉普拉斯變異數，
 * 回傳可直接用於 UI 提示與單元測試的品質報告。
 */
export function analyzeRgbaPhotoQuality(
  rgba: Uint8ClampedArray,
  sampleWidth: number,
  sampleHeight: number,
  originalWidth: number,
  originalHeight: number,
): PhotoQualityReport {
  const issues = checkResolution(originalWidth, originalHeight)
  const pixelCount = sampleWidth * sampleHeight
  if (sampleWidth <= 0 || sampleHeight <= 0 || rgba.length < pixelCount * 4) {
    return buildSkippedPixelReport(originalWidth, originalHeight, issues)
  }

  const luminance = new Float64Array(pixelCount)
  let lumSum = 0
  let lumSqSum = 0
  for (let i = 0; i < pixelCount; i++) {
    const offset = i * 4
    const y = 0.299 * rgba[offset] + 0.587 * rgba[offset + 1] + 0.114 * rgba[offset + 2]
    luminance[i] = y
    lumSum += y
    lumSqSum += y * y
  }

  const meanLuminance = lumSum / pixelCount
  const luminanceVariance = Math.max(0, lumSqSum / pixelCount - meanLuminance * meanLuminance)
  const luminanceStdDev = Math.sqrt(luminanceVariance)

  if (meanLuminance < DARK_LUMINANCE_THRESHOLD) {
    issues.push('too_dark')
  } else if (meanLuminance > OVEREXPOSED_LUMINANCE_THRESHOLD && luminanceStdDev < OVEREXPOSED_STDDEV_THRESHOLD) {
    issues.push('too_bright')
  }

  let laplacianVariance: number | null = null
  if (sampleWidth >= 3 && sampleHeight >= 3) {
    let lapSum = 0
    let lapSqSum = 0
    const innerCount = (sampleWidth - 2) * (sampleHeight - 2)
    for (let y = 1; y < sampleHeight - 1; y++) {
      const rowOffset = y * sampleWidth
      for (let x = 1; x < sampleWidth - 1; x++) {
        const idx = rowOffset + x
        const response =
          4 * luminance[idx]
          - luminance[idx - 1]
          - luminance[idx + 1]
          - luminance[idx - sampleWidth]
          - luminance[idx + sampleWidth]
        lapSum += response
        lapSqSum += response * response
      }
    }
    const lapMean = lapSum / innerCount
    laplacianVariance = Math.max(0, lapSqSum / innerCount - lapMean * lapMean)
    if (laplacianVariance < BLUR_LAPLACIAN_VARIANCE_THRESHOLD) {
      issues.push('too_blurry')
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    skippedPixelCheck: false,
    metrics: {
      width: originalWidth,
      height: originalHeight,
      meanLuminance,
      luminanceStdDev,
      laplacianVariance,
    },
  }
}

/**
 * 將已解碼的影像縮放至分析小圖並讀取像素評估品質；
 * 若環境無法 readback 像素（如 Canvas 權限受限或極簡測試替身），採 fail-open 只檢查解析度。
 */
export function evaluateDecodedImageQuality(
  source: CanvasImageSource,
  width: number,
  height: number,
): PhotoQualityReport {
  const resolutionIssues = checkResolution(width, height)
  if (width <= 0 || height <= 0 || typeof document === 'undefined') {
    return buildSkippedPixelReport(width, height, resolutionIssues)
  }

  try {
    const maxEdge = Math.max(width, height)
    const scale = Math.min(1, ANALYSIS_MAX_DIMENSION_PX / maxEdge)
    const sampleWidth = Math.max(1, Math.round(width * scale))
    const sampleHeight = Math.max(1, Math.round(height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = sampleWidth
    canvas.height = sampleHeight
    const context = canvas.getContext('2d') as (CanvasRenderingContext2D & {
      getImageData?: (sx: number, sy: number, sw: number, sh: number) => { data: Uint8ClampedArray }
    }) | null
    if (!context || typeof context.getImageData !== 'function') {
      return buildSkippedPixelReport(width, height, resolutionIssues)
    }
    context.drawImage(source, 0, 0, sampleWidth, sampleHeight)
    const imageData = context.getImageData(0, 0, sampleWidth, sampleHeight)
    if (!imageData?.data) {
      return buildSkippedPixelReport(width, height, resolutionIssues)
    }
    return analyzeRgbaPhotoQuality(imageData.data, sampleWidth, sampleHeight, width, height)
  } catch {
    return buildSkippedPixelReport(width, height, resolutionIssues)
  }
}

/**
 * 在單次圖片解碼週期內同時完成本機品質預檢與壓縮，避免重複解碼浪費記憶體與時間。
 */
export async function prepareMedicationDraftPhoto(
  file: File,
  maxDimension: number,
  maxBytes: number,
): Promise<PreparedMedicationDraftPhoto> {
  if (!file.type.startsWith('image/')) throw new Error('photo_type_not_supported')
  const decoded = await decodeImage(file)
  try {
    const quality = evaluateDecodedImageQuality(decoded.source, decoded.width, decoded.height)
    const extension: ImageExtension = (await detectWebpEncodeSupport()) ? 'webp' : 'jpg'
    const contentType = IMAGE_CONTENT_TYPE_BY_EXTENSION[extension]
    const blob = await renderCompressedImage(
      decoded.source,
      decoded.width,
      decoded.height,
      maxDimension,
      maxBytes,
      0.78,
      contentType,
    )
    return { blob, contentType, quality }
  } finally {
    decoded.cleanup()
  }
}
