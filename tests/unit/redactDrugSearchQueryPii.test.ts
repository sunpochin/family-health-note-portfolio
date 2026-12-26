/*
檔案用途：驗證藥品公開目錄檢索前之雙層 PII 遮蔽、Modulo-10 身分證／居留證驗證、台灣 10 碼健保藥碼防誤殺與 80 字長度硬上限。
所在層：tests/unit 單元測試層。
主要關聯：src/lib/medication/redactDrugSearchQueryPii.ts、src/lib/medication/medicationCatalog.ts。
*/
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeMedicationQuery } from '../../src/lib/medication/medicationCatalog'
import {
  inspectDrugSearchQueryPii,
  isProtectedNhiDrugCode,
  isValidTaiwanIdOrArcChecksum,
  isValidTwLegacyArc,
  MAX_DRUG_SEARCH_INPUT_SCAN_LENGTH,
  MAX_DRUG_SEARCH_QUERY_LENGTH,
  normalizeDrugSearchQuery,
  redactDrugSearchQueryPii,
} from '../../src/lib/medication/redactDrugSearchQueryPii'

describe('redactDrugSearchQueryPii & Taiwan NHI drug code safeguard', () => {
  test('normalizeDrugSearchQuery matches normalizeMedicationQuery across trilingual & full-width inputs', () => {
    const samples = [
      '  Norvasc ５毫克  ',
      'Amlodipine 10 milligrams tablet',
      'Obat tekanan darah tinggi — putih bulat 5mg',
      '衛署藥製字第037344號‐100mg',
    ]
    for (const sample of samples) {
      expect(normalizeDrugSearchQuery(sample)).toBe(normalizeMedicationQuery(sample))
    }
  })

  test('validates official Taiwan National ID, New UI Resident ID, and Legacy ARC Modulo-10 checksums including I/O/W/Z letters', () => {
    expect(isValidTaiwanIdOrArcChecksum('A123456789')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('a123456789')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('I100000003')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('O200000006')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('W100000001')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('Z200000004')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('A123456780')).toBe(false)

    expect(isValidTaiwanIdOrArcChecksum('A800000014')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('F900000011')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('F900000019')).toBe(false)

    expect(isValidTaiwanIdOrArcChecksum('AD12345680')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('AC01234567')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('FC01234562')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('FC01234569')).toBe(false)
  })

  test('preserves 100% of Taiwan 10-char NHI drug codes (even when checksum % 10 === 0) and official TFDA/TCM/MOA codes', () => {
    expect(isValidTaiwanIdOrArcChecksum('AC37349100')).toBe(true)
    expect(isValidTaiwanIdOrArcChecksum('AC12347100')).toBe(true)
    expect(isProtectedNhiDrugCode('AC37349100')).toBe(true)
    expect(isProtectedNhiDrugCode('AC12347100')).toBe(true)
    expect(isValidTwLegacyArc('AC37349100')).toBe(false)
    expect(isProtectedNhiDrugCode('AC37344100')).toBe(true)
    expect(isProtectedNhiDrugCode('BC25072100')).toBe(true)

    const officialCodes = [
      'AC37344100',
      'AC37349100 amlodipine 5mg',
      'AC12347100 amlodipine 5mg',
      'BC25072100 膜衣錠',
      'AB55210209',
      'BA22889209',
      'A035421G00 葛根湯',
      '衛署藥製字第037344號',
      '衛部藥輸字第026700號',
      '動物藥製字第08912號',
    ]

    for (const query of officialCodes) {
      const result = inspectDrugSearchQueryPii(query)
      expect(result.wasRedacted).toBe(false)
      expect(result.redactedReasons).toEqual([])
      expect(result.sanitizedQuery).toBe(query)
      expect(result.isSearchable).toBe(true)
    }
  })

  test('redacts National IDs (including 1-digit typos), New UI Resident IDs, Legacy ARCs, and full-width NFKC bypasses', () => {
    const result = inspectDrugSearchQueryPii(
      'A123456789 A123456780 脈優 5mg F900000011 B912345670 AD12345680 AC01234567 Ａ８００００００１４',
    )
    expect(result.sanitizedQuery).toBe('脈優 5mg')
    expect(result.normalizedQuery).toBe('脈優 5mg')
    expect(result.redactedReasons).toEqual(['tw_national_or_arc_id'])
    expect(result.sanitizedQuery.toLowerCase()).not.toContain('redacted')

    // 若使用者明確標註「居留證: AC37349100」或「證號:AC12347100」，即使字面像健保碼也必須強制遮蔽
    const labeledArc = inspectDrugSearchQueryPii('居留證: AC37349100 證號:AC12347100 amlodipine 5mg')
    expect(labeledArc.sanitizedQuery).toBe('amlodipine 5mg')
    expect(labeledArc.redactedReasons).toEqual(['labeled_pii'])
  })

  test('redacts Taiwan mobile/landline (domestic & +886 international), Indonesian 10–13 digit +62/08 numbers, and Emails', () => {
    const query =
      'caregiver.demo@example.test 0912-345-678 +886-2-2345-6789 +886 2 2345 6789 02-2345-6789 (02) 2312-3456 +62 812-3456-7890 +62 812 3456 78901 0812345678901 +62-21-5555-6789 021-5555-6789 0857 1234 5678 obat darah tinggi 5mg'
    const result = inspectDrugSearchQueryPii(query)
    expect(result.sanitizedQuery).toBe('obat darah tinggi 5mg')
    expect(result.redactedReasons).toEqual(['email', 'phone'])

    expect(redactDrugSearchQueryPii('０９１２－３４５－６７８ 降血壓藥 5mg')).toBe(
      '降血壓藥 5mg',
    )
  })

  test('redacts caller-supplied knownDisplayNames without corrupting drug names like linagliptin, ranitidine, or Vitamin A', () => {
    const options = {
      knownDisplayNames: ['王美玲', 'Susi Susanti', 'Lin', 'Ana', 'Rani', 'A', '白', '甘'],
    }

    expect(
      redactDrugSearchQueryPii('王 美 玲 與 S u s i  S u s a n t i 的 白色 甘草 錠 5mg', options),
    ).toBe('與 的 白色 甘草 錠 5mg')

    expect(
      redactDrugSearchQueryPii('Lin Ana Rani linagliptin 5mg ranitidine analgesic Vitamin A', options),
    ).toBe('linagliptin 5mg ranitidine analgesic Vitamin A')
  })

  test('redacts labeled prefixes without swallowing the drug query after spaces or Chinese commas', () => {
    expect(
      redactDrugSearchQueryPii('姓名：王大明，病歷號: 88492013 電話: 0912 345 678 脈優 5毫克'),
    ).toBe('脈優 5毫克')

    expect(
      redactDrugSearchQueryPii('Nama: Dewi Sartika, No. RM: RM-2026-0912 metformin 850mg'),
    ).toBe('metformin 850mg')

    expect(
      redactDrugSearchQueryPii('姓名: 王大明 脈優 5mg, 10mg'),
    ).toBe('脈優 5mg, 10mg')

    // 換行結尾與多詞地址欄位（含門牌數字）亦必須整段移除不殘留第二詞
    expect(
      redactDrugSearchQueryPii('Nama: Dewi Sartika\namlodipine 5mg'),
    ).toBe('amlodipine 5mg')
    expect(
      redactDrugSearchQueryPii('姓名: 王 大 明\n脈優 5mg'),
    ).toBe('脈優 5mg')
    expect(
      redactDrugSearchQueryPii('Alamat: Jalan Mawar 42, metformin 500mg'),
    ).toBe('metformin 500mg')

    // 當多詞標籤內部部分區段已先被 knownDisplayNames 或 Email 替換為 sentinel 時，整段標籤仍須完整移除
    expect(
      redactDrugSearchQueryPii('Nama: Dewi Sartika\namlodipine 5mg', {
        knownDisplayNames: ['Dewi'],
      }),
    ).toBe('amlodipine 5mg')
    expect(
      redactDrugSearchQueryPii('Nama: Dewi Sartika, amlodipine 5mg', {
        knownDisplayNames: ['Dewi'],
      }),
    ).toBe('amlodipine 5mg')
    expect(
      redactDrugSearchQueryPii('Alamat: Jalan Mawar 42 owner@example.com, metformin 500mg'),
    ).toBe('metformin 500mg')
  })

  test('never constructs dynamic new RegExp and never leaks partial PII across scan-window boundaries', () => {
    const srcPath = join(import.meta.dir, '../../src/lib/medication/redactDrugSearchQueryPii.ts')
    const sourceText = readFileSync(srcPath, 'utf8')
    expect(sourceText).not.toContain('new RegExp')

    // 前置大量空白不得把證號推過 2,000 字邊界切成半截 A1234 外流
    const paddedId = inspectDrugSearchQueryPii(`${' '.repeat(1995)}A123456789 amlodipine 5mg`)
    expect(paddedId.sanitizedQuery).toBe('amlodipine 5mg')
    expect(paddedId.wasRedacted).toBe(true)

    // 重複電話或信箱跨過 2,000 字掃描窗時，尾端被切半的電話碎片必須整顆丟棄，不得成為可搜尋殘片
    const repeatedPhones = inspectDrugSearchQueryPii('0912-345-678 '.repeat(200))
    expect(repeatedPhones.isSearchable).toBe(false)
    expect(repeatedPhones.sanitizedQuery).toBe('')

    const spacedTailPhone = inspectDrugSearchQueryPii(
      `${'demo@example.test '.repeat(111)}0912 345 678`,
    )
    expect(spacedTailPhone.isSearchable).toBe(false)
    expect(spacedTailPhone.sanitizedQuery).toBe('')
  })

  test('enforces 80-char hard cap after scrubbing boundary-spanning PII and skips search when normalized length < 2', () => {
    const filler = 'amlodipine besylate white octagonal tablet 5mg '.repeat(3)
    const boundaryQuery = `${filler.slice(0, 76)} demo.user@example.test film coated tablet 10mg`
    const result = inspectDrugSearchQueryPii(boundaryQuery)

    expect(result.wasTruncated).toBe(true)
    expect(result.sanitizedQuery.length).toBeLessThanOrEqual(MAX_DRUG_SEARCH_QUERY_LENGTH)
    expect(result.sanitizedQuery).not.toContain('demo.user')
    expect(result.sanitizedQuery).not.toContain('@')
    expect(result.redactedReasons).toContain('email')
    expect(result.redactedReasons).toContain('truncated')

    const onlyPii = inspectDrugSearchQueryPii('A123456789 0912-345-678 demo@example.test 5')
    expect(onlyPii.isSearchable).toBe(false)
    expect(onlyPii.sanitizedQuery).toBe('')
    expect(onlyPii.normalizedQuery).toBe('')

    const oversized = inspectDrugSearchQueryPii(
      `amlodipine 5mg ${'x'.repeat(MAX_DRUG_SEARCH_INPUT_SCAN_LENGTH + 100)}`,
    )
    expect(oversized.wasTruncated).toBe(true)
    expect(oversized.sanitizedQuery.length).toBeLessThanOrEqual(MAX_DRUG_SEARCH_QUERY_LENGTH)
  })
})
