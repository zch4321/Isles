import type { QuestionAnswer, QuestionDefinition, UserQuestion } from '@isles/contracts';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';
import { Repository, now } from './repository.js';
import { questions } from './schema.js';

export class QuestionRepository extends Repository {
  expirePending(scope: SQL): void {
    const expired = this.db
      .update(questions)
      .set({ status: 'expired' })
      .where(and(scope, eq(questions.status, 'pending')))
      .returning({ questionId: questions.id, agentId: questions.agentId, runId: questions.runId })
      .all();
    for (const { agentId, ...data } of expired)
      this.store.event('question', { agentId }, { ...data, status: 'expired' });
  }

  create(
    agentId: string,
    runId: string,
    turnId: string,
    nativeRequestId: string | number,
    definition: QuestionDefinition[],
  ) {
    return this.store.change(() => {
      const id = randomUUID();
      this.db
        .insert(questions)
        .values({
          id,
          agentId,
          runId,
          turnId,
          nativeRequestId: JSON.stringify(nativeRequestId),
          definition: JSON.stringify(definition),
          status: 'pending',
          createdAt: now(),
        })
        .run();
      this.store.runs.setPhase(runId, 'waiting');
      this.store.event('question', { agentId }, { questionId: id, runId, status: 'pending' });
      return id;
    });
  }

  get(id: string) {
    const row = this.db.select().from(questions).where(eq(questions.id, id)).get();
    if (!row) throw new HttpError(404, '问题不存在');
    return { ...row, questions: JSON.parse(row.definition) as QuestionDefinition[] };
  }

  answer(id: string, answers: QuestionAnswer) {
    this.store.change(() => {
      const q = this.get(id);
      const saved = structuredClone(answers);
      for (const question of q.questions)
        if (question.isSecret) saved.answers[question.id] = { answers: ['[redacted]'] };
      this.db
        .update(questions)
        .set({ status: 'answered', answer: JSON.stringify(saved) })
        .where(eq(questions.id, id))
        .run();
      const pending = this.db
        .select()
        .from(questions)
        .where(and(eq(questions.runId, q.runId), eq(questions.status, 'pending')))
        .get();
      if (!pending) this.store.runs.setPhase(q.runId, 'running');
      this.store.event(
        'question',
        { agentId: q.agentId },
        { questionId: id, runId: q.runId, status: 'answered' },
      );
    });
  }

  /** A native phase can release an interaction while its public execution continues. */
  expire(id: string) {
    const question = this.get(id);
    if (question.status !== 'pending') return;
    this.store.change(() => {
      this.db.update(questions).set({ status: 'expired' }).where(eq(questions.id, id)).run();
      const pending = this.db
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.runId, question.runId), eq(questions.status, 'pending')))
        .limit(1)
        .get();
      if (!pending) this.store.runs.setPhase(question.runId, 'running');
      this.store.event(
        'question',
        { agentId: question.agentId },
        { questionId: id, runId: question.runId, status: 'expired' },
      );
    });
  }

  pending(agentIds: string[]): UserQuestion[] {
    if (!agentIds.length) return [];
    return this.db
      .select({
        id: questions.id,
        agentId: questions.agentId,
        runId: questions.runId,
        status: questions.status,
        definition: questions.definition,
        createdAt: questions.createdAt,
      })
      .from(questions)
      .where(and(inArray(questions.agentId, agentIds), eq(questions.status, 'pending')))
      .orderBy(asc(questions.createdAt))
      .all()
      .map(({ definition, ...q }) => ({
        ...q,
        questions: JSON.parse(definition) as QuestionDefinition[],
      }));
  }
}
