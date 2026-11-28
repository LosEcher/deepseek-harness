/**
 * Bounded negative cache for session-artifact absence probes. A lookup that
 * proves one artifact path absent is the ordinary outcome of the legacy
 * flat-artifact check `findLog` runs against every project directory of a
 * root: the probed path almost never exists, and every session lookup pays for
 * it again. This cache remembers those verdicts for a bounded time so a burst
 * of lookups stops repeating the same filesystem failures.
 *
 * A verdict is a hint, never an authority, so it always has an end:
 * - `ttlMs` bounds how long one verdict is trusted, and reaching the deadline
 *   drops the entry on the next lookup. An artifact created outside this
 *   backend's knowledge therefore becomes visible again without any writer
 *   cooperation.
 * - {@link ArtifactAbsenceCache.observeProjectDirectories} drops every verdict
 *   as soon as the root's project-directory listing differs from the one the
 *   verdicts were recorded under. That listing is already read on every lookup,
 *   so the check costs no operation of its own.
 * - At most `maxEntries` verdicts are held. Recording past that bound evicts
 *   the least recently used verdict, and a lookup hit refreshes recency, so a
 *   root with many session ids cannot grow the cache without limit.
 *
 * The counters are the cache's only externally visible state.
 * {@link ArtifactAbsenceOptions.report} receives a snapshot whenever `probes`
 * reaches a multiple of `reportEvery`, which keeps runtime reporting
 * low-frequency while still exposing a hot probe to an operator who raised the
 * log level.
 * @module @deepseek-ai/dsh-session-persistence-jsonl/artifact-absence
 */

/** One reading of the cache counters. */
export interface ArtifactAbsenceStats {
  /** Lookups served from a live verdict. */
  readonly hits: number
  /** Lookups with no live verdict, including one just past its deadline. */
  readonly misses: number
  /** Absence probes that produced a recorded verdict. */
  readonly probes: number
  /** Verdicts discarded to keep the entry count within `maxEntries`. */
  readonly evictions: number
  /** Root-listing observations that dropped live verdicts. */
  readonly invalidations: number
  /** Verdicts held after the reported operation. */
  readonly entries: number
}

/** Construction parameters and the two injected observation points. */
export interface ArtifactAbsenceOptions {
  /** Longest time one verdict is trusted after the probe that produced it. */
  readonly ttlMs: number
  /** Verdict count above which recording evicts the least recently used one. */
  readonly maxEntries: number
  /** Recorded probes between two {@link ArtifactAbsenceOptions.report} calls. */
  readonly reportEvery: number
  /** Monotonic millisecond source; tests substitute a controllable clock. */
  readonly now: () => number
  /** Receives the counters at each `reportEvery` milestone. */
  readonly report: (stats: ArtifactAbsenceStats) => void
}

/**
 * Negative cache keyed by the absolute artifact path whose absence was proven.
 * Every entry carries the absolute monotonic deadline after which it must be
 * re-probed; nothing here reads the filesystem.
 */
export class ArtifactAbsenceCache {
  /** Absent paths in least-recently-used order, each mapped to its deadline. */
  private readonly verdicts = new Map<string, number>()
  /** Project directories of the root listing the current verdicts were recorded under. */
  private projectListing: string | undefined
  private hitCount = 0
  private missCount = 0
  private probeCount = 0
  private evictionCount = 0
  private invalidationCount = 0

  constructor(private readonly options: ArtifactAbsenceOptions) {}

  /**
   * Whether a live verdict already proves `path` absent.
   * @param path - absolute artifact path about to be probed.
   * @returns `true` when the caller may skip its probe; the lookup also
   *   refreshes the verdict's recency, so a hot path stays cached.
   */
  knownAbsent(path: string): boolean {
    const deadline = this.verdicts.get(path)
    if (deadline === undefined) {
      this.missCount += 1
      return false
    }
    if (deadline <= this.options.now()) {
      this.verdicts.delete(path)
      this.missCount += 1
      return false
    }
    // Reinserting moves the verdict to the young end of the Map's order, which
    // is the whole recency signal the eviction below reads.
    this.verdicts.delete(path)
    this.verdicts.set(path, deadline)
    this.hitCount += 1
    return true
  }

  /**
   * Record that one probe found `path` absent.
   * @param path - absolute artifact path the probe just failed to find.
   */
  recordAbsent(path: string): void {
    this.verdicts.delete(path)
    this.verdicts.set(path, this.options.now() + this.options.ttlMs)
    this.probeCount += 1
    // Deleting the entries already visited is safe: the Map iterator skips keys
    // removed before it reaches them and never revisits an earlier key.
    for (const stale of this.verdicts.keys()) {
      if (this.verdicts.size <= this.options.maxEntries) break
      this.verdicts.delete(stale)
      this.evictionCount += 1
    }
    if (this.probeCount % this.options.reportEvery === 0) this.options.report(this.stats())
  }

  /**
   * Compare the root's project directories with the listing the current
   * verdicts were recorded under, and drop every verdict when they differ.
   * @param directories - absolute project directories of the root listing just read.
   */
  observeProjectDirectories(directories: readonly string[]): void {
    const listing = [...directories].sort().join('\n')
    const previous = this.projectListing
    this.projectListing = listing
    // The first observation establishes the baseline; a later one that still
    // matches leaves every verdict in place.
    if (previous === undefined || previous === listing) return
    if (this.verdicts.size > 0) this.invalidationCount += 1
    this.verdicts.clear()
  }

  /**
   * Current counters.
   * @returns a frozen reading that later operations do not mutate.
   */
  stats(): ArtifactAbsenceStats {
    return Object.freeze({
      hits: this.hitCount,
      misses: this.missCount,
      probes: this.probeCount,
      evictions: this.evictionCount,
      invalidations: this.invalidationCount,
      entries: this.verdicts.size,
    })
  }
}
