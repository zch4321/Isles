import { z } from 'zod';
import {
  timerNameSchema,
  timerBodySchema,
  participantIdSchema,
  eventSourceNameSchema,
} from '@isles/contracts';
import { formatInZone } from '../../core/timer-rules.js';
import { messageLabelsFor } from '../../runtime/envelope.js';
import { type ToolContext, messageChannel, result } from '../context.js';

export function registerSources({
  server,
  runtime,
  store,
  agent,
  id,
  resolveChannel,
}: ToolContext) {
  const channelLabel = () => {
    const labels = messageLabelsFor(store, id);
    return (channelId: string) => {
      try {
        return labels.channel(channelId);
      } catch {
        return store.channels.get(channelId).name;
      }
    };
  };
  server.registerTool(
    'create_timer',
    {
      description:
        'Schedule a message that Isles writes into a channel you belong to. channelId defaults to self, your personal channel, which always wakes you; use private, agent:<agentId>, a group ID or self. Choose exactly one of at (ISO 8601 time with offset), after (ISO 8601 duration such as PT30M), every (repeating duration, at least PT1M) or cron (5 fields: minute hour day month weekday). timezone (IANA, default the server zone) applies to cron. until ends a repeating timer. The message body is what you will read when it fires. Returns { timerId, nextFireAt, now }.',
      inputSchema: {
        name: timerNameSchema.describe('Shown as the sender of the message.'),
        channelId: messageChannel.default('self'),
        body: timerBodySchema,
        mentions: z
          .array(participantIdSchema)
          .max(50)
          .optional()
          .describe('Participant IDs of channel members to mention.'),
        at: z.string().max(64).optional().describe('Example: 2026-12-02T18:00:00+08:00'),
        after: z.string().max(64).optional().describe('Example: PT30M, P1D, P1DT2H30M, P1W'),
        every: z.string().max(64).optional().describe('Example: PT1H'),
        cron: z.string().max(200).optional().describe('Example: 0 18 * * 1-5'),
        timezone: z.string().max(64).optional().describe('Example: Asia/Shanghai'),
        until: z.string().max(64).optional().describe('ISO 8601 time with offset.'),
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    ({ channelId, ...input }) => {
      const { timer, now } = runtime.createTimer(id, {
        ...input,
        channelId: resolveChannel(channelId),
      });
      return result({
        timerId: timer.id,
        nextFireAt: formatInZone(timer.nextFireAt!, timer.timezone),
        now: formatInZone(now, timer.timezone),
      });
    },
  );
  server.registerTool(
    'list_timers',
    {
      description:
        'List the timers you created and the timers that write into channels you belong to, with channel labels, rules, next and last trigger times, status and mine. Times carry the timer zone offset.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => {
      const label = channelLabel();
      const local = (value: string | null, timezone: string) =>
        value === null ? null : formatInZone(value, timezone);
      return result({
        timers: store.timers.listFor(id).map((timer) => ({
          id: timer.id,
          name: timer.name,
          createdBy: timer.createdBy,
          createdByName: store.timers.public(timer).createdByName,
          channelId: timer.channelId,
          channel: label(timer.channelId),
          body: timer.body,
          rule: {
            kind: timer.scheduleKind,
            value: timer.schedule,
            timezone: timer.timezone,
            until: local(timer.until, timer.timezone),
          },
          nextFireAt: local(timer.nextFireAt, timer.timezone),
          lastFiredAt: local(timer.lastFiredAt, timer.timezone),
          status: timer.status,
          ...(timer.completedReason !== null && { completedReason: timer.completedReason }),
          mine: timer.createdBy === id,
        })),
      });
    },
  );
  server.registerTool(
    'delete_timer',
    {
      description: 'Delete a timer you created.',
      inputSchema: { timerId: z.uuid() },
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    ({ timerId }) => {
      runtime.deleteTimer(id, timerId);
      return result({ timerId, deleted: true });
    },
  );
  if (agent.permissions.createEventSources) {
    server.registerTool(
      'create_event_source',
      {
        description:
          'Create an address that receives HTTP webhooks (POST with application/json or text/plain) and writes each request as a message into a channel you belong to. channelId defaults to self, your personal channel, which always wakes you; use private, agent:<agentId>, a group ID or self. The URL contains a secret: set it only in the external system (for example a GitHub webhook with JSON content) and never post it in chat or write it to files. It is returned once, here. Returns { sourceId, url }.',
        inputSchema: {
          name: eventSourceNameSchema.describe('Shown as the sender of the messages.'),
          channelId: messageChannel.default('self'),
        },
        annotations: { destructiveHint: false, openWorldHint: false },
      },
      ({ name, channelId }) => {
        const { source, url } = runtime.createEventSource(id, {
          name,
          channelId: resolveChannel(channelId),
        });
        return result({ sourceId: source.id, url });
      },
    );
    server.registerTool(
      'list_event_sources',
      {
        description:
          'List the event sources you created, with channel labels, status and last receive time. Addresses are not shown.',
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      () => {
        const label = channelLabel();
        return result({
          sources: store.eventSources.forCreator(id).map((source) => ({
            id: source.id,
            name: source.name,
            channelId: source.channelId,
            channel: label(source.channelId),
            status: source.status,
            ...(source.disabledReason !== null && { disabledReason: source.disabledReason }),
            lastReceivedAt: source.lastReceivedAt,
          })),
        });
      },
    );
    server.registerTool(
      'delete_event_source',
      {
        description: 'Delete an event source you created. Its address stops working at once.',
        inputSchema: { sourceId: z.uuid() },
        annotations: { destructiveHint: true, openWorldHint: false },
      },
      ({ sourceId }) => {
        runtime.deleteEventSource(id, sourceId);
        return result({ sourceId, deleted: true });
      },
    );
  }
}
