/**
 * Seed construction: an inclusive source-event prefix (fork), and one
 * host-supplied handoff body (handoff).
 * @module @deepseek-ai/dsh-session/fork
 */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { openTurnClosers } from './repair.ts'
import { SessionSeq } from './types.ts'
import type { SessionEvent, SessionSeq as SessionSeqType } from './types.ts'

/**
 * Copy an inclusive event prefix, mark its inherited cut, and close its open tail with forked results
 * and step/turn endings. Closed steps and turns are preserved unchanged.
 * The caller validates that the boundary is an existing contiguous event seq;
 * Session construction snapshots the borrowed events before publication.
 *
 * @param events - source log with contiguous seqs from zero.
 * @param boundary - inclusive source event seq the child inherits through.
 * @returns a new array retaining the source event objects, followed by synthetic
 *   closers outside the inherited prefix counted by `inheritedEventCount`.
 */
export function buildForkSeed(events: readonly SessionEvent[], boundary: SessionSeqType): SessionEvent[] {
  const prefix = events.slice(0, boundary + 1)
  prefix.push({
    type: 'session/end-seed', seq: SessionSeq(boundary + 1),
    // oxlint-disable-next-line typescript/no-non-null-assertion -- the caller validated this exact source event.
    time: events[boundary]!.time,
    data: { inherited: true },
  })
  return prefix.concat(openTurnClosers(prefix, { kind: 'forked' }))
}

/**
 * One handoff body a host admits into a successor Session. The body is not
 * lifted out of the source log: the producer names the source cut the body
 * covers and supplies both the body and the digest identifying it.
 */
export interface HandoffSeedInput {
  /** Session the body was taken from. */
  readonly sourceSessionId: string
  /** Inclusive source event seq the body covers. */
  readonly sourceThroughSeq: number
  /** SHA-256 hex digest of {@link content}. */
  readonly contentHash: string
  /** Handoff body exactly as the producer supplied it. */
  readonly content: string
  /** Opaque evidence references the producer cited, in producer order. */
  readonly evidenceRefs?: readonly string[]
  /** Append time of the seed's single message, Unix epoch milliseconds. */
  readonly time: number
}

/** Durable source identity, covered seq, and digest of one handoff message, recoverable from the Session log. */
export interface SessionHandoffSource {
  kind: 'session-handoff'
  /** Session the body was taken from. */
  sessionId: string
  /** Inclusive source event seq the body covers. */
  throughSeq: number
  /** SHA-256 hex digest of the handoff body. */
  contentHash: string
  /** Opaque evidence references the producer cited; absent when it cited none. */
  evidenceRefs?: readonly string[]
  /** Material lifted out of another session's context (`recall` context form). */
  form: 'recall'
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'session-handoff': SessionHandoffSource
  }
}

/**
 * Render the model-visible text of one handoff body: a source header
 * naming the source cut and digest, then the body verbatim. The producer and
 * the verifier share this rendering, so a recorded body and the request that
 * carried it compare as the same text.
 * @param input - admitted body with the source Session, covered seq, and digest.
 * @returns the exact text the successor's model-visible input carries.
 */
export function renderHandoffContent(input: Omit<HandoffSeedInput, 'time'>): string {
  return [
    '# Session handoff',
    '',
    `Continued from session ${input.sourceSessionId} through event ${String(input.sourceThroughSeq)} (sha256:${input.contentHash}).`,
    '',
    input.content,
  ].join('\n')
}

/**
 * Build the complete seed of a successor Session: one model-visible
 * `user/message` carrying the rendered handoff, then the inherited cut marker.
 * No source event is copied, so the successor's context stays bounded by the
 * handoff body alone.
 * @param input - admitted body, its source Session, covered seq, digest, and the append time.
 * @returns seed events with contiguous seqs from zero: the handoff message at
 *   seq 0 and the inherited cut marker at seq 1.
 */
export function buildHandoffSeed(input: HandoffSeedInput): SessionEvent[] {
  const evidenceRefs = input.evidenceRefs ?? []
  // A deterministic identity keeps replay of the same admitted body identical.
  const message: UserMessage = deepFreeze({
    id: brandString<MessageId>(`session-handoff-${String(input.sourceThroughSeq)}-${input.contentHash.slice(0, 12)}`),
    role: 'user',
    content: [{ type: 'text', text: renderHandoffContent(input) }],
    source: {
      kind: 'session-handoff',
      sessionId: input.sourceSessionId,
      throughSeq: input.sourceThroughSeq,
      contentHash: input.contentHash,
      ...evidenceRefs.length === 0 ? {} : { evidenceRefs: [...evidenceRefs] },
      form: 'recall',
    },
  })
  return [
    { type: 'user/message', seq: SessionSeq(0), time: input.time, data: message, surfaceOp: 'append' },
    { type: 'session/end-seed', seq: SessionSeq(1), time: input.time, data: { inherited: true } },
  ]
}
