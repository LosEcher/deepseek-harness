/**
 * Host-side Session handoff. One handoff moves a bounded, verified body of
 * context from a source Session into a freshly created successor Session:
 * `prepare` admits the body as the successor's model-visible starting input,
 * `commit` retires the source only after observing that the successor's first
 * model request actually carried that body, and `status` reports the recorded
 * phase without guessing.
 *
 * The ledger lives in the `session_handoff` storage domain, so phases survive
 * a host restart; the request attestation is process-local until it is
 * persisted alongside the record.
 * @module @deepseek-ai/dsh-api-session-controller/handoff
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { buildHandoffSeed, renderHandoffContent } from '@deepseek-ai/dsh-session/fork'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain, DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { z } from 'zod'
import type { ApiSessionAgentController } from './agent.ts'
import type {
  SessionHandoffCommitRequest,
  SessionHandoffCommitValue,
  SessionHandoffRequest,
  SessionHandoffStatusRequest,
  SessionHandoffStatusValue,
  SessionHandoffValue,
} from './types.ts'

/** Target Session configuration the successor is rebuilt from. */
interface HandoffTarget {
  readonly workspaceId: string | null
  readonly agentPreset: string | null
  readonly provider: string
  readonly model: string
}

/** Process-local observation that a model request carried the handoff body. */
interface RequestAttestation {
  /** Whether the first observed request carried the recorded body. */
  readonly matched: boolean
  /** Unix epoch milliseconds the first request was observed at. */
  readonly observedAt: number
  /** Index of the first request message that carried the body; -1 when none did. */
  readonly messageIndex: number
}

const handoffRecord = z.object({
  handoffId: z.string(),
  requestId: z.string(),
  sourceSessionId: z.string(),
  sourceThroughSeq: z.number().int().nonnegative(),
  content: z.string(),
  contentHash: z.string(),
  evidenceRefs: z.array(z.string()),
  phase: z.enum(['preparing', 'prepared', 'committed', 'failed']),
  targetSessionId: z.string().nullable(),
  targetInputSeq: z.number().int().nonnegative().nullable(),
  target: z.object({
    workspaceId: z.string().nullable(),
    agentPreset: z.string().nullable(),
    provider: z.string(),
    model: z.string(),
  }),
  requestEvidence: z.object({
    matched: z.boolean(),
    observedAt: z.number(),
    messageIndex: z.number().int(),
  }).nullable(),
  failure: z.object({ code: z.string(), message: z.string() }).nullable(),
  successorSessionId: z.string().nullable(),
  preparedAt: z.number(),
  updatedAt: z.number(),
})

/** One persisted handoff record. */
type HandoffRecord = z.infer<typeof handoffRecord>

/** Persisted request-idempotency entry: one request id maps to one handoff. */
const handoffRequest = z.object({ handoffId: z.string() })

/** Persisted retirement entry: one source Session maps to the successor that replaced it. */
const supersededRecord = z.object({
  handoffId: z.string(),
  successorSessionId: z.string(),
  throughSeq: z.number().int().nonnegative(),
  committedAt: z.number(),
})

/** Durable Session-handoff ledger: handoffs, request ids, and source retirements. */
export const sessionHandoffDomain = defineDomain({
  name: 'session_handoff',
  version: 1,
  tables: {
    handoffs: domainTable<string, HandoffRecord>(handoffRecord),
    requests: domainTable<string, z.infer<typeof handoffRequest>>(handoffRequest),
    superseded: domainTable<string, z.infer<typeof supersededRecord>>(supersededRecord),
  },
})

/** Reject a required wire string that arrived empty or non-string. */
function requireString(value: unknown, name: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new RemoteError('gateway/bad-request', `${name} must be a non-empty string`, {})
  }
}

/** SHA-256 hex digest of one handoff body. */
function digestOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/** Whether the log's tail leaves a turn open, which means the source is still producing. */
function openTurn(events: readonly SessionEvent[]): number | null {
  let open: number | null = null
  for (const event of events) {
    if (event.type === 'turn/start') open = event.data.turn
    else if (event.type === 'turn/end') open = null
  }
  return open
}

/** Text blocks of one provider-facing request message. */
function textOf(message: RequestMessage): string {
  return message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n')
}

/**
 * Build the stable refusal a superseded source Session reports to every caller
 * that would wake it: the business error names the successor to continue in.
 * @param sessionId - retired source Session.
 * @param successorSessionId - Session that took over the work.
 * @returns the stable Session-domain failure.
 */
export function sessionSupersededError(sessionId: SessionId, successorSessionId: SessionId): RemoteError<'session/superseded'> {
  return new RemoteError(
    'session/superseded',
    `session "${sessionId}" was handed off to session "${successorSessionId}"; continue there`,
    { sessionId, successorSessionId },
  )
}

/** Owns the host Session-handoff ledger, admission, and verification. */
export class SessionHandoffController {
  private domain: Domain<typeof sessionHandoffDomain> | undefined
  private ready: Promise<void> | undefined
  /** Source Session to successor, the admission answer for retired Sessions. */
  private readonly retired = new Map<string, string>()
  /** Successor Session to the handoff still waiting for request evidence. */
  private readonly watched = new Map<string, string>()
  /** Handoff to its first-request observation. */
  private readonly attestations = new Map<string, RequestAttestation>()
  /** Per-key serialization: one request id and one handoff id each run in arrival order. */
  private readonly chains = new Map<string, Promise<void>>()

  /**
   * @param ctx - Host context carrying storage, sessions, query, and agents.
   * @param agents - owner of Session creation and Agent composition.
   * @param defaultCwd - directory a successor owns when the request names no
   *   workspace and the source records none.
   */
  constructor(
    private readonly ctx: Context,
    private readonly agents: ApiSessionAgentController,
    private readonly defaultCwd: string,
  ) {
    const facility = ctx.get('storageDomain')
    if (facility === undefined) {
      // The storage form announces itself from its own activation callback, which
      // can run after this controller exists. Nothing waits on it: the ledger opens
      // when the facility arrives, and a host that never composes one reports the
      // capability as unavailable instead of blocking Session work.
      ctx.inject(['storageDomain'], (domainCtx) => {
        this.beginOpen(domainCtx.storageDomain, domainCtx.logger)
      })
    } else {
      this.beginOpen(facility, ctx.logger)
    }
    ctx.on('session/disposed', (session: Session) => {
      this.watched.delete(session.id)
    })
    ctx.on('llm/stream', (options, next) => {
      this.observeRequest(options)
      return next()
    })
  }

  /**
   * Read the successor recorded for a retired source Session. A host that
   * composes storage waits for the ledger, so a restart cannot answer "no
   * retirement" before the recorded retirements are loaded.
   * @param sessionId - candidate source Session.
   * @returns the successor identity, or undefined while the source still owns its work.
   */
  async supersededBy(sessionId: SessionId): Promise<SessionId | undefined> {
    if (this.ready !== undefined) await this.ready.catch(() => {})
    const successor = this.retired.get(sessionId)
    return successor === undefined ? undefined : brandString<SessionId>(successor)
  }

  /**
   * Admit one handoff body into a new successor Session. The source must be
   * idle at exactly the expected event cut; the successor starts with the
   * handoff message as its only inherited context. Repeating one request id
   * returns the recorded successor instead of creating another.
   * @param request - source cut, admitted body, and target configuration.
   * @returns the prepared handoff, including the successor and its input seq.
   */
  async prepare(request: SessionHandoffRequest): Promise<SessionHandoffValue> {
    requireString(request.requestId, 'requestId')
    requireString(request.sourceSessionId, 'sourceSessionId')
    requireString(request.target.provider, 'target.provider')
    requireString(request.target.model, 'target.model')
    requireString(request.handoff.sha256, 'handoff.sha256')
    if (!Number.isSafeInteger(request.expectedThroughSeq) || request.expectedThroughSeq < 0) {
      throw new RemoteError('gateway/bad-request', 'expectedThroughSeq must be a non-negative safe integer', {})
    }
    if (!Array.isArray(request.handoff.evidenceRefs)
      || request.handoff.evidenceRefs.some(reference => typeof reference !== 'string')) {
      throw new RemoteError('gateway/bad-request', 'handoff.evidenceRefs must be a list of strings', {})
    }
    const contentHash = digestOf(request.handoff.content)
    if (contentHash !== request.handoff.sha256) {
      throw new RemoteError(
        'session/handoff-content-mismatch',
        `the supplied sha256 does not identify the handoff body (computed ${contentHash})`,
        { expectedSha256: request.handoff.sha256, actualSha256: contentHash },
      )
    }
    if (request.handoff.content.trim().length === 0) {
      throw new RemoteError('gateway/bad-request', 'the handoff body must not be empty', {})
    }
    await this.ensureOpen()
    const existing = this.ledger.table('requests').get(request.requestId)
    if (existing !== undefined) return this.replay(request, existing.handoffId)
    return await this.serialize(`request:${request.requestId}`, async () => {
      const raced = this.ledger.table('requests').get(request.requestId)
      if (raced !== undefined) return this.replay(request, raced.handoffId)
      return await this.admit(request, contentHash)
    })
  }

  /**
   * Retire the source Session after proving the successor's first model
   * request carried the admitted body. Without that evidence the source keeps
   * its work and the handoff stays reportable as prepared.
   * @param request - handoff identity and the source cut the caller expects.
   * @returns the committed handoff and the surviving successor identity.
   */
  async commit(request: SessionHandoffCommitRequest): Promise<SessionHandoffCommitValue> {
    requireString(request.handoffId, 'handoffId')
    if (!Number.isSafeInteger(request.expectedSourceThroughSeq) || request.expectedSourceThroughSeq < 0) {
      throw new RemoteError('gateway/bad-request', 'expectedSourceThroughSeq must be a non-negative safe integer', {})
    }
    await this.ensureOpen()
    return await this.serialize(`handoff:${request.handoffId}`, async () => {
      const record = this.require(request.handoffId)
      if (record.phase === 'committed') {
        return { phase: 'committed', successorSessionId: this.successorOf(record) }
      }
      if (record.phase === 'failed') throw this.failedError(record)
      if (record.phase === 'preparing') {
        throw new RemoteError(
          'session/handoff-busy',
          `handoff "${record.handoffId}" is still preparing its successor`,
          { sessionId: brandString<SessionId>(record.sourceSessionId), reason: 'handoff still preparing' },
        )
      }
      if (request.expectedSourceThroughSeq !== record.sourceThroughSeq) {
        throw new RemoteError(
          'session/handoff-conflict',
          `handoff "${record.handoffId}" covers source event ${String(record.sourceThroughSeq)}, not ${String(request.expectedSourceThroughSeq)}`,
          {
            sessionId: brandString<SessionId>(record.sourceSessionId),
            expectedThroughSeq: request.expectedSourceThroughSeq,
            currentThroughSeq: record.sourceThroughSeq,
          },
        )
      }
      const currentThroughSeq = await this.assertSourceSettled(record.sourceSessionId, record.sourceThroughSeq)
      if (currentThroughSeq !== record.sourceThroughSeq) {
        throw new RemoteError(
          'session/handoff-conflict',
          `session "${record.sourceSessionId}" gained events after the handoff cut; re-finalize the source or prepare an incremental handoff`,
          {
            sessionId: brandString<SessionId>(record.sourceSessionId),
            expectedThroughSeq: record.sourceThroughSeq,
            currentThroughSeq,
          },
        )
      }
      const targetSessionId = record.targetSessionId
      if (targetSessionId === null) {
        throw this.failedError({ ...record, failure: { code: 'NO_SUCCESSOR', message: 'the handoff recorded no successor session' } })
      }
      const evidence = this.attestations.get(record.handoffId) ?? record.requestEvidence
      if (evidence === null) {
        throw new RemoteError(
          'session/handoff-unverified',
          'the first model request of the successor has not been observed yet; commit cannot be judged from a dispatch ledger row',
          { handoffId: record.handoffId, targetSessionId: brandString<SessionId>(targetSessionId), reason: 'NO_REQUEST_EVIDENCE' },
        )
      }
      if (!evidence.matched) {
        throw new RemoteError(
          'session/handoff-unverified',
          'the first model request of the successor did not carry the admitted handoff body',
          { handoffId: record.handoffId, targetSessionId: brandString<SessionId>(targetSessionId), reason: 'REQUEST_WITHOUT_CONTENT' },
        )
      }
      await this.assertRecordedInput(record, targetSessionId)
      const committedAt = Date.now()
      const committed: HandoffRecord = {
        ...record,
        phase: 'committed',
        successorSessionId: targetSessionId,
        requestEvidence: evidence,
        updatedAt: committedAt,
      }
      await this.ledger.table('superseded').put(record.sourceSessionId, {
        handoffId: record.handoffId,
        successorSessionId: targetSessionId,
        throughSeq: record.sourceThroughSeq,
        committedAt,
      })
      await this.ledger.table('handoffs').put(record.handoffId, committed)
      this.retired.set(record.sourceSessionId, targetSessionId)
      this.watched.delete(targetSessionId)
      return { phase: 'committed', successorSessionId: brandString<SessionId>(targetSessionId) }
    })
  }

  /**
   * Read one recorded handoff phase by handoff id or request id. This is the
   * only supported way to learn whether a failed attempt exists: a fresh
   * dispatch of the same work would hide it.
   * @param request - handoff id or request id.
   * @returns the recorded phase and the identities it reached.
   */
  async status(request: SessionHandoffStatusRequest): Promise<SessionHandoffStatusValue> {
    if (request.handoffId === undefined && request.requestId === undefined) {
      throw new RemoteError('gateway/bad-request', 'handoffStatus requires handoffId or requestId', {})
    }
    await this.ensureOpen()
    let handoffId = request.handoffId
    if (handoffId === undefined && request.requestId !== undefined) {
      const entry = this.ledger.table('requests').get(request.requestId)
      handoffId = entry?.handoffId
    }
    if (handoffId === undefined) {
      throw new RemoteError('session/handoff-not-found', 'no handoff matches the request', {})
    }
    const record = this.require(handoffId)
    const evidence = this.attestations.get(record.handoffId) ?? record.requestEvidence
    return {
      handoffId: record.handoffId,
      phase: record.phase,
      sourceSessionId: brandString<SessionId>(record.sourceSessionId),
      sourceThroughSeq: record.sourceThroughSeq,
      targetSessionId: record.targetSessionId === null ? null : brandString<SessionId>(record.targetSessionId),
      targetInputSeq: record.targetInputSeq,
      admittedContentHash: record.contentHash,
      ...evidence === null
        ? {}
        : { requestEvidence: { observedAt: evidence.observedAt, matched: evidence.matched } },
      ...record.failure === null ? {} : { failure: record.failure },
    }
  }

  /**
   * Release the ledger's storage handle. Public so an owner can await teardown;
   * a host normally reaches it through the plugin's effect disposer.
   * @returns resolution after the domain closes.
   */
  async close(): Promise<void> {
    await this.ready?.catch(() => {})
    await this.domain?.close()
    this.domain = undefined
  }

  /** Start one ledger open, reporting a failure instead of rejecting an unobserved promise. */
  private beginOpen(facility: DomainFacility, logger: { error(message: string): void }): void {
    if (this.ready !== undefined) return
    this.ready = this.openWith(facility)
    void this.ready.catch((error: unknown) => {
      logger.error(`session-handoff: the ledger did not open: ${String(error)}`)
    })
  }

  /**
   * Resolve the open ledger, opening it on demand when the facility is available
   * by now. A host without the facility fails loud; no path waits on a service
   * that may never arrive.
   */
  private async ensureOpen(): Promise<Domain<typeof sessionHandoffDomain>> {
    if (this.domain !== undefined) return this.domain
    let ready = this.ready
    if (ready === undefined) {
      const facility = this.ctx.get('storageDomain')
      if (facility === undefined) {
        throw new RemoteError(
          'session/handoff-unavailable',
          'this host composes no storage-domain facility, so Session handoffs are unavailable',
          {},
        )
      }
      this.beginOpen(facility, this.ctx.logger)
      ready = this.ready
      if (ready === undefined) throw new Error('session-handoff: ledger opening did not start')
    }
    await ready
    return this.ledger
  }

  private async openWith(facility: DomainFacility): Promise<void> {
    const domain = await facility.open(sessionHandoffDomain)
    this.domain = domain
    for (const [sourceSessionId, entry] of domain.table('superseded').entries()) {
      this.retired.set(sourceSessionId, entry.successorSessionId)
    }
    for (const [handoffId, record] of domain.table('handoffs').entries()) {
      if (record.phase === 'prepared' && record.targetSessionId !== null) {
        this.watched.set(record.targetSessionId, handoffId)
        continue
      }
      // A prepare that never reached `prepared` died with its host: report it as
      // failed instead of leaving an unqueryable in-flight phase behind.
      if (record.phase === 'preparing') {
        await domain.table('handoffs').put(handoffId, {
          ...record,
          phase: 'failed',
          failure: {
            code: 'PREPARE_INTERRUPTED',
            message: 'the host stopped before the handoff finished preparing',
          },
          updatedAt: Date.now(),
        })
      }
    }
  }

  private get ledger(): Domain<typeof sessionHandoffDomain> {
    if (this.domain === undefined) throw new Error('session handoff ledger is not open')
    return this.domain
  }

  private require(handoffId: string): HandoffRecord {
    const record = this.ledger.table('handoffs').get(handoffId)
    if (record === undefined) {
      throw new RemoteError('session/handoff-not-found', `handoff "${handoffId}" is not recorded`, {})
    }
    return record
  }

  private successorOf(record: HandoffRecord): SessionId {
    const successor = record.successorSessionId ?? record.targetSessionId
    if (successor === null) {
      throw this.failedError({ ...record, failure: { code: 'NO_SUCCESSOR', message: 'the handoff recorded no successor session' } })
    }
    return brandString<SessionId>(successor)
  }

  private failedError(record: HandoffRecord): RemoteError<'session/handoff-failed'> {
    const failure = record.failure ?? { code: 'UNKNOWN', message: 'the handoff failed with no recorded reason' }
    return new RemoteError(
      'session/handoff-failed',
      `handoff "${record.handoffId}" failed: ${failure.code}: ${failure.message}`,
      { handoffId: record.handoffId, reason: `${failure.code}: ${failure.message}` },
    )
  }

  /** Return the recorded answer for a request id that already produced a handoff. */
  private replay(request: SessionHandoffRequest, handoffId: string): SessionHandoffValue {
    const record = this.require(handoffId)
    if (record.phase === 'failed') throw this.failedError(record)
    if (record.phase === 'preparing') {
      throw new RemoteError(
        'session/handoff-busy',
        `handoff "${record.handoffId}" is still preparing its successor`,
        { sessionId: brandString<SessionId>(record.sourceSessionId), reason: 'handoff still preparing' },
      )
    }
    const targetSessionId = record.targetSessionId
    if (targetSessionId === null) {
      throw this.failedError({ ...record, failure: { code: 'NO_SUCCESSOR', message: 'the handoff recorded no successor session' } })
    }
    if (record.contentHash !== digestOf(request.handoff.content)) {
      throw new RemoteError(
        'session/handoff-conflict',
        `request id "${request.requestId}" already admitted different handoff content`,
        {
          sessionId: brandString<SessionId>(record.sourceSessionId),
          expectedThroughSeq: request.expectedThroughSeq,
          currentThroughSeq: record.sourceThroughSeq,
          reason: `request id "${request.requestId}" is already bound to handoff "${record.handoffId}"`,
        },
      )
    }
    return {
      handoffId: record.handoffId,
      targetSessionId: brandString<SessionId>(targetSessionId),
      sourceThroughSeq: record.sourceThroughSeq,
      admittedContentHash: record.contentHash,
      targetInputSeq: record.targetInputSeq ?? 0,
      phase: record.phase === 'committed' ? 'committed' : 'prepared',
    }
  }

  private async admit(request: SessionHandoffRequest, contentHash: string): Promise<SessionHandoffValue> {
    const throughSeq = await this.assertSourceSettled(request.sourceSessionId, request.expectedThroughSeq)
    if (throughSeq !== request.expectedThroughSeq) {
      throw new RemoteError(
        'session/handoff-conflict',
        `session "${request.sourceSessionId}" gained events after the expected cut ${String(request.expectedThroughSeq)}; re-finalize the source or prepare an incremental handoff`,
        {
          sessionId: request.sourceSessionId,
          expectedThroughSeq: request.expectedThroughSeq,
          currentThroughSeq: throughSeq,
        },
      )
    }
    const source = await this.observedHeader(request.sourceSessionId)
    const workspace = request.target.workspaceId === undefined
      ? undefined
      : this.ctx.workspaceRegistry.get(request.target.workspaceId)
    if (request.target.workspaceId !== undefined && workspace === undefined) {
      throw new RemoteError('workspace/not-found', `workspace "${request.target.workspaceId}" not found`, {
        workspaceId: request.target.workspaceId,
      })
    }
    const cwd = workspace?.path ?? source.cwd ?? this.defaultCwd
    const now = Date.now()
    const handoffId = `handoff-${randomUUID()}`
    const target: HandoffTarget = {
      workspaceId: workspace?.id ?? null,
      agentPreset: request.target.agentPreset ?? null,
      provider: request.target.provider,
      model: request.target.model,
    }
    const pending: HandoffRecord = {
      handoffId,
      requestId: request.requestId,
      sourceSessionId: request.sourceSessionId,
      sourceThroughSeq: request.expectedThroughSeq,
      content: request.handoff.content,
      contentHash,
      evidenceRefs: [...request.handoff.evidenceRefs],
      phase: 'preparing',
      targetSessionId: null,
      targetInputSeq: null,
      target,
      requestEvidence: null,
      failure: null,
      successorSessionId: null,
      preparedAt: now,
      updatedAt: now,
    }
    await this.ledger.table('handoffs').put(handoffId, pending)
    await this.ledger.table('requests').put(request.requestId, { handoffId })
    let targetSessionId: SessionId
    try {
      targetSessionId = await this.createSuccessor(request, handoffId, target, cwd, contentHash, now)
    } catch (error: unknown) {
      await this.fail(pending, error)
      throw error
    }
    const prepared: HandoffRecord = {
      ...pending,
      phase: 'prepared',
      targetSessionId,
      targetInputSeq: 0,
      updatedAt: Date.now(),
    }
    await this.ledger.table('handoffs').put(handoffId, prepared)
    this.watched.set(targetSessionId, handoffId)
    return {
      handoffId,
      targetSessionId,
      sourceThroughSeq: request.expectedThroughSeq,
      admittedContentHash: contentHash,
      targetInputSeq: 0,
      phase: 'prepared',
    }
  }

  private async createSuccessor(
    request: SessionHandoffRequest,
    handoffId: string,
    target: HandoffTarget,
    cwd: string,
    contentHash: string,
    now: number,
  ): Promise<SessionId> {
    const seed = buildHandoffSeed({
      sourceSessionId: request.sourceSessionId,
      sourceThroughSeq: request.expectedThroughSeq,
      contentHash,
      content: request.handoff.content,
      evidenceRefs: request.handoff.evidenceRefs,
      time: now,
    })
    const composition = await this.agents.composeAgent(request.target.agentPreset)
    const sessionId = brandString<SessionId>(`session-${randomUUID()}`)
    try {
      await this.ctx.agents.create({
        sessionId,
        seed,
        // The inherited prefix is the handoff message alone; the seed's cut
        // marker sits at that offset and must not be counted as inherited.
        inheritedEventCount: SessionLogOffset(seed.length - 1),
        meta: {
          cwd,
          isSeeded: true,
          ...composition.agentPreset === undefined ? {} : { agentPreset: composition.agentPreset },
        },
        agentOptions: { provider: target.provider, model: target.model },
        setup: composition.setup,
      })
    } catch (error: unknown) {
      throw new RemoteError(
        'session/handoff-failed',
        `handoff "${handoffId}" could not create its successor: ${String(error)}`,
        { handoffId, reason: String(error) },
        { cause: error },
      )
    }
    const workspace = target.workspaceId === null
      ? undefined
      : this.ctx.workspaceRegistry.get(brandString<WorkspaceId>(target.workspaceId))
    if (workspace !== undefined) {
      try {
        await workspace.attachSession(sessionId)
      } catch (error: unknown) {
        throw new RemoteError(
          'session/workspace-attach-failed',
          `successor "${sessionId}" was created but could not attach to workspace "${workspace.id}": ${String(error)}`,
          { sessionId, workspaceId: workspace.id },
        )
      }
    }
    return sessionId
  }

  private async fail(record: HandoffRecord, error: unknown): Promise<void> {
    const remote = remoteErrorOf(error)
    const failure = remote === undefined
      ? { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error) }
      : { code: remote.code, message: remote.message }
    await this.ledger.table('handoffs').put(record.handoffId, {
      ...record,
      phase: 'failed',
      failure,
      updatedAt: Date.now(),
    })
  }

  private async observedHeader(sessionId: SessionId): Promise<{ cwd?: string }> {
    try {
      using observation = await this.ctx.sessionQuery.observeSession(sessionId)
      return observation.header
    } catch (error: unknown) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
      }
      throw new RemoteError('gateway/internal', `source session unavailable: ${String(error)}`, {})
    }
  }

  /**
   * Read the source's current last seq and refuse the operation while it is
   * still producing: an open turn (which also covers a pending approval, since
   * approvals are asked inside a turn) reports `busy`.
   */
  private async assertSourceSettled(sourceSessionId: string, expectedThroughSeq: number): Promise<number> {
    const sessionId = brandString<SessionId>(sourceSessionId)
    let events: readonly SessionEvent[]
    try {
      using observation = await this.ctx.sessionQuery.observeSession(sessionId)
      events = observation.events
    } catch (error: unknown) {
      if (error instanceof SessionQueryError && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
      }
      throw new RemoteError('gateway/internal', `source session unavailable: ${String(error)}`, {})
    }
    const open = openTurn(events)
    if (open !== null) {
      throw new RemoteError(
        'session/handoff-busy',
        `session "${sessionId}" is still running turn ${String(open)}; finish or cancel it before handing off`,
        { sessionId, reason: `turn ${String(open)} is open` },
      )
    }
    const live = this.ctx.agents.get(sessionId)
    if (live !== undefined && live.status === 'running') {
      throw new RemoteError(
        'session/handoff-busy',
        `session "${sessionId}" has a running Agent; wait for it to become idle`,
        { sessionId, reason: 'agent is running' },
      )
    }
    if (expectedThroughSeq > 0 && events[expectedThroughSeq] === undefined) {
      throw new RemoteError(
        'session/handoff-conflict',
        `session "${sessionId}" has no event ${String(expectedThroughSeq)} (last seq: ${String(events.at(-1)?.seq ?? 'none')})`,
        { sessionId, expectedThroughSeq, currentThroughSeq: events.at(-1)?.seq ?? 0 },
      )
    }
    return events.at(-1)?.seq ?? 0
  }

  /**
   * Verify the successor log still holds the recorded handoff input with the
   * recorded source identity, covered seq, and digest. The check reads the durable input, not the ledger.
   */
  private async assertRecordedInput(record: HandoffRecord, targetSessionId: string): Promise<void> {
    let events: readonly SessionEvent[]
    try {
      using observation = await this.ctx.sessionQuery.observeSession(brandString<SessionId>(targetSessionId))
      events = observation.events
    } catch (error: unknown) {
      throw new RemoteError(
        'session/handoff-unverified',
        `successor "${targetSessionId}" is not readable; its recorded handoff input cannot be checked: ${String(error)}`,
        { handoffId: record.handoffId, targetSessionId: brandString<SessionId>(targetSessionId), reason: 'SUCCESSOR_UNREADABLE' },
      )
    }
    const inputSeq = record.targetInputSeq ?? 0
    const event = events[inputSeq]
    const source = event?.type === 'user/message' ? event.data.source : undefined
    const text = event?.type === 'user/message'
      ? event.data.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('')
      : undefined
    if (source === undefined || source.kind !== 'session-handoff'
      || source.sessionId !== record.sourceSessionId
      || source.throughSeq !== record.sourceThroughSeq
      || source.contentHash !== record.contentHash
      || text !== renderHandoffContent({
        sourceSessionId: record.sourceSessionId,
        sourceThroughSeq: record.sourceThroughSeq,
        contentHash: record.contentHash,
        content: record.content,
        evidenceRefs: record.evidenceRefs,
      })) {
      throw new RemoteError(
        'session/handoff-unverified',
        `successor "${targetSessionId}" does not record the admitted handoff input at seq ${String(inputSeq)}`,
        { handoffId: record.handoffId, targetSessionId: brandString<SessionId>(targetSessionId), reason: 'INPUT_MISMATCH' },
      )
    }
  }

  /**
   * Record whether the first model request of a watched successor carried the
   * handoff body. Later requests are ignored: only the continuation request
   * that starts the successor's work counts as evidence.
   */
  private observeRequest(options: GenerateOptions): void {
    if (options.sessionId === undefined || !isAgentLoopRequest(options)) return
    const handoffId = this.watched.get(options.sessionId)
    if (handoffId === undefined) return
    if (this.attestations.has(handoffId)) return
    const record = this.domain?.table('handoffs').get(handoffId)
    if (record === undefined) return
    const expected = renderHandoffContent({
      sourceSessionId: record.sourceSessionId,
      sourceThroughSeq: record.sourceThroughSeq,
      contentHash: record.contentHash,
      content: record.content,
      evidenceRefs: record.evidenceRefs,
    })
    const messageIndex = options.messages.findIndex(message => textOf(message).includes(expected))
    const attestation: RequestAttestation = {
      matched: messageIndex >= 0,
      observedAt: Date.now(),
      messageIndex,
    }
    this.attestations.set(handoffId, attestation)
    void this.ledger.table('handoffs').put(handoffId, {
      ...record,
      requestEvidence: attestation,
      updatedAt: attestation.observedAt,
    }).catch((error: unknown) => {
      this.ctx.logger.warn(`session-handoff: request evidence for "${handoffId}" was not persisted: ${String(error)}`)
    })
  }

  private async serialize<Value>(key: string, operation: () => Promise<Value>): Promise<Value> {
    const result = (this.chains.get(key) ?? Promise.resolve()).then(operation)
    const settled = result.then(() => undefined, () => undefined)
    this.chains.set(key, settled)
    try {
      return await result
    } finally {
      if (this.chains.get(key) === settled) this.chains.delete(key)
    }
  }
}
