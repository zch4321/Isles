import type { UserQuestion } from '@isles/contracts';
import { reactive } from 'vue';

export const OTHER = Symbol('other');
function newDraft(question: UserQuestion) {
  return {
    choices: reactive<Record<string, string | typeof OTHER>>({}),
    selections: reactive<Record<string, string[]>>(
      Object.fromEntries(question.questions.map((q) => [q.id, []])),
    ),
    otherSelections: reactive<Record<string, boolean>>({}),
    typed: reactive<Record<string, string>>({}),
  };
}
// A pending question may open in the inbox, its direct chat or a related group.
const drafts = new Map<string, ReturnType<typeof newDraft>>();
export function useQuestionDraft(question: UserQuestion) {
  if (question.questions.some((q) => q.isSecret)) return newDraft(question);
  const saved = drafts.get(question.id) ?? newDraft(question);
  drafts.set(question.id, saved);
  return saved;
}
export function keepPendingDrafts(questions: UserQuestion[]) {
  const pending = new Set(questions.map((q) => q.id));
  for (const id of drafts.keys()) if (!pending.has(id)) drafts.delete(id);
}
