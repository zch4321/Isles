import type { MessageRef } from '@isles/contracts';
import { and, eq, inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';
import { deliveryAddress, deliveryReasons } from './delivery-sql.js';
import { Repository, now } from './repository.js';
import { deliveries, runs, steerBatches } from './schema.js';
import type { ClaimedChannel } from './inputs.js';

export class SteerRepository extends Repository {
  claim(
    agentId: string,
    runId: string,
    turnId: string,
  ): { id: string; input: ClaimedChannel[] } | undefined {
    return this.store.change(() => {
      const agent = this.store.agents.get(agentId);
      const run = this.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (
        !agent.steerEnabled ||
        agent.control !== 'running' ||
        agent.lifecycle !== 'active' ||
        agent.health !== 'ok' ||
        !run ||
        run.agentId !== agentId ||
        run.turnId !== turnId ||
        run.status !== 'active' ||
        run.phase === 'starting'
      )
        return undefined;
      const selection = this.store.inputs.select(agentId);
      if (!selection) return undefined;
      const id = randomUUID();
      // Persist only addressing metadata, never a second copy of message bodies or credentials.
      const refs = (items: MessageRef[]) => items.map(({ channelId, seq }) => ({ channelId, seq }));
      this.db
        .insert(steerBatches)
        .values({
          id,
          agentId,
          runId,
          turnId,
          status: 'pending',
          included: JSON.stringify(refs(selection.included)),
          skipped: JSON.stringify(refs(selection.skipped)),
          createdAt: now(),
        })
        .run();
      this.store.deliveries.markClaim(agentId, selection.included, {
        status: 'in_flight',
        mode: 'steer',
        runId,
        turnId,
        steerId: id,
      });
      this.store.deliveries.markClaim(agentId, selection.skipped, {
        status: 'folded',
        runId,
        turnId,
        steerId: id,
      });
      return { id, input: this.store.inputs.claimed(selection) };
    });
  }

  get(id: string) {
    const row = this.db.select().from(steerBatches).where(eq(steerBatches.id, id)).get();
    if (!row) throw new HttpError(404, 'Steer 批次不存在');
    return {
      ...row,
      included: JSON.parse(row.included) as MessageRef[],
      skipped: JSON.parse(row.skipped) as MessageRef[],
    };
  }

  settle(
    id: string,
    status: 'accepted' | 'rejected' | 'uncertain',
    error: string | null,
    delivery: 'seen' | 'pending' | 'dropped' | 'unknown' | 'rejected',
    acceptedRun?: { id: string; turnId: string },
  ) {
    const batch = this.get(id);
    if (batch.status !== 'pending' && !(status === 'accepted' && batch.status === 'uncertain'))
      return;
    this.db
      .update(steerBatches)
      .set({ status, error, finishedAt: now() })
      .where(eq(steerBatches.id, id))
      .run();
    const batchDelivery = eq(deliveries.steerId, id);
    if (status === 'rejected')
      this.store.deliveries.restoreClaim(and(batchDelivery, eq(deliveries.status, 'folded')), {
        runId: batch.runId,
        steerId: id,
      });
    if (delivery === 'pending') {
      this.store.deliveries.restoreClaim(and(batchDelivery, eq(deliveries.status, 'in_flight')), {
        runId: batch.runId,
        steerId: id,
      });
      return;
    }
    const changed = this.db
      .update(deliveries)
      .set({
        status: delivery,
        reason: error ?? (delivery === 'seen' ? null : deliveryReasons[delivery]),
        ...(acceptedRun
          ? { mode: 'accepted', runId: acceptedRun.id, turnId: acceptedRun.turnId }
          : {}),
        updatedAt: now(),
      })
      .where(
        and(
          batchDelivery,
          eq(deliveries.mode, 'steer'),
          inArray(
            deliveries.status,
            status === 'accepted' ? ['in_flight', 'unknown', 'dropped', 'rejected'] : ['in_flight'],
          ),
        ),
      )
      .returning(deliveryAddress)
      .all();
    this.store.deliveries.events(changed, delivery, {
      runId: acceptedRun?.id ?? batch.runId,
      steerId: id,
    });
  }

  accept(id: string, acceptedTurnId: string, acceptedRunId?: string) {
    this.store.change(() => {
      const batch = this.get(id);
      if (batch.status === 'accepted' || batch.status === 'rejected') return;
      const original = this.store.runs.get(batch.runId);
      const accepted = acceptedRunId ? this.store.runs.get(acceptedRunId) : original;
      if (
        accepted.agentId !== batch.agentId ||
        accepted.threadId !== original.threadId ||
        accepted.turnId !== acceptedTurnId ||
        (!acceptedRunId && batch.turnId !== acceptedTurnId)
      )
        throw new HttpError(409, 'Steer 确认的原生 turn 与执行不符');
      this.settle(id, 'accepted', null, 'seen', {
        id: accepted.id,
        turnId: acceptedTurnId,
      });
      if (accepted.finishedAt) this.store.runs.notifySenders(accepted.id);
      if (accepted.id !== original.id) {
        this.store.event('run', { agentId: batch.agentId }, { runId: original.id });
        this.store.event('run', { agentId: batch.agentId }, { runId: accepted.id });
      }
    });
  }

  reject(id: string, error: string, outcome: 'pending' | 'rejected' = 'pending') {
    this.store.change(() => this.settle(id, 'rejected', error, outcome));
  }

  uncertain(id: string, error: string) {
    this.store.change(() => this.settle(id, 'uncertain', error, 'unknown'));
  }

  settlePending(runId: string, delivery: 'dropped' | 'unknown', error: string | null) {
    const batches = this.db
      .select({ id: steerBatches.id })
      .from(steerBatches)
      .where(and(eq(steerBatches.runId, runId), eq(steerBatches.status, 'pending')))
      .all();
    for (const batch of batches) this.settle(batch.id, 'uncertain', error, delivery);
  }
}
