# Agent Note: Cache absent Session artifact probes between lookups

Status: proposed

English | [中文](2026-11-28-session-artifact-absence-cache.zh.md)

## Problem

Every Session lookup begins with `findLog` (`packages/session/session-persistence-jsonl/src/index.ts`), which first rejects the obsolete flat-file layout: for each project directory of the root it opens `project/<encodedId>.jsonl` and `project/<encodedId>.jsonl.zstd`, and a successful open raises the refusal (`rejectLegacyFlatArtifact`). A current root does not hold that layout, so the answer is "absent" for essentially every directory, at a cost of 2×P failed opens per lookup for P project directories. Each of those openings is an `open` that fails with `ENOENT` — not a `stat` — because this backend's `exists()` deliberately opens so that Windows can distinguish an absent file from a blocked session directory, so the price is paid on the shared error-binding path of every throw, not on a cheap metadata read.

`findLog` is not an edge path. `stat(id)`, a write `open`, `create`, and every cold read (`requireStoredLog`) all resolve a generation through it, so one interaction with the Session list repeats the same probes. A CPU profile of a `dsh web` host over a 2621-log root put `handleErrorFromBinding` — the shared error path of every failed filesystem binding call — at 9.2% of samples, immediately below the cold-read chain that rehydrates Session projections.

The waste is structural rather than a defect: one lookup recomputes a verdict about a path whose answer cannot have changed since the previous lookup of the same round.

## Proposal

Record an absence verdict per probed artifact path, and let the next lookup skip the probe while the verdict is live (`packages/session/session-persistence-jsonl/src/artifact-absence.ts`). A verdict is a hint that always ends, in three ways.

**A fixed deadline.** A verdict is trusted for 5 s of monotonic time and dropped on the first lookup after it. The deadline is what makes an artifact created outside this backend's knowledge visible again, so it is what keeps the cache from becoming a blind spot; it is a fixed policy constant, not a `Config` field, because a settable deadline could be raised without limit and hide an out-of-band artifact for good.

**A listing witness.** `findLog` already reads the root's project directories on every lookup, so it hands that listing to the cache: when the project-directory set differs from the one the verdicts were recorded under, every verdict is dropped. The check costs no filesystem operation of its own.

**A bounded population.** At most 1024 verdicts are held, and recording past that bound evicts the least recently used one; a lookup hit refreshes recency. The bound is also a fixed policy constant, because the key is an absolute path and a root with many Session ids would otherwise grow one entry per probed path.

Probe, hit, miss, and eviction counters reach the debug log as one line per 64 recorded probes, which keeps runtime reporting low-frequency without hiding a hot probe from an operator who raised the log level.

These counters are a separate population from the handoff memo's counters that sit in the same class (`cold-log memo probes=… hits=…`): the memo counts revision-keyed body parses of a resolved artifact, this cache counts negative probes on the legacy flat layout ahead of that resolution, and neither reading is derived from the other. They share only their cadence and their wording, so the two lines stay distinguishable by the phrase after the backend name and either one can be dropped or grown without changing what the other reports.

## Verification

Ten lookups of an unknown id over four project directories cost the 8 probes of the first round instead of 80 (`packages/session/session-persistence-jsonl/tests/jsonl.spec.ts`, counting `open` calls on the two flat-artifact paths through the injected filesystem). The same instrument was read on both arms rather than only on the guarded one: with the probe read through the cache, ten lookups paid 8 `open` calls on those paths; with the cache's two call sites removed, the identical ten lookups paid 80. The op counted is `open`, which is what the cache elides — the flat-artifact paths receive no `stat` at all in either arm — so the ratio measures the saves rather than a neighbouring primitive. An artifact created while a verdict is live stays invisible until the root's project-directory listing moves, and the refusal then returns; the deadline path is pinned separately on an injected clock at 4999 ms and 6000 ms (`tests/artifact-absence.spec.ts`). Per-file coverage of every `src` file in the package is 100%, measured over that package's own suites rather than the repository-wide aggregate, and the handoff memo's counter assertions in the same spec file stay green beside the new ones.

## Alternatives considered

**Make the deadline and the bound configurable.** Rejected: the deadline's only effect is to bound staleness, so an operator-settable value can turn the hint into a permanent blind spot — the failure the cache exists to avoid. `listConcurrency` is genuine deployment tuning; this is a correctness bound.

**Invalidate only on the listing witness, with no deadline.** Rejected: a flat artifact created inside an existing project directory changes no project-directory listing, so the verdict would never be dropped and the store's refusal would never surface.

**Replace the probe with the cheaper primitive.** Rejected: the probe already answers the question in one call, and this backend's `exists()` deliberately opens rather than stats so that Windows can distinguish an absent file from a blocked session directory. Changing the primitive to make the wording of a report match would move a platform behaviour to buy no operation.

**Also cache the absent session directory each project is read for.** Deferred, not rejected: `resolveGenerationInDirectory` reads `project/<encodedId>` once per project directory and misses with the same frequency, but its invalidation surface is wider (any write can create that directory from another process), so it needs its own treatment rather than riding on this verdict.

## Acceptance criteria

An unknown Session id probed repeatedly within one round performs its flat-artifact probes once; an artifact created mid-flight becomes visible no later than one deadline, or immediately after the root's project-directory listing changes; the verdict population stays bounded while a root with thousands of Session ids is scanned; and the counters that prove all three are readable from a running host at debug level.

## Risks

The refusal for a store converted to the flat layout is deferred by at most one deadline — bounded and documented in the module and the package README, and the only observable behaviour this change relaxes. Because the deadline is fixed, an operator cannot trade a longer window for fewer probes; that trade would have to be argued here rather than in `cordis.yml`.
