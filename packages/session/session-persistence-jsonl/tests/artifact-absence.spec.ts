import { describe, expect, it, vi } from 'vitest'
import { ArtifactAbsenceCache, type ArtifactAbsenceOptions } from '../src/artifact-absence.ts'

/** build one cache over a controllable clock and a recording reporter. */
function makeCache(overrides: Partial<ArtifactAbsenceOptions> = {}): {
  readonly cache: ArtifactAbsenceCache
  readonly report: ReturnType<typeof vi.fn>
  readonly advance: (milliseconds: number) => void
} {
  let clock = 1_000
  const report = vi.fn()
  const cache = new ArtifactAbsenceCache({
    ttlMs: 5_000,
    maxEntries: 2,
    reportEvery: 3,
    now: () => clock,
    report,
    ...overrides,
  })
  return {
    cache,
    report,
    advance: (milliseconds) => { clock += milliseconds },
  }
}

describe('ArtifactAbsenceCache: verdict lifetime', () => {
  it('serves a recorded verdict as a hit until its deadline and misses afterwards', () => {
    const { cache, advance } = makeCache()
    expect(cache.knownAbsent('/root/project/session.jsonl')).toBe(false)
    cache.recordAbsent('/root/project/session.jsonl')
    expect(cache.knownAbsent('/root/project/session.jsonl')).toBe(true)

    advance(4_999)
    expect(cache.knownAbsent('/root/project/session.jsonl')).toBe(true)

    advance(1)
    expect(cache.knownAbsent('/root/project/session.jsonl')).toBe(false)
    expect(cache.stats()).toMatchObject({ hits: 2, misses: 2, probes: 1, entries: 0 })
    // An expired verdict is dropped, so the caller's next probe re-records it
    // rather than reviving the old deadline.
    expect(cache.knownAbsent('/root/project/session.jsonl')).toBe(false)
  })

  it('re-recording one path replaces its deadline instead of adding an entry', () => {
    const { cache, advance } = makeCache()
    cache.recordAbsent('/root/a.jsonl')
    advance(4_000)
    cache.recordAbsent('/root/a.jsonl')
    advance(4_000)
    expect(cache.knownAbsent('/root/a.jsonl')).toBe(true)
    expect(cache.stats()).toMatchObject({ probes: 2, evictions: 0, entries: 1 })
  })
})

describe('ArtifactAbsenceCache: entry bound', () => {
  it('evicts the least recently used verdict past the entry bound', () => {
    const { cache } = makeCache({ maxEntries: 2 })
    cache.recordAbsent('/root/oldest.jsonl')
    cache.recordAbsent('/root/middle.jsonl')
    // A hit refreshes recency, so the untouched verdict becomes the eviction
    // candidate even though it was recorded before the one now read.
    expect(cache.knownAbsent('/root/oldest.jsonl')).toBe(true)
    cache.recordAbsent('/root/newest.jsonl')

    expect(cache.stats()).toMatchObject({ entries: 2, evictions: 1 })
    expect(cache.knownAbsent('/root/middle.jsonl')).toBe(false)
    expect(cache.knownAbsent('/root/oldest.jsonl')).toBe(true)
    expect(cache.knownAbsent('/root/newest.jsonl')).toBe(true)
  })

  it('evicts every verdict a single recording pushes past the bound', () => {
    const { cache } = makeCache({ maxEntries: 1 })
    cache.recordAbsent('/root/first.jsonl')
    cache.recordAbsent('/root/second.jsonl')
    cache.recordAbsent('/root/third.jsonl')
    expect(cache.stats()).toMatchObject({ entries: 1, evictions: 2 })
    expect(cache.knownAbsent('/root/third.jsonl')).toBe(true)
  })
})

describe('ArtifactAbsenceCache: project listing invalidation', () => {
  it('establishes the baseline without dropping verdicts and keeps them while the listing holds', () => {
    const { cache } = makeCache()
    cache.recordAbsent('/root/a/session.jsonl')
    cache.observeProjectDirectories(['/root/a', '/root/b'])
    expect(cache.knownAbsent('/root/a/session.jsonl')).toBe(true)

    // Order is not a listing change: the directories are what identify it.
    cache.observeProjectDirectories(['/root/b', '/root/a'])
    expect(cache.knownAbsent('/root/a/session.jsonl')).toBe(true)
    expect(cache.stats().invalidations).toBe(0)
  })

  it('drops every verdict when a project directory is added or removed', () => {
    const { cache } = makeCache()
    cache.observeProjectDirectories(['/root/a'])
    cache.recordAbsent('/root/a/session.jsonl')
    expect(cache.knownAbsent('/root/a/session.jsonl')).toBe(true)

    cache.observeProjectDirectories(['/root/a', '/root/b'])
    expect(cache.stats().invalidations).toBe(1)
    expect(cache.knownAbsent('/root/a/session.jsonl')).toBe(false)
  })

  it('counts no invalidation when a changed listing finds nothing to drop', () => {
    const { cache } = makeCache()
    cache.observeProjectDirectories(['/root/a'])
    cache.observeProjectDirectories(['/root/b'])
    expect(cache.stats()).toMatchObject({ invalidations: 0, entries: 0 })
  })
})

describe('ArtifactAbsenceCache: reporting', () => {
  it('reports the counters at each recorded-probe milestone only', () => {
    const { cache, report } = makeCache({ reportEvery: 2 })
    cache.recordAbsent('/root/a.jsonl')
    expect(report).not.toHaveBeenCalled()

    cache.recordAbsent('/root/b.jsonl')
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenLastCalledWith({
      hits: 0, misses: 0, probes: 2, evictions: 0, invalidations: 0, entries: 2,
    })

    cache.recordAbsent('/root/c.jsonl')
    expect(report).toHaveBeenCalledTimes(1)
    cache.recordAbsent('/root/d.jsonl')
    expect(report).toHaveBeenCalledTimes(2)
    const last = report.mock.lastCall?.[0] as { readonly probes: number } | undefined
    expect(last?.probes).toBe(4)
  })

  it('returns a frozen snapshot that later operations do not mutate', () => {
    const { cache } = makeCache()
    const before = cache.stats()
    cache.recordAbsent('/root/a.jsonl')
    expect(Object.isFrozen(before)).toBe(true)
    expect(before).toMatchObject({ probes: 0, entries: 0 })
    expect(cache.stats()).toMatchObject({ probes: 1, entries: 1 })
  })
})
