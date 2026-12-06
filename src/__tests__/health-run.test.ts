import { describe, it, expect } from 'vitest'
import { applyActiveChanges, looksLikeCheckerFailure } from '../utils/health-run'
import type { HealthStatus, Member } from '../types'

const member = (slug: string, active = true): Member => ({ slug, name: slug, url: `https://${slug}.example`, active })
const status = (s: HealthStatus['status']): HealthStatus => ({ status: s, lastChecked: '', consecutiveFails: 0 })

describe('looksLikeCheckerFailure', () => {
  const members = Array.from({ length: 20 }, (_, i) => member(`m${i}`))
  const failing = (n: number) =>
    new Map(members.map((m, i) => [m.slug, status(i < n ? 'unreachable' : 'ok')]))

  it('accepts a normal number of failures', () => {
    expect(looksLikeCheckerFailure(members, failing(5))).toBe(false)
  })

  it('rejects a run where over a quarter of active members fail', () => {
    expect(looksLikeCheckerFailure(members, failing(6))).toBe(true)
  })

  it('ignores inactive and inconclusive members', () => {
    const inactive = members.map((m) => ({ ...m, active: false }))
    expect(looksLikeCheckerFailure(inactive, failing(20))).toBe(false)
    expect(looksLikeCheckerFailure(members, new Map())).toBe(false)
  })
})

describe('applyActiveChanges', () => {
  it('applies only changed flags and keeps members added meanwhile', () => {
    const before = [member('a'), member('b', false), member('c')]
    const after = [member('a', false), member('b', true), member('c')]
    const latest = [member('a'), member('b', false), member('c', false), member('new')]
    expect(applyActiveChanges(before, after, latest).map((m) => [m.slug, m.active])).toEqual([
      ['a', false], ['b', true], ['c', false], ['new', true],
    ])
  })
})
