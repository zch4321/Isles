import { messageKey } from '@isles/contracts';
import type { MessageRef, Run, RunItem, RunStatus } from '@isles/contracts';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';
import {
  deliveryAddress,
  deliveryMessageJoin,
  deliveryReasons,
  initialRunDeliveries,
} from './delivery-sql.js';
import { Repository, now } from './repository.js';
import {
  agents,
  deliveries,
  messages,
  questions,
  runItems,
  runs,
  steerBatches,
  SYSTEM_ID,
} from './schema.js';
import type { ClaimedChannel } from './inputs.js';

export class RunRepository extends Repository {
  /** Atomically claim one initial input using the same policy as in-turn steering. */
  start(agentId: string, threadId: string): { run: Run; input: ClaimedChannel[] } | undefined {
    return this.store.change(() => {
      const selection = this.store.inputs.select(agentId);
      if (!selection) return undefined;
      const id = randomUUID();
      this.db
        .insert(runs)
        .values({
          id,
          agentId,
          threadId,
          inputRefs: selection.included.map(({ channelId, seq }) => ({ channelId, seq })),
          status: 'active',
          phase: 'starting',
          createdAt: now(),
        })
        .run();
      this.store.deliveries.markClaim(agentId, selection.included, {
        status: 'in_flight',
        mode: 'turn',
        runId: id,
      });
      this.store.deliveries.markClaim(agentId, selection.skipped, { status: 'folded', runId: id });
      this.store.event('run', { agentId }, { runId: id, status: 'active', phase: 'starting' });
      return {
        run: this.get(id),
        input: this.store.inputs.claimed(selection),
      };
    });
  }

  findNative(agentId: string, sessionId: string, turnId: string): Run | undefined {
    const row = this.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.agentId, agentId), eq(runs.threadId, sessionId), eq(runs.turnId, turnId)))
      .get();
    return row ? this.get(row.id) : undefined;
  }

  /** Record one native activity that began without a claimed Isles message. */
  observe(agentId: string, sessionId: string, turnId: string): Run {
    return this.store.change(() => {
      const existing = this.findNative(agentId, sessionId, turnId);
      if (existing) return existing;
      const id = randomUUID();
      this.db
        .insert(runs)
        .values({
          id,
          agentId,
          threadId: sessionId,
          turnId,
          status: 'active',
          phase: 'running',
          createdAt: now(),
        })
        .run();
      this.store.event('run', { agentId }, { runId: id });
      return this.get(id);
    });
  }

  accept(runId: string, turnId: string) {
    this.store.change(() => {
      const run = this.get(runId);
      if (run.turnId && run.turnId !== turnId)
        throw new HttpError(409, '输入确认的原生 turn 与执行不符');
      this.db
        .update(runs)
        .set({
          turnId,
          ...(run.status === 'active'
            ? { phase: run.phase === 'waiting' ? ('waiting' as const) : ('running' as const) }
            : {}),
        })
        .where(eq(runs.id, runId))
        .run();
      const accepted = this.db
        .update(deliveries)
        .set({ turnId, status: 'seen', mode: 'accepted', reason: null, updatedAt: now() })
        .where(
          and(
            initialRunDeliveries(runId),
            eq(deliveries.mode, 'turn'),
            inArray(deliveries.status, ['in_flight', 'unknown', 'dropped', 'rejected']),
          ),
        )
        .returning(deliveryAddress)
        .all();
      this.store.deliveries.events(accepted, 'seen', { runId, mode: 'accepted' });
      if (run.finishedAt) this.notifySenders(runId);
      this.store.event('run', { agentId: run.agentId }, { runId });
    });
  }

  setPhase(runId: string, phase: NonNullable<Run['phase']>): void {
    this.store.change(() => {
      const updated = this.db
        .update(runs)
        .set({ phase })
        .where(and(eq(runs.id, runId), eq(runs.status, 'active'), ne(runs.phase, phase)))
        .returning({ agentId: runs.agentId })
        .get();
      if (updated) this.store.event('run', updated, { runId, phase });
    });
  }

  finish(
    runId: string,
    status: Exclude<RunStatus, 'active'>,
    delivery: 'rejected' | 'dropped' | 'unknown',
    error: string | null = null,
    rejectedImageModel?: string,
  ) {
    this.store.change(() => {
      const run = this.get(runId);
      // Completion cannot acknowledge a pending steer. Stop/shutdown must settle it,
      // including when the native completion arrived before its submission ACK.
      if (status === 'interrupted' || status === 'unknown')
        this.store.steers.settlePending(runId, 'unknown', error);
      if (run.finishedAt) return;
      this.db
        .update(runs)
        .set({ status, phase: null, error, rejectedImageModel, finishedAt: now() })
        .where(eq(runs.id, runId))
        .run();
      const finished = this.db
        .update(deliveries)
        .set({ status: delivery, reason: error ?? deliveryReasons[delivery], updatedAt: now() })
        .where(and(initialRunDeliveries(runId), eq(deliveries.status, 'in_flight')))
        .returning(deliveryAddress)
        .all();
      if (delivery === 'rejected')
        this.store.deliveries.restoreClaim(
          and(initialRunDeliveries(runId), eq(deliveries.status, 'folded')),
          {
            runId,
          },
        );
      this.store.questions.expirePending(eq(questions.runId, runId));
      this.store.event('run', { agentId: run.agentId }, { runId, status });
      this.store.deliveries.events(finished, delivery, { runId });
      this.notifySenders(runId);
    });
  }

  /** Join the actual receipt with the terminal run in whichever order they arrive.
   * The notice and the terminal event commit together. Each recipient can wake the
   * sender once, even if a later steer receipt rechecks the same run. */
  notifySenders(runId: string) {
    const run = this.db
      .select({ status: runs.status, agentId: runs.agentId })
      .from(runs)
      .where(eq(runs.id, runId))
      .get();
    if (!run || run.status === 'active' || run.status === 'unknown') return;
    const requested = this.db
      .select({ channelId: messages.channelId, seq: messages.seq, senderId: messages.senderId })
      .from(deliveries)
      .innerJoin(messages, deliveryMessageJoin)
      .innerJoin(agents, eq(agents.id, messages.senderId))
      .where(
        and(
          eq(deliveries.runId, runId),
          eq(deliveries.agentId, run.agentId),
          eq(deliveries.status, 'seen'),
          ne(agents.lifecycle, 'deleted'),
          sql`json_extract(${messages.sourceMeta}, '$.notifyOnIdle') = 1`,
        ),
      )
      .all();
    if (!requested.length) return;
    const member = this.store.agents.get(run.agentId);
    const label = { completed: '已结束', failed: '执行失败', interrupted: '已中断' }[run.status];
    for (const { channelId, seq, senderId } of requested) {
      const self = this.store.channels.selfChannelId(senderId);
      const clientId = `turn-end:${member.id}:${channelId}:${seq}`;
      const notified = this.db
        .select({ seq: messages.seq })
        .from(messages)
        .where(
          and(
            eq(messages.channelId, self),
            eq(messages.senderId, SYSTEM_ID),
            eq(messages.clientId, clientId),
          ),
        )
        .get();
      if (notified) continue;
      const turnEnd = { channelId, seq, agentId: member.id, runId, status: run.status };
      this.store.messages.insert(
        self,
        SYSTEM_ID,
        {
          clientId,
          sourceMeta: { turnEnd },
          body: `${JSON.stringify(member.name)} 处理消息 #${seq} 的回合${label}。`,
        },
        [senderId],
      );
    }
  }

  /** Admin confirmation that an unknown run has ended. */
  resolve(agentId: string, runId: string): void {
    this.store.change(() => {
      const resolved = this.db
        .update(runs)
        .set({ status: 'interrupted' })
        .where(and(eq(runs.id, runId), eq(runs.agentId, agentId), eq(runs.status, 'unknown')))
        .returning({ id: runs.id })
        .get();
      if (!resolved) throw new HttpError(409, '请选择待核对的执行');
      this.store.event('run', { agentId }, { runId, status: 'interrupted' });
      this.notifySenders(runId);
    });
  }

  get(id: string): Run {
    const row = this.db
      .select({
        id: runs.id,
        agentId: runs.agentId,
        threadId: runs.threadId,
        turnId: runs.turnId,
        status: runs.status,
        phase: runs.phase,
        error: runs.error,
        createdAt: runs.createdAt,
        finishedAt: runs.finishedAt,
        inputRefs: runs.inputRefs,
      })
      .from(runs)
      .where(eq(runs.id, id))
      .get();
    if (!row) throw new HttpError(404, '执行不存在');
    const { inputRefs, ...run } = row;
    const inputs: Run['inputs'] = [];
    const added = new Set<string>();
    const add = (ref: MessageRef) => {
      const key = messageKey(ref);
      if (added.has(key)) return;
      added.add(key);
      const group = inputs.find((input) => input.channelId === ref.channelId);
      if (group) group.messageSeqs.push(ref.seq);
      else inputs.push({ channelId: ref.channelId, messageSeqs: [ref.seq] });
    };
    for (const ref of inputRefs) add(ref);
    for (const d of this.db
      .select({
        channelId: deliveries.channelId,
        seq: deliveries.seq,
        steerId: deliveries.steerId,
        included: steerBatches.included,
      })
      .from(deliveries)
      .innerJoin(messages, deliveryMessageJoin)
      .leftJoin(steerBatches, eq(steerBatches.id, deliveries.steerId))
      .where(and(eq(deliveries.runId, id), sql`${deliveries.steerId} is not null`))
      .orderBy(asc(messages.createdAt), asc(messages.seq))
      .all()) {
      if (
        d.steerId &&
        !(JSON.parse(d.included ?? '[]') as MessageRef[]).some(
          (ref) => messageKey(ref) === messageKey(d),
        )
      )
        continue;
      add(d);
    }
    const items = this.db
      .select({
        id: runItems.id,
        type: runItems.type,
        status: runItems.status,
        text: runItems.text,
      })
      .from(runItems)
      .where(eq(runItems.runId, id))
      .all();
    return { ...run, inputs, items };
  }

  /** Read-only, bounded view for other Agents. Never acknowledge messages or expose question answers. */
  inspect(
    agentId: string,
    query: { runId?: string | undefined; offset: number; limit: number; textOffset: number },
  ) {
    const { runId, offset, limit, textOffset } = query;
    const rows = this.db
      .select({
        runId: runs.id,
        sessionId: runs.threadId,
        turnId: runs.turnId,
        status: runs.status,
        phase: runs.phase,
        error: runs.error,
        createdAt: runs.createdAt,
        finishedAt: runs.finishedAt,
      })
      .from(runs)
      .where(and(eq(runs.agentId, agentId), runId ? eq(runs.id, runId) : undefined))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(runId ? 1 : limit + 1)
      .offset(runId ? 0 : offset)
      .all();
    if (!runId)
      return {
        runs: rows.slice(0, limit),
        nextOffset: rows.length > limit ? offset + limit : null,
      };
    const run = rows[0];
    if (!run) throw new HttpError(404, '该成员没有这条执行记录');
    const items = this.db
      .select({
        id: runItems.id,
        type: runItems.type,
        status: runItems.status,
        text: runItems.text,
      })
      .from(runItems)
      .where(and(eq(runItems.runId, runId), ne(runItems.type, 'reasoning')))
      .orderBy(sql`rowid`)
      .limit(limit + 1)
      .offset(offset)
      .all();
    return {
      run,
      items: items.slice(0, limit).map((item, i) => {
        const start = i === 0 ? textOffset : 0;
        const end = start + 4096;
        return {
          ...item,
          text: item.text.slice(start, end),
          offset: offset + i,
          nextTextOffset: item.text.length > end ? end : null,
        };
      }),
      nextOffset: items.length > limit ? offset + limit : null,
    };
  }

  /** Complete snapshots share one transaction and one execution notification. */
  updateItems(runId: string, items: RunItem[]) {
    if (!items.length) return;
    const run = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!run) throw new HttpError(404, '执行不存在');
    if (run.finishedAt) return;
    this.store.change(() => {
      for (const item of items) {
        const text = item.text.slice(-128_000);
        this.db
          .insert(runItems)
          .values({ ...item, text, key: `${runId}:${item.id}`, runId })
          .onConflictDoUpdate({ target: runItems.key, set: { ...item, text } })
          .run();
      }
      this.store.event('run', { agentId: run.agentId }, { runId });
    });
  }

  hasActive(agentId: string): boolean {
    return Boolean(
      this.db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.agentId, agentId), eq(runs.status, 'active')))
        .limit(1)
        .get(),
    );
  }

  recoverOnBoot() {
    // Pending ACKs also exist after a normal native completion. They must never fall
    // through the active-run query and become eligible for redelivery.
    const pendingSteers = this.db
      .select({ id: steerBatches.id })
      .from(steerBatches)
      .where(eq(steerBatches.status, 'pending'))
      .all();
    this.store.change(() => {
      for (const batch of pendingSteers)
        this.store.steers.settle(
          batch.id,
          'uncertain',
          '服务在 steer 确认前退出，请核对原生执行结果。',
          'unknown',
        );
    });
    const active = this.db
      .select({ id: runs.id, agentId: runs.agentId })
      .from(runs)
      .where(eq(runs.status, 'active'))
      .all();
    for (const r of active) {
      if (this.store.agents.get(r.agentId).lifecycle === 'deleted') {
        this.finish(r.id, 'interrupted', 'dropped');
        continue;
      }
      this.finish(r.id, 'unknown', 'unknown', '服务在执行结束前退出，请核对原生执行结果。');
    }
    // Retry each running Agent's connection once on boot; only queued input is scheduled.
    for (const { id, control, health } of this.db
      .select({ id: agents.id, control: agents.control, health: agents.health })
      .from(agents)
      .where(ne(agents.lifecycle, 'deleted'))
      .all()) {
      if (control === 'running')
        this.store.agents.update(id, { health: 'recovering', error: null });
      else if (health === 'recovering') this.store.agents.update(id, { health: 'ok' });
    }
  }
}
