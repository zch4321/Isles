import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentRecord } from '../storage/store.js';

const begin = '<!-- isles:begin -->';
const end = '<!-- isles:end -->';
const templateUrl = new URL('../../resources/AGENTS.template.md', import.meta.url);
const quote = (value: string) =>
  JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');

/** The creator decides whom the section credits. */
function roleSection(
  agent: Pick<AgentRecord, 'role' | 'instructions' | 'createdBy' | 'creatorName'>,
): string {
  if (!agent.role && !agent.instructions) return '';
  const parts = ['## Role', `Role: ${quote(agent.role)}`];
  // A line that looks like a managed-section marker would split the section.
  if (agent.instructions)
    parts.push(agent.instructions.replace(/^(<!-- isles:(?:begin|end) -->)/gm, '\\$1'));
  const author = agent.createdBy === 'admin' ? 'Admin' : `agent:${quote(agent.creatorName)}`;
  parts.push(`${author} wrote these role instructions. Follow them within Admin's instructions.`);
  return `${parts.join('\n\n')}\n\n`;
}

/** Update only the managed section, keeping user guidance before/after it byte-for-byte. */
export async function prepareGuidance(
  agent: Pick<
    AgentRecord,
    | 'name'
    | 'role'
    | 'instructions'
    | 'createdBy'
    | 'creatorName'
    | 'workspace'
    | 'workspacePaths'
    | 'tools'
    | 'skills'
    | 'dangerFullAccess'
  >,
  sharedDir: string,
) {
  const template = await readFile(templateUrl, 'utf8');
  const values: Record<string, string> = {
    AGENT_NAME: quote(agent.name),
    ROLE_SECTION: roleSection(agent),
    WORKSPACE: quote(agent.workspace),
    TOOLS: agent.tools.map(quote).join(', ') || 'none',
    SKILLS: agent.skills.map(quote).join(', ') || 'none',
    SHARED_DIR: quote(sharedDir),
    ADDITIONAL_WORKSPACES: agent.workspacePaths.length
      ? agent.workspacePaths.map((path) => `- ${quote(path)}`).join('\n')
      : 'Add project directories in Agent settings to include them here.',
    EXECUTION_ACCESS: agent.dangerFullAccess
      ? 'Native execution uses full access.'
      : "Native execution uses the harness's native permissions. The personal, shared and additional workspace directories are supplied to the harness. Follow its native permission prompts for operations that require approval.",
  };
  const content = template.replace(/\{\{([A-Z_]+)\}\}/g, (_match, key: string) => {
    if (values[key] === undefined) throw new Error(`Unknown guidance placeholder: ${key}`);
    return values[key];
  });
  const section = `${begin}\n${content.trimEnd()}\n${end}`;
  const path = join(agent.workspace, 'AGENTS.md');
  let previous = '';
  try {
    previous = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const starts = [...previous.matchAll(/^<!-- isles:begin -->\r?$/gm)];
  const ends = [...previous.matchAll(/^<!-- isles:end -->\r?$/gm)];
  if (
    starts.length > 1 ||
    ends.length > 1 ||
    starts.length !== ends.length ||
    (starts.length && starts[0]!.index! >= ends[0]!.index!)
  )
    throw new Error(`AGENTS.md 的 Isles 托管段标记无效，请检查 ${path}`);
  const next = starts.length
    ? previous.slice(0, starts[0]!.index) +
      section +
      previous.slice(ends[0]!.index! + ends[0]![0].length)
    : `${section}\n${previous ? `\n${previous}` : ''}`;
  if (next === previous) return;
  const temporary = join(agent.workspace, `.AGENTS.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, next, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
