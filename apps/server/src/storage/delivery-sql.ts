import type { MessageRef } from '@isles/contracts';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { deliveries, messages, outboundMessages } from './schema.js';

export const PROBLEM_DELIVERY_STATUSES = ['rejected', 'unknown'] as const;
export const PROBLEM_OUTBOUND_STATUSES = ['failed', 'unknown'] as const;
export const QUERY_CHUNK_SIZE = 500;
export const deliveryReasons = {
  dropped: '本轮执行结束，待投递消息已取消。',
  rejected: '原生接口拒绝了输入。',
  unknown: '请核对原生会话中的接收结果。',
};

export const deliveryMessageJoin = and(
  eq(deliveries.channelId, messages.channelId),
  eq(deliveries.seq, messages.seq),
);

export const deliveryAddress = {
  agentId: deliveries.agentId,
  channelId: deliveries.channelId,
  seq: deliveries.seq,
};

export function messageReferences(
  refs: MessageRef[],
  fields: typeof deliveries | typeof outboundMessages = deliveries,
) {
  const channels = new Map<string, number[]>();
  for (const ref of refs) {
    const seqs = channels.get(ref.channelId);
    if (seqs) seqs.push(ref.seq);
    else channels.set(ref.channelId, [ref.seq]);
  }
  return or(
    ...[...channels].map(([channelId, seqs]) =>
      and(eq(fields.channelId, channelId), inArray(fields.seq, seqs)),
    ),
  );
}

/** Deliveries admitted with the run's first input, not by a later steer. */
export function initialRunDeliveries(runId: string) {
  return and(eq(deliveries.runId, runId), isNull(deliveries.steerId));
}
