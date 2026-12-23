/* 檔案用途：驗證實際使用時間、間隔邊界及跨日倒數。所在層：unit。主要關聯：medicationSequence。 */
import { describe, expect, test } from 'bun:test'
import { nextSequenceDue, sequenceCountdown, validateSequenceSteps, formatSequenceCountdown, type SequenceRun, type SequenceStep } from '../../src/lib/medication/medicationSequence'

const steps: SequenceStep[] = [
  { plan_id: 'a', dose_number: 1, site: 'left eye', wait_minutes: 0, medication_name: 'Synthetic A', dose_amount: 1, dosage_form: 'eye_drop', as_needed: false },
  { plan_id: 'b', dose_number: 1, site: 'left eye', wait_minutes: 5, medication_name: 'Synthetic B', dose_amount: 1, dosage_form: 'eye_drop', as_needed: false },
  { plan_id: 'c', dose_number: 1, site: 'skin', wait_minutes: 30, medication_name: 'Synthetic C', dose_amount: 1, dosage_form: 'topical', as_needed: true },
]
const uses = [{ source_id: 'source-a', source_kind: 'routine' as const, taken_at: '2026-10-21T19:58:00Z', recorded_by: 'owner@example.test', interval_not_met: false }]
const run: SequenceRun = { id: 'run', patient_id: 'patient-a', sequence_id: 'sequence-a', title: 'Synthetic', steps, uses, status: 'active',
  care_date: '2026-10-21', created_at: uses[0].taken_at, next_due_at: nextSequenceDue(steps, uses), notify: false, notification_ready: false, notification_source_changed_at: uses[0].taken_at }

describe('medication sequence actual-use timing', () => {
  test('waits the full interval and survives midnight / 04:00 without resetting', () => {
    expect(run.next_due_at).toBe('2026-10-21T20:03:00.000Z')
    expect(sequenceCountdown(run, Date.parse('2026-10-21T20:02:59.999Z'))).toEqual({ state: 'waiting', remainingSeconds: 1 })
    expect(sequenceCountdown(run, Date.parse('2026-10-21T20:03:00Z'))).toEqual({ state: 'ready', remainingSeconds: 0 })
    expect(sequenceCountdown(structuredClone(run), Date.parse('2026-10-22T00:00:00Z')).state).toBe('ready')
    expect(run.uses).toHaveLength(1)
  })
  test('third step starts after actual second use rather than its earliest scheduled time', () => {
    const updated = [...uses, { ...uses[0], source_id: 'b', taken_at: '2026-10-21T20:08:00Z' }]
    expect(nextSequenceDue(steps, updated)).toBe('2026-10-21T20:38:00.000Z')
    expect(nextSequenceDue(steps, [...uses, { ...uses[0], source_id: 'b', taken_at: '2026-10-21T19:50:00Z' }])).toBeNull()
  })
  test('an unavailable clock or missing due time never means the interval elapsed', () => {
    expect(sequenceCountdown(run, NaN).state).toBe('unverified')
    expect(sequenceCountdown({ ...run, uses: [], next_due_at: null }, NaN).state).toBe('unverified')
    expect(sequenceCountdown({ ...run, next_due_at: null }, Date.now()).state).toBe('unverified')
    expect(sequenceCountdown({ ...run, status: 'review' }, Date.now()).state).toBe('review')
    expect(nextSequenceDue(steps, [])).toBeNull()
    expect(nextSequenceDue(steps.slice(0, 1), uses)).toBeNull()
  })
  test('does not accept duplicate doses, missing sites or guessed zero-minute waits', () => {
    expect(validateSequenceSteps(steps)).toBe(true)
    expect(validateSequenceSteps([steps[0]])).toBe(false)
    expect(validateSequenceSteps([steps[0], steps[0]])).toBe(false)
    expect(validateSequenceSteps([steps[0], { ...steps[1], site: '' }])).toBe(false)
    expect(validateSequenceSteps([steps[0], { ...steps[1], wait_minutes: 0 }])).toBe(false)
    expect(validateSequenceSteps([steps[0], { ...steps[1], wait_minutes: 1.5 }])).toBe(false)
    expect(formatSequenceCountdown(300)).toBe('5:00')
    expect(formatSequenceCountdown(-1)).toBe('0:00')
  })
})
