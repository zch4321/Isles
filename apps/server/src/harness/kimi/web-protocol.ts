import { z } from 'zod';

// Kimi Agent Protocol (KAP) 1.x: REST envelopes and WebSocket frames of `kimi web --json`.

export const KIMI_PROTOCOL_MAJOR = '1';

export const kimiReadySchema = z.object({
  origin: z.string().min(1),
  token: z.string().min(1),
  kimi_agent_protocol_version: z.string().min(1),
});

export const kimiSessionSchema = z
  .object({
    id: z.string().min(1),
    workspace_id: z.string().min(1),
    workspace_root: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    activity: z.enum(['idle', 'turn', 'background']).optional(),
  })
  .passthrough();
export type KimiSession = z.infer<typeof kimiSessionSchema>;

export const kimiWorkspaceSchema = z
  .object({ id: z.string().min(1), root: z.string().min(1) })
  .passthrough();

export const kimiPromptSchema = z
  .object({
    prompt_id: z.string().min(1),
    status: z.string(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
export type KimiPrompt = z.infer<typeof kimiPromptSchema>;
export const kimiPromptsSchema = z.object({
  active: kimiPromptSchema.nullable(),
  queued: z.array(kimiPromptSchema),
});

export const kimiModelsSchema = z.object({
  items: z.array(
    z
      .object({
        model: z.string(),
        max_context_size: z.number().int().nonnegative().optional(),
        capabilities: z.array(z.string()).optional(),
      })
      .passthrough(),
  ),
});

/** Every session-scoped frame names its session and agent. */
export const kimiFrameSchema = z
  .object({
    type: z.string().min(1),
    session_id: z.string().min(1),
    agent_id: z.string().min(1),
  })
  .passthrough();
export type KimiFrame = z.infer<typeof kimiFrameSchema>;

export const kimiTurnSchema = z
  .object({
    turn_id: z.string().min(1),
    status: z.enum(['running', 'ended']),
    outcome: z.enum(['completed', 'interrupted', 'failed']).optional(),
    end_reason: z.string().optional(),
    continuation: z.enum(['turn', 'background', 'none']).optional(),
    error: z.object({ code: z.string().optional(), message: z.string() }).passthrough().optional(),
    started_at: z.string().optional(),
    items: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .passthrough();
export type KimiTurn = z.infer<typeof kimiTurnSchema>;

export const kimiItemSchema = z
  .object({
    type: z.string().min(1),
    item_id: z.string().min(1),
    status: z.string().optional(),
  })
  .passthrough();
export type KimiItem = z.infer<typeof kimiItemSchema>;

export const kimiAgentRefSchema = z
  .object({ agent_id: z.string().min(1), role: z.string().optional() })
  .passthrough();

const questionRequestSchema = z.object({
  questions: z
    .array(
      z
        .object({
          id: z.string().min(1),
          question: z.string(),
          header: z.string().optional(),
          body: z.string().optional(),
          multi_select: z.boolean().optional(),
          allow_other: z.boolean().optional(),
          options: z.array(
            z.object({
              id: z.string().min(1),
              label: z.string(),
              description: z.string().optional(),
            }),
          ),
        })
        .passthrough(),
    )
    .min(1),
});
const approvalRequestSchema = z
  .object({
    tool_name: z.string(),
    action: z.string(),
    tool_input_display: z.unknown().optional(),
  })
  .passthrough();
const interactionBase = {
  interaction_id: z.string().min(1),
  status: z.enum(['pending', 'ended']),
  tool_call_id: z.string().min(1).optional(),
};
export const kimiInteractionSchema = z.discriminatedUnion('kind', [
  z.object({ ...interactionBase, kind: z.literal('question'), request: questionRequestSchema }),
  z.object({ ...interactionBase, kind: z.literal('approval'), request: approvalRequestSchema }),
]);
export type KimiInteraction = z.infer<typeof kimiInteractionSchema>;
export type KimiQuestionInteraction = Extract<KimiInteraction, { kind: 'question' }>;

export const kimiPlanReviewSchema = z.object({
  kind: z.literal('plan_review'),
  plan: z.string(),
  options: z.array(z.object({ label: z.string() }).passthrough()).optional(),
});

export function kimiText(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value);
}
