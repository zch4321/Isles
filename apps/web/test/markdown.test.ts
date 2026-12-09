import { describe, expect, it } from 'vitest';
import { editorLink, renderMarkdown } from '../src/lib/markdown.js';

const anchor = (source: string) => /<a [^>]*>/.exec(renderMarkdown(source))?.[0] ?? '';

describe('Agent message links', () => {
  it('opens local file citations in VS Code with their line', () => {
    expect(anchor('[派工语义](/Users/me/Isles/docs/orchestration-design.md:57)')).toBe(
      '<a href="vscode://file/Users/me/Isles/docs/orchestration-design.md:57" class="md-file" title="在 VS Code 中打开：/Users/me/Isles/docs/orchestration-design.md:57">',
    );
    expect(editorLink('/repo/src/app.ts#L12C3-L20')?.href).toBe(
      'vscode://file/repo/src/app.ts:12:3',
    );
    expect(editorLink('/repo/src/app.ts#L12')?.href).toBe('vscode://file/repo/src/app.ts:12');
    expect(editorLink('C:\\repo\\a.ts:4')?.href).toBe('vscode://file/C:/repo/a.ts:4');
  });

  it('accepts file URLs and paths with spaces or non-ASCII names', () => {
    expect(anchor('[a](file:///Users/me/a.ts)')).toContain('href="vscode://file/Users/me/a.ts"');
    expect(anchor('[说明](</Users/me/My Docs/说明.md:3>)')).toContain(
      'href="vscode://file/Users/me/My%20Docs/%E8%AF%B4%E6%98%8E.md:3"',
    );
  });

  it('keeps web links in a new tab and leaves other links unchanged', () => {
    expect(anchor('[t3](https://github.com/pingdotgg/t3code)')).toBe(
      '<a href="https://github.com/pingdotgg/t3code" target="_blank" rel="noopener noreferrer">',
    );
    expect(anchor('[x](//example.com/a)')).toContain('target="_blank"');
    expect(anchor('[x](docs/a.md)')).toContain('href="docs/a.md" target="_blank"');
    expect(renderMarkdown('[x](javascript:alert(1))')).not.toContain('<a ');
    expect(renderMarkdown('[x](file://host/share/a.ts)')).not.toContain('<a ');
  });
});
