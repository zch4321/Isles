import type { MessageImage, Run } from '@isles/contracts';
import type { HarnessRegistry } from '../harness/registry.js';
import {
  HarnessSubmissionRejected,
  HarnessImageInputUnsupported,
  type HarnessSession,
  type HarnessInputImage,
  type HarnessTurnInput,
} from '../harness/types.js';
import type { Redactor } from '../errors.js';
import type { Logger } from '../logging.js';
import { formatImageLabel, formatMessages, messageLabelsFor } from '../runtime/envelope.js';
import type { MessageImages } from '../runtime/images.js';
import type { AgentRecord, AttentionNotice, ClaimedChannel, Store } from '../storage/store.js';
import type { Active, AgentHandle, NativeActivities } from './native-activities.js';

class InputPreparationChanged extends Error {
  constructor() {
    super('消息投递状态已更新，仍待处理的消息保留在队列');
  }
}
interface PreparedImage {
  channel: ClaimedChannel['channel'];
  seq: number;
  image: MessageImage;
  index: number;
  native: Omit<HarnessInputImage, 'label'>;
}

/** Submit queued input or steer a live turn and settle its actual consumption receipt. */
export class InputDispatcher {
  constructor(
    private readonly store: Store,
    private readonly harnesses: HarnessRegistry,
    private readonly images: MessageImages,
    private readonly activities: NativeActivities,
    private readonly redactor: Redactor,
    private readonly log: Logger,
    private readonly isClosing: () => boolean,
    private readonly runnable: (id: string) => boolean,
    private readonly kick: (id: string) => void,
  ) {}

  private async inputImagePaths(agent: AgentRecord, input: ClaimedChannel[]) {
    return this.images.materialize(
      agent,
      input.flatMap((entry) => entry.messages.flatMap((message) => message.images)),
    );
  }
  private async nativeImages(
    agent: AgentRecord,
    input: ClaimedChannel[],
  ): Promise<PreparedImage[]> {
    const paths = await this.inputImagePaths(agent, input);
    const images: PreparedImage[] = [];
    for (const entry of input)
      for (const message of entry.messages)
        for (const [index, image] of message.images.entries()) {
          const loaded = await this.images.load(image);
          images.push({
            channel: entry.channel,
            seq: message.seq,
            image,
            index,
            native: { id: image.id, path: paths.get(image.id)!, ...loaded },
          });
        }
    return images;
  }
  private canSteer(id: string, handle: AgentHandle, active: Active) {
    const agent = this.store.agents.get(id);
    return (
      !this.isClosing() &&
      handle.active === active &&
      !!handle.session &&
      !!active.turnId &&
      !active.steerRejected &&
      !handle.interrupting &&
      !handle.receiving &&
      JSON.stringify(agent.workspacePaths) === JSON.stringify(handle.workspacePaths) &&
      agent.steerEnabled &&
      this.runnable(id) &&
      this.harnesses.get(agent.harness).descriptor.capabilities.steer &&
      !this.store.runs.get(active.run.id).finishedAt
    );
  }
  kickSteer(id: string, handle: AgentHandle, active: Active) {
    if (handle.steerTask || active.steerTask || !this.canSteer(id, handle, active)) return;
    // Let native callbacks finish binding the initial turn before claiming more input.
    active.steerTask = Promise.resolve()
      .then(async () => {
        if (!this.canSteer(id, handle, active)) return;
        const client = handle.session!;
        const turnId = active.turnId!;
        const batch = this.store.steers.claim(id, active.run.id, turnId);
        if (!batch) return;
        const refs = batch.input.flatMap((entry) => entry.messages);
        active.steerBatchId = batch.id;
        active.steerSubmitted = false;
        try {
          let paths: Map<string, string>;
          try {
            paths = batch.input.some((entry) =>
              entry.messages.some((message) => message.images.length),
            )
              ? await this.inputImagePaths(this.store.agents.get(id), batch.input)
              : new Map();
          } catch (error) {
            if (!this.store.inputs.isRunInputPending(active.run.id, refs, batch.id))
              throw new InputPreparationChanged();
            throw new HarnessSubmissionRejected(this.redactor.text(error));
          }
          if (
            !this.canSteer(id, handle, active) ||
            handle.session !== client ||
            !this.store.inputs.isRunInputPending(active.run.id, refs, batch.id)
          )
            throw new InputPreparationChanged();
          const attention = this.store.attention.notices(id);
          const text = formatMessages(messageLabelsFor(this.store, id), batch.input, {
            imagePaths: paths,
            attention,
          });
          active.steerSubmitted = true;
          const response = await client.steer!({
            sessionId: active.run.threadId,
            expectedTurnId: turnId,
            batchId: batch.id,
            text,
          });
          const actual =
            this.store.runs.findNative(id, active.run.threadId, response.turnId) ??
            this.store.runs.observe(id, active.run.threadId, response.turnId);
          if (!actual.finishedAt) {
            if (
              handle.session === client &&
              !this.isClosing() &&
              this.store.agents.get(id).control === 'running'
            )
              this.activities.observe(id, handle, actual.threadId, response.turnId);
            else {
              const stopped = this.store.agents.get(id).control === 'stopped';
              this.store.runs.finish(
                actual.id,
                stopped ? 'interrupted' : 'unknown',
                'unknown',
                '原生连接已关闭，投递已确认',
              );
            }
          }
          this.store.steers.accept(batch.id, response.turnId, actual.id);
          this.store.attention.acknowledge(id, attention);
          this.log.debug(
            { agentId: id, runId: active.run.id, batchId: batch.id },
            'Steer accepted',
          );
        } catch (error) {
          const reason = this.redactor.text(error);
          if (error instanceof InputPreparationChanged) {
            this.store.steers.reject(batch.id, reason);
            return;
          }
          const context = { err: error, agentId: id, runId: active.run.id, batchId: batch.id };
          if (error instanceof HarnessSubmissionRejected) {
            this.log.warn(context, 'Steer rejected; messages return to the queue');
            this.store.steers.reject(batch.id, reason);
            // A turn may have ended before its completion notification arrived. Retry only
            // through the next normal turn, not repeatedly against this native turn.
            active.steerRejected = true;
          } else {
            this.log.error(context, 'Steer result is uncertain');
            this.store.steers.uncertain(batch.id, reason);
            if (
              !this.isClosing() &&
              this.runnable(id) &&
              handle.active === active &&
              handle.session === client &&
              this.store.agents.get(id).control === 'running'
            )
              this.store.agents.update(id, {
                health: 'error',
                error: `Steer 投递结果待核对：${reason}`,
              });
          }
        }
      })
      .finally(() => {
        delete active.steerBatchId;
        delete active.steerSubmitted;
        delete active.steerTask;
        delete handle.steerTask;
        delete handle.steering;
        if (this.store.inputs.hasPendingMessages(id) || (!handle.activities.size && handle.refresh))
          this.kick(id);
      });
    handle.steerTask = active.steerTask;
    handle.steering = active;
  }
  private formatTurnInput(
    id: string,
    input: ClaimedChannel[],
    preparedImages: PreparedImage[],
    attention: AttentionNotice[],
  ) {
    const labels = messageLabelsFor(this.store, id);
    const images = preparedImages.map(({ channel, seq, image, index, native }) => ({
      ...native,
      label: formatImageLabel(labels, channel, { seq }, image, index),
    }));
    return {
      text: formatMessages(labels, input, { attention }),
      ...(images.length ? { images } : {}),
    };
  }

  async turn(
    id: string,
    handle: AgentHandle,
    client: HarnessSession,
    agent: AgentRecord,
    run: Run,
    input: ClaimedChannel[],
  ) {
    const active = this.activities.activity(run, null);
    const refs = input.flatMap((entry) => entry.messages);
    active.submitStarted = false;
    const pending: NonNullable<AgentHandle['submitting']> = { active, buffered: [] };
    handle.submitting = pending;
    try {
      let preparedImages: PreparedImage[] = [];
      try {
        if (input.some((entry) => entry.messages.some((message) => message.images.length)))
          preparedImages = await this.nativeImages(agent, input);
      } catch (error) {
        if (!this.store.inputs.isRunInputPending(run.id, refs)) throw new InputPreparationChanged();
        throw new HarnessSubmissionRejected(this.redactor.text(error));
      }
      if (active.finished || handle.session !== client || this.isClosing() || !this.runnable(id))
        throw new HarnessSubmissionRejected('Agent 已停止，消息保留当前投递状态');
      if (!this.store.inputs.isRunInputPending(run.id, refs)) throw new InputPreparationChanged();
      let attention = this.store.attention.notices(id);
      const submission: HarnessTurnInput = {
        ...this.formatTurnInput(id, input, preparedImages, attention),
        sessionId: run.threadId,
        runId: run.id,
        model: agent.model,
        reasoningEffort: agent.reasoningEffort,
        workspace: agent.workspace,
        submissionState: (state) => {
          if (state === 'preparing') {
            active.submitStarted = false;
            return;
          }
          if (
            active.finished ||
            handle.session !== client ||
            this.isClosing() ||
            !this.runnable(id) ||
            !this.store.inputs.isRunInputPending(run.id, refs)
          )
            throw new InputPreparationChanged();
          // Native adapters consume the envelope after this handoff notification.
          const currentAttention = this.store.attention.notices(id);
          if (JSON.stringify(currentAttention) !== JSON.stringify(attention)) {
            attention = currentAttention;
            Object.assign(submission, this.formatTurnInput(id, input, preparedImages, attention));
          }
          active.submitStarted = true;
        },
      };
      active.submitStarted = true;
      const response = await client.submit(submission);
      const existing = this.store.runs.findNative(id, run.threadId, response.turnId);
      if (existing && existing.id !== run.id)
        throw new Error('原生提交返回已记录的活动，请核对投递结果');
      this.store.runs.accept(run.id, response.turnId);
      this.store.attention.acknowledge(id, attention);
      active.turnId = response.turnId;
      active.run = this.store.runs.get(run.id);
      delete handle.submitting;
      if (
        !active.finished &&
        handle.session === client &&
        this.store.agents.get(id).control === 'running'
      ) {
        handle.activities.set(this.activities.activityKey(run.threadId, response.turnId), active);
        handle.active = active;
        this.activities.replay(id, handle, pending);
        this.kickSteer(id, handle, active);
      }
      this.log.info({ agentId: id, runId: run.id, turnId: response.turnId }, 'Input accepted');
    } catch (error) {
      delete handle.submitting;
      if (
        error instanceof InputPreparationChanged ||
        (active.submitStarted === false && !this.store.inputs.isRunInputPending(run.id, refs))
      ) {
        this.activities.finishActivity(
          handle,
          active,
          'interrupted',
          new InputPreparationChanged().message,
        );
        return;
      }
      const rejected = error instanceof HarnessSubmissionRejected || active.submitStarted === false;
      this.log.error(
        { err: error, agentId: id, runId: run.id },
        rejected ? 'Input rejected' : 'Input result is uncertain',
      );
      this.activities.finishActivity(
        handle,
        active,
        rejected ? 'failed' : 'unknown',
        this.redactor.text(error),
        error instanceof HarnessImageInputUnsupported ? agent.model : undefined,
      );
      this.activities.replay(id, handle, pending);
      if (this.store.agents.get(id).control === 'running')
        this.store.agents.update(id, {
          health: 'error',
          error: this.redactor.text(error),
        });
    } finally {
      if (handle.submitting === pending) delete handle.submitting;
    }
  }
}
