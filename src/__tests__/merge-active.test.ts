import { describe, it, expect } from 'vitest'
import { mergeActiveFlags, parseStoredMembers } from '../utils/merge-active'

const file = [
  { slug: 'alice', name: 'Alice', active: true },
  { slug: 'bob', name: 'Bob', active: true },
  { slug: 'carol', name: 'Carol', active: false },
  { slug: 'dave', name: 'Dave', active: true },
]

describe('mergeActiveFlags', () => {
  it('keeps a member inactive when the health check deactivated it in KV', () => {
    const stored = [
      { slug: 'alice', active: true },
      { slug: 'bob', active: false },
      { slug: 'carol', active: false },
    ]
    const result = mergeActiveFlags(file, stored)
    expect(result.map((m) => [m.slug, m.active])).toEqual([
      ['alice', true],
      ['bob', false],
      ['carol', false],
      ['dave', true],
    ])
  })

  it('keeps a member inactive when its file says inactive, even if KV says active', () => {
    const result = mergeActiveFlags(file, [{ slug: 'carol', active: true }])
    expect(result.find((m) => m.slug === 'carol')?.active).toBe(false)
  })

  it('uses the member files when nothing is stored yet', () => {
    expect(mergeActiveFlags(file, null)).toEqual(file)
  })

  it('preserves other fields', () => {
    const result = mergeActiveFlags(file, [{ slug: 'bob', active: false }])
    expect(result.find((m) => m.slug === 'bob')).toEqual({ slug: 'bob', name: 'Bob', active: false })
  })
})

describe('parseStoredMembers', () => {
  it('parses a stored member array', () => {
    const out = JSON.stringify([{ slug: 'bob', name: 'Bob', active: false }])
    expect(parseStoredMembers(out)).toEqual([{ slug: 'bob', name: 'Bob', active: false }])
  })

  it('ignores text wrangler prints before the value', () => {
    expect(parseStoredMembers('wrangler 4.x\n[{"slug":"a","active":true}]')).toEqual([{ slug: 'a', active: true }])
  })

  it('returns null for a missing key or bad output', () => {
    expect(parseStoredMembers('Value not found')).toBeNull()
    expect(parseStoredMembers('[not json')).toBeNull()
  })
})
