/** Host Session handoff: admission, idempotency, boundaries, evidence-gated commit, retirement. */
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { renderHandoffContent } from '@deepseek-ai/dsh-session/fork'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { sessionHandoffDomain } from '../src/handoff.ts'
import type { SessionRequestId } from '../src/types.ts'
import { createSessionTestRemote, type TestSessionRemote } from './test-remote.ts'

const sid = (id: string): SessionId => id as SessionId
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
const message = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

interface Fixture {
  readonly ctx: Context
  readonly root: string
  readonly adapter: MockAdapter
  readonly remote: TestSessionRemote
  readonly harness: Awaited<ReturnType<typeof mountAgentLoopTestHarness>>
}

/** One host fixture: Agent loop, projections, storage, and the Session Controller Remote. */
async function fixture(responses = 6): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-handoff-'))
  onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  ctx.provide('workspaceRegistry', {
    list: () => [],
    archivedSessionIds: [],
    get: () => undefined,
  } as never)
  const adapter = new MockAdapter(Array.from({ length: responses }, () => textResponse('reply')))
  ctx.llm.registerAdapter(['mock'], adapter)
  const remote = await createSessionTestRemote(ctx, {
    defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
    cwd: '/tmp',
  })
  const harness = await mountAgentLoopTestHarness(ctx)
  onTestFinished(async () => { await ctx.fiber.dispose().catch(() => {}) })
  return { ctx, root, adapter, remote, harness }
}

/** Create one idle source Session whose last turn is complete. */
async function sourceSession(fixture: Fixture, prompt: string): Promise<{ agent: Agent; session: Session }> {
  const agent = await fixture.harness.create(sid('source-session'), { provider: 'mock', model: 'mock' }, { cwd: '/tmp' })
  agent.followup(message(prompt))
  await agent.whenIdle()
  return { agent, session: agent.session }
}

const handoffRequest = (
  sourceSessionId: SessionId,
  expectedThroughSeq: number,
  content: string,
  requestId = 'handoff-request-1',
) => ({
  requestId,
  sourceSessionId,
  expectedThroughSeq,
  handoff: { content, sha256: sha256(content), evidenceRefs: ['evidence-1'] },
  target: { provider: 'mock', model: 'mock' },
})

describe('session.prepareHandoff / commitHandoff', () => {
  it('admits the body as the successor input and commits only after the first request carries it', async () => {
    const f = await fixture()
    const source = await sourceSession(f, 'source prompt that must not travel')
    const throughSeq = source.session.snapshotEvents().at(-1)?.seq ?? 0
    const body = 'Handoff body: the next agent resumes at step three.'

    const prepared = await f.remote.prepareHandoff(handoffRequest(source.agent.id, throughSeq, body))
    if (!prepared.ok) throw prepared.error
    expect(prepared.value).toMatchObject({
      phase: 'prepared',
      sourceThroughSeq: throughSeq,
      admittedContentHash: sha256(body),
      targetInputSeq: 0,
    })
    expect(prepared.value.targetSessionId).not.toBe(source.agent.id)

    // The successor starts from the handoff alone: one model-visible message and the cut marker.
    const successor = f.ctx.agents.get(prepared.value.targetSessionId)
    if (successor === undefined) throw new Error('successor agent was not created')
    expect(successor.session.inheritedEventCount).toBe(1)
    expect(successor.session.snapshotEvents().map(event => event.type)).toEqual(['user/message', 'session/end-seed'])
    const input = successor.session.snapshotEvents()[0]
    if (input?.type !== 'user/message') throw new Error('successor seed does not start with a user message')
    expect(input.data.source).toMatchObject({
      kind: 'session-handoff',
      sessionId: source.agent.id,
      throughSeq,
      contentHash: sha256(body),
      evidenceRefs: ['evidence-1'],
    })
    expect(input.data.content).toEqual([{
      type: 'text',
      text: renderHandoffContent({
        sourceSessionId: source.agent.id,
        sourceThroughSeq: throughSeq,
        contentHash: sha256(body),
        content: body,
        evidenceRefs: ['evidence-1'],
      }),
    }])

    // Creation alone is not evidence: no request has been dispatched yet.
    const premature = await f.remote.commitHandoff({
      handoffId: prepared.value.handoffId,
      expectedSourceThroughSeq: throughSeq,
    })
    expect(premature.ok ? null : premature.error).toMatchObject({
      code: 'session/handoff-unverified',
      details: { reason: 'NO_REQUEST_EVIDENCE' },
    })

    successor.followup(message('continue the work'))
    await successor.whenIdle()
    const request = f.adapter.requests.at(-1)
    const requestText = JSON.stringify(request?.messages)
    expect(requestText).toContain(body)
    expect(requestText).toContain(source.agent.id)
    expect(requestText).toContain(String(throughSeq))
    expect(requestText).toContain(sha256(body))
    // Nothing else from the source travelled: no copied history.
    expect(requestText).not.toContain('source prompt that must not travel')

    const committed = await f.remote.commitHandoff({
      handoffId: prepared.value.handoffId,
      expectedSourceThroughSeq: throughSeq,
    })
    if (!committed.ok) throw committed.error
    expect(committed.value).toEqual({
      phase: 'committed',
      successorSessionId: prepared.value.targetSessionId,
    })

    const status = await f.remote.handoffStatus({ handoffId: prepared.value.handoffId })
    if (!status.ok) throw status.error
    expect(status.value).toMatchObject({
      phase: 'committed',
      sourceSessionId: source.agent.id,
      sourceThroughSeq: throughSeq,
      targetSessionId: prepared.value.targetSessionId,
      requestEvidence: { matched: true },
    })
    // Committing again is idempotent.
    const again = await f.remote.commitHandoff({
      handoffId: prepared.value.handoffId,
      expectedSourceThroughSeq: throughSeq,
    })
    if (!again.ok) throw again.error
    expect(again.value).toEqual(committed.value)
  })

  it('retires the source for prompts and background wakeups while its history stays readable', async () => {
    const f = await fixture()
    const source = await sourceSession(f, 'work that continues elsewhere')
    const throughSeq = source.session.snapshotEvents().at(-1)?.seq ?? 0
    const body = 'Retirement body.'
    const prepared = await f.remote.prepareHandoff(handoffRequest(source.agent.id, throughSeq, body))
    if (!prepared.ok) throw prepared.error
    const successor = f.ctx.agents.get(prepared.value.targetSessionId)
    if (successor === undefined) throw new Error('successor agent was not created')
    successor.followup(message('go on'))
    await successor.whenIdle()
    const committed = await f.remote.commitHandoff({
      handoffId: prepared.value.handoffId,
      expectedSourceThroughSeq: throughSeq,
    })
    if (!committed.ok) throw committed.error

    // A new client prompt on the retired source reports the successor identity.
    const prompt = await f.remote.prompt({
      requestId: 'late-prompt' as SessionRequestId,
      sessionId: source.agent.id,
      mode: 'queue',
      content: [{ type: 'text', text: 'one more thing' }],
    })
    expect(prompt.ok).toBe(false)
    if (prompt.ok) throw new Error('a retired source accepted a prompt')
    expect(prompt.error).toMatchObject({
      code: 'session/superseded',
      details: { sessionId: source.agent.id, successorSessionId: prepared.value.targetSessionId },
    })

    // A background driver (schedule, goal continuation) resolves an Agent before
    // waking it, and meets the same stable error.
    const resolved = await f.ctx.sessionController.resolveAgent(source.agent.id)
    expect('error' in resolved).toBe(true)
    if ('error' in resolved) {
      expect(resolved.error).toMatchObject({
        code: 'session/superseded',
        details: { successorSessionId: prepared.value.targetSessionId },
      })
    }

    // History stays readable: the cold read is untouched by retirement.
    const observed = await f.ctx.sessionQuery.observeSession(source.agent.id)
    expect(observed.events.some(event => event.type === 'user/message')).toBe(true)
  })

  it('persists the retirement across a host restart', async () => {
    const f = await fixture()
    const source = await sourceSession(f, 'restart scope')
    const throughSeq = source.session.snapshotEvents().at(-1)?.seq ?? 0
    const prepared = await f.remote.prepareHandoff(handoffRequest(source.agent.id, throughSeq, 'restart body'))
    if (!prepared.ok) throw prepared.error
    const successor = f.ctx.agents.get(prepared.value.targetSessionId)
    if (successor === undefined) throw new Error('successor agent was not created')
    successor.followup(message('continue'))
    await successor.whenIdle()
    const committed = await f.remote.commitHandoff({
      handoffId: prepared.value.handoffId,
      expectedSourceThroughSeq: throughSeq,
    })
    if (!committed.ok) throw committed.error
    const root = f.root
    const successorId = prepared.value.targetSessionId
    await f.ctx.fiber.dispose()

    const restarted = new Context()
    await mountAgentLoopTestDependencies(restarted)
    await restarted.plugin(Storage)
    await restarted.plugin(StorageJson, { root })
    await restarted.plugin(StorageDomain, { backend: 'json' })
    restarted.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [], get: () => undefined } as never)
    const restartedRemote = await createSessionTestRemote(restarted, {
      defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
      cwd: '/tmp',
    })
    onTestFinished(async () => { await restarted.fiber.dispose().catch(() => {}) })

    const resolved = await restarted.sessionController.resolveAgent(source.agent.id)
    expect('error' in resolved).toBe(true)
    if ('error' in resolved) {
      expect(resolved.error).toMatchObject({
        code: 'session/superseded',
        details: { successorSessionId: successorId },
      })
    }
    const status = await restartedRemote.handoffStatus({ handoffId: prepared.value.handoffId })
    if (!status.ok) throw status.error
    expect(status.value.phase).toBe('committed')
  })

  it('creates one successor per request id, even when the request is repeated', async () => {
    const f = await fixture()
    const source = await sourceSession(f, 'idempotency scope')
    const throughSeq = source.session.snapshotEvents().at(-1)?.seq ?? 0
    const request = handoffRequest(source.agent.id, throughSeq, 'idempotent body')
    const first = await f.remote.prepareHandoff(request)
    if (!first.ok) throw first.error
    const second = await f.remote.prepareHandoff(request)
    if (!second.ok) throw second.error
    expect(second.value.targetSessionId).toBe(first.value.targetSessionId)
    expect(second.value.handoffId).toBe(first.value.handoffId)
    const seeded = [...f.ctx.sessions.list()].filter(session => session.inheritedEventCount === 1)
    expect(seeded).toHaveLength(1)

    // Reusing the request id for different content is a conflict, not a second successor.
    const conflicting = await f.remote.prepareHandoff({ ...request, handoff: {
      content: 'different body',
      sha256: sha256('different body'),
      evidenceRefs: [],
    } })
    expect(conflicting.ok).toBe(false)
    if (!conflicting.ok) expect(conflicting.error.code).toBe('session/handoff-conflict')
  })

  it('refuses the wrong digest instead of recording an unverifiable body', async () => {
    const f = await fixture()
    const source = await sourceSession(f, 'digest scope')
    const throughSeq = source.session.snapshotEvents().at(-1)?.seq ?? 0
    const refused = await f.remote.prepareHandoff({
      ...handoffRequest(source.agent.id, throughSeq, 'the real body'),
      handoff: { content: 'the real body', sha256: sha256('a different body'), evidenceRefs: [] },
    })
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.error).toMatchObject({
        code: 'session/handoff-content-mismatch',
        details: { expectedSha256: sha256('a different body'), actualSha256: sha256('the real body') },
      })
    }
  })

  it('reports a running source as busy and a moved source as a conflict', async () => {
    const f = await fixture()
    const source = await sourceSession(f, 'boundary scope')
    const throughSeq = source.session.snapshotEvents().at(-1)?.seq ?? 0

    // A new turn after the cut is a conflict; the source is never silently truncated.
    source.agent.followup(message('late work'))
    await source.agent.whenIdle()
    f.adapter.requests.length = 0
    const moved = await f.remote.prepareHandoff(handoffRequest(source.agent.id, throughSeq, 'boundary body'))
    expect(moved.ok).toBe(false)
    if (!moved.ok) {
      expect(moved.error).toMatchObject({
        code: 'session/handoff-conflict',
        details: { expectedThroughSeq: throughSeq },
      })
      expect((moved.error.details as { currentThroughSeq: number }).currentThroughSeq).toBeGreaterThan(throughSeq)
    }
  })

  it('reports an open turn as busy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-handoff-busy-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [], get: () => undefined } as never)
    const adapter = new MockAdapter(['hang'])
    ctx.llm.registerAdapter(['mock'], adapter)
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
      cwd: '/tmp',
    })
    const harness = await mountAgentLoopTestHarness(ctx)
    onTestFinished(async () => { await ctx.fiber.dispose().catch(() => {}) })
    const agent = await harness.create(sid('busy-source'), { provider: 'mock', model: 'mock' }, { cwd: '/tmp' })
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('user/message', message('still running'), { surfaceOp: 'append' })
    const busy = await remote.prepareHandoff(handoffRequest(agent.id, 0, 'busy body'))
    expect(busy.ok).toBe(false)
    if (!busy.ok) {
      expect(busy.error).toMatchObject({ code: 'session/handoff-busy', details: { reason: 'turn 1 is open' } })
    }
  })

  it('refuses to commit when the first request did not carry the body', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-handoff-lost-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [], get: () => undefined } as never)
    const adapter = new MockAdapter(Array.from({ length: 4 }, () => textResponse('reply')))
    ctx.llm.registerAdapter(['mock'], adapter)
    const harness = await mountAgentLoopTestHarness(ctx)
    onTestFinished(async () => { await ctx.fiber.dispose().catch(() => {}) })

    // A crashed prepare that recorded its intent but never delivered the body:
    // the durable ledger holds the record while the successor starts empty.
    const source = await harness.create(sid('lost-source'), { provider: 'mock', model: 'mock' }, { cwd: '/tmp' })
    source.followup(message('lost scope'))
    await source.whenIdle()
    const throughSeq = source.session.snapshotEvents().at(-1)?.seq ?? 0
    const body = 'body that never reached the successor'
    const facility = ctx.get('storageDomain')
    if (facility === undefined) throw new Error('storage domain is not mounted')
    const domain = await facility.open(sessionHandoffDomain)
    const now = Date.now()
    await domain.table('handoffs').put('handoff-lost', {
      handoffId: 'handoff-lost',
      requestId: 'lost-request',
      sourceSessionId: source.id,
      sourceThroughSeq: throughSeq,
      content: body,
      contentHash: sha256(body),
      evidenceRefs: [],
      phase: 'prepared',
      targetSessionId: sid('lost-successor'),
      targetInputSeq: 0,
      target: { workspaceId: null, agentPreset: null, provider: 'mock', model: 'mock' },
      requestEvidence: null,
      failure: null,
      successorSessionId: null,
      preparedAt: now,
      updatedAt: now,
    })
    await domain.table('requests').put('lost-request', { handoffId: 'handoff-lost' })
    await domain.close()
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
      cwd: '/tmp',
    })

    const successor = await harness.create(sid('lost-successor'), { provider: 'mock', model: 'mock' }, { cwd: '/tmp' })
    // The controller announces readiness through its first ledger read.
    const ready = await remote.handoffStatus({ handoffId: 'handoff-lost' })
    if (!ready.ok) throw ready.error
    expect(ready.value.phase).toBe('prepared')
    successor.followup(message('continue without the body'))
    await successor.whenIdle()
    expect(JSON.stringify(adapter.requests.at(-1)?.messages)).not.toContain(body)

    const refused = await remote.commitHandoff({ handoffId: 'handoff-lost', expectedSourceThroughSeq: throughSeq })
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.error).toMatchObject({
        code: 'session/handoff-unverified',
        details: { reason: 'REQUEST_WITHOUT_CONTENT' },
      })
    }
    const status = await remote.handoffStatus({ requestId: 'lost-request' })
    if (!status.ok) throw status.error
    expect(status.value.phase).toBe('prepared')
    // The source was not retired by an unverified commit.
    expect(await ctx.sessionController.resolveAgent(source.id)).toMatchObject({ agent: { id: source.id } })
  })

  it('reports a conflict when the source gains a turn after the prepared cut', async () => {
    const f = await fixture()
    const source = await sourceSession(f, 'post-cut scope')
    const throughSeq = source.session.snapshotEvents().at(-1)?.seq ?? 0
    const prepared = await f.remote.prepareHandoff(handoffRequest(source.agent.id, throughSeq, 'post-cut body'))
    if (!prepared.ok) throw prepared.error
    const successor = f.ctx.agents.get(prepared.value.targetSessionId)
    if (successor === undefined) throw new Error('successor agent was not created')
    successor.followup(message('continue'))
    await successor.whenIdle()

    source.agent.followup(message('the source kept working'))
    await source.agent.whenIdle()
    const refused = await f.remote.commitHandoff({
      handoffId: prepared.value.handoffId,
      expectedSourceThroughSeq: throughSeq,
    })
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.error.code).toBe('session/handoff-conflict')
      expect(refused.error.details).toMatchObject({ expectedThroughSeq: throughSeq })
    }
    // A different expected cut is also a conflict, never a silent retarget.
    const mismatched = await f.remote.commitHandoff({
      handoffId: prepared.value.handoffId,
      expectedSourceThroughSeq: throughSeq + 1,
    })
    expect(mismatched.ok).toBe(false)
    if (!mismatched.ok) expect(mismatched.error.code).toBe('session/handoff-conflict')
  })

  it('reports a prepare that died with its host as failed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-handoff-interrupted-'))
    onTestFinished(async () => { await rm(root, { recursive: true, force: true }) })
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Storage)
    await ctx.plugin(StorageJson, { root })
    await ctx.plugin(StorageDomain, { backend: 'json' })
    ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [], get: () => undefined } as never)
    const adapter = new MockAdapter(Array.from({ length: 4 }, () => textResponse('reply')))
    ctx.llm.registerAdapter(['mock'], adapter)
    const harness = await mountAgentLoopTestHarness(ctx)
    onTestFinished(async () => { await ctx.fiber.dispose().catch(() => {}) })

    const source = await harness.create(sid('interrupted-source'), { provider: 'mock', model: 'mock' }, { cwd: '/tmp' })
    source.followup(message('interrupted scope'))
    await source.whenIdle()
    const throughSeq = source.session.snapshotEvents().at(-1)?.seq ?? 0
    const facility = ctx.get('storageDomain')
    if (facility === undefined) throw new Error('storage domain is not mounted')
    const domain = await facility.open(sessionHandoffDomain)
    const now = Date.now()
    await domain.table('handoffs').put('handoff-interrupted', {
      handoffId: 'handoff-interrupted',
      requestId: 'interrupted-request',
      sourceSessionId: source.id,
      sourceThroughSeq: throughSeq,
      content: 'interrupted body',
      contentHash: sha256('interrupted body'),
      evidenceRefs: [],
      phase: 'preparing',
      targetSessionId: null,
      targetInputSeq: null,
      target: { workspaceId: null, agentPreset: null, provider: 'mock', model: 'mock' },
      requestEvidence: null,
      failure: null,
      successorSessionId: null,
      preparedAt: now,
      updatedAt: now,
    })
    await domain.table('requests').put('interrupted-request', { handoffId: 'handoff-interrupted' })
    await domain.close()

    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
      cwd: '/tmp',
    })
    const status = await remote.handoffStatus({ requestId: 'interrupted-request' })
    if (!status.ok) throw status.error
    expect(status.value).toMatchObject({
      phase: 'failed',
      failure: { code: 'PREPARE_INTERRUPTED' },
    })
    // Retrying the same request id reports the failure instead of minting a successor.
    const retried = await remote.prepareHandoff(handoffRequest(source.id, throughSeq, 'interrupted body', 'interrupted-request'))
    expect(retried.ok).toBe(false)
    if (!retried.ok) expect(retried.error.code).toBe('session/handoff-failed')
    expect([...ctx.sessions.list()].filter(session => session.inheritedEventCount === 1)).toHaveLength(0)
  })

  it('reports the capability as unavailable when the host composes no storage', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [], get: () => undefined } as never)
    const adapter = new MockAdapter(Array.from({ length: 4 }, () => textResponse('reply')))
    ctx.llm.registerAdapter(['mock'], adapter)
    const remote = await createSessionTestRemote(ctx, {
      defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
      cwd: '/tmp',
    })
    const harness = await mountAgentLoopTestHarness(ctx)
    onTestFinished(async () => { await ctx.fiber.dispose().catch(() => {}) })
    const agent = await harness.create(sid('no-storage-source'), { provider: 'mock', model: 'mock' }, { cwd: '/tmp' })
    agent.followup(message('no storage scope'))
    await agent.whenIdle()
    const throughSeq = agent.session.snapshotEvents().at(-1)?.seq ?? 0

    const refused = await remote.prepareHandoff(handoffRequest(agent.id, throughSeq, 'unavailable body'))
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.error.code).toBe('session/handoff-unavailable')
    // Session work is unaffected: the ledger's absence never blocks activation.
    const resolved = await ctx.sessionController.resolveAgent(agent.id)
    expect('error' in resolved).toBe(false)
  })

  it('reports an unknown handoff instead of guessing', async () => {
    const f = await fixture()
    const missing = await f.remote.handoffStatus({ handoffId: 'handoff-does-not-exist' })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('session/handoff-not-found')
    const unknown = await f.remote.commitHandoff({ handoffId: 'handoff-does-not-exist', expectedSourceThroughSeq: 0 })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.error.code).toBe('session/handoff-not-found')
  })

  it('records a failed phase when the successor cannot be created', async () => {
    const f = await fixture()
    const source = await sourceSession(f, 'failure scope')
    const throughSeq = source.session.snapshotEvents().at(-1)?.seq ?? 0
    const create = vi.spyOn(f.ctx.agents, 'create').mockRejectedValueOnce(new Error('agent factory refused'))
    const failed = await f.remote.prepareHandoff(handoffRequest(source.agent.id, throughSeq, 'failure body'))
    create.mockRestore()
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.error.code).toBe('session/handoff-failed')
    const status = await f.remote.handoffStatus({ requestId: 'handoff-request-1' })
    if (!status.ok) throw status.error
    expect(status.value).toMatchObject({ phase: 'failed', targetSessionId: null })
    expect(status.value.failure?.code).toBe('session/handoff-failed')
    // The failed request id stays failed: a repeat does not mint a second successor.
    const repeat = await f.remote.prepareHandoff(handoffRequest(source.agent.id, throughSeq, 'failure body'))
    expect(repeat.ok).toBe(false)
    if (!repeat.ok) expect(repeat.error.code).toBe('session/handoff-failed')
  })
})
