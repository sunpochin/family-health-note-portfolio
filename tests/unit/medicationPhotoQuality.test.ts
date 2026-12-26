/*
檔案用途：驗證藥袋拍照本機清晰度與光線預檢（解析度、過暗、過曝、模糊、白底黑字反誤報與 Canvas fail-open）。
所在層：tests/unit；純單元測試，不發起網路請求。
主要關聯：src/lib/medication/medicationPhotoQuality.ts。
*/
import { afterEach, describe, expect, test } from 'bun:test'
import {
  analyzeRgbaPhotoQuality,
  evaluateDecodedImageQuality,
} from '../../src/lib/medication/medicationPhotoQuality'

function createRgbaBuffer(
  width: number,
  height: number,
  pixelAt: (x: number, y: number) => [number, number, number],
): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelAt(x, y)
      const idx = (y * width + x) * 4
      data[idx] = r
      data[idx + 1] = g
      data[idx + 2] = b
      data[idx + 3] = 255
    }
  }
  return data
}

const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')

afterEach(() => {
  if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument)
  else Reflect.deleteProperty(globalThis, 'document')
})

describe('analyzeRgbaPhotoQuality', () => {
  test('清晰高對比條紋影像通過品質預檢', () => {
    const rgba = createRgbaBuffer(64, 64, (x, y) => {
      // 模擬清晰印刷字邊緣的高頻黑白交替像素
      const v = (x + y) % 2 === 0 ? 230 : 30
      return [v, v, v]
    })
    const report = analyzeRgbaPhotoQuality(rgba, 64, 64, 1024, 768)
    expect(report.ok).toBe(true)
    expect(report.issues).toEqual([])
    expect(report.skippedPixelCheck).toBe(false)
  })

  test('白底黑字藥袋（85% 白底 + 15% 清晰黑字）不誤判過曝或模糊', () => {
    const rgba = createRgbaBuffer(64, 64, (x, y) => {
      const isTextStripe = y % 6 === 2 && x >= 8 && x <= 55
      const v = isTextStripe ? 15 : 245
      return [v, v, v]
    })
    const report = analyzeRgbaPhotoQuality(rgba, 64, 64, 900, 600)
    expect(report.ok).toBe(true)
    expect(report.issues).toEqual([])
    expect(report.metrics.meanLuminance).toBeGreaterThan(200)
    expect(report.metrics.luminanceStdDev).toBeGreaterThan(22)
  })

  test('模糊低頻灰階影像會檢出 too_blurry', () => {
    const rgba = createRgbaBuffer(64, 64, x => {
      // 極緩慢的水平漸層，幾乎沒有高頻邊緣
      const v = 120 + Math.floor(x / 4)
      return [v, v, v]
    })
    const report = analyzeRgbaPhotoQuality(rgba, 64, 64, 900, 600)
    expect(report.ok).toBe(false)
    expect(report.issues).toContain('too_blurry')
    expect(report.issues).not.toContain('too_dark')
    expect(report.issues).not.toContain('too_bright')
  })

  test('過暗影像會檢出 too_dark', () => {
    const rgba = createRgbaBuffer(64, 64, () => [20, 20, 20])
    const report = analyzeRgbaPhotoQuality(rgba, 64, 64, 900, 600)
    expect(report.ok).toBe(false)
    expect(report.issues).toContain('too_dark')
  })

  test('全白過曝低對比影像會檢出 too_bright', () => {
    const rgba = createRgbaBuffer(64, 64, () => [250, 250, 250])
    const report = analyzeRgbaPhotoQuality(rgba, 64, 64, 900, 600)
    expect(report.ok).toBe(false)
    expect(report.issues).toContain('too_bright')
  })

  test('低解析度影像會檢出 low_resolution', () => {
    const rgba = createRgbaBuffer(64, 64, (x, y) => ((x + y) % 2 === 0 ? [220, 220, 220] : [40, 40, 40]))
    const report = analyzeRgbaPhotoQuality(rgba, 64, 64, 200, 150)
    expect(report.ok).toBe(false)
    expect(report.issues).toEqual(['low_resolution'])
  })
})

describe('evaluateDecodedImageQuality fail-open 邊界', () => {
  test('當 canvas context 不提供 getImageData 時不拋錯且 fail-open（僅檢查解析度）', () => {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement: () => ({
          width: 0,
          height: 0,
          getContext: () => ({ drawImage() {} }),
        }),
      },
    })
    const okReport = evaluateDecodedImageQuality({} as CanvasImageSource, 900, 600)
    expect(okReport.ok).toBe(true)
    expect(okReport.skippedPixelCheck).toBe(true)
    expect(okReport.issues).toEqual([])

    const lowResReport = evaluateDecodedImageQuality({} as CanvasImageSource, 200, 150)
    expect(lowResReport.ok).toBe(false)
    expect(lowResReport.skippedPixelCheck).toBe(true)
    expect(lowResReport.issues).toEqual(['low_resolution'])
  })

  test('當 getImageData 拋出 SecurityError 時不阻擋辨識流程', () => {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement: () => ({
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage() {},
            getImageData() {
              throw new Error('SecurityError')
            },
          }),
        }),
      },
    })
    const report = evaluateDecodedImageQuality({} as CanvasImageSource, 900, 600)
    expect(report.ok).toBe(true)
    expect(report.skippedPixelCheck).toBe(true)
  })
})
