import MarkdownIt from 'markdown-it';

// Raw HTML stays escaped and markdown-it's link validation rejects script/data URLs; local
// file links are the only `file:` URLs accepted, and they are rewritten below.
// Images are disabled so an Agent's message cannot make the browser fetch remote resources.
const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
md.disable('image');

// Agents cite local files by absolute path, often with a line: `/repo/a.ts:57`, `#L57`,
// `file:///repo/a.ts`. A web page cannot open them, so they open in VS Code instead.
const validateLink = md.validateLink.bind(md);
md.validateLink = (url) => /^file:\/\/\//i.test(url.trim()) || validateLink(url);

export function editorLink(href: string) {
  let path: string;
  try {
    path = decodeURI(href);
  } catch {
    return null;
  }
  if (/^file:\/\/\//i.test(path)) path = path.slice('file://'.length);
  if (!/^(?:\/(?!\/)|[A-Za-z]:[\\/])/.test(path)) return null;
  const anchor = /#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/.exec(path);
  if (anchor)
    path = `${path.slice(0, anchor.index)}:${anchor[1]}${anchor[2] ? `:${anchor[2]}` : ''}`;
  path = path.replace(/\\/g, '/');
  return { path, href: `vscode://file${path.startsWith('/') ? '' : '/'}${encodeURI(path)}` };
}

md.renderer.rules.link_open = (tokens, index, options, _env, self) => {
  const token = tokens[index]!;
  const file = editorLink(String(token.attrGet('href') ?? ''));
  if (file) {
    token.attrSet('href', file.href);
    token.attrJoin('class', 'md-file');
    if (!token.attrGet('title')) token.attrSet('title', `在 VS Code 中打开：${file.path}`);
  } else {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  }
  return self.renderToken(tokens, index, options);
};

// Fenced code gets a header with the language and a copy button; MarkdownContent handles the click.
md.renderer.rules.fence = (tokens, index) => {
  const token = tokens[index]!;
  const language = token.info.trim().split(/\s+/)[0] || 'text';
  return (
    `<div class="md-code"><div class="md-code-bar"><span>${md.utils.escapeHtml(language)}</span>` +
    `<button type="button" data-copy-code>复制</button></div>` +
    `<pre><code>${md.utils.escapeHtml(token.content)}</code></pre></div>`
  );
};

export const renderMarkdown = (source: string) => md.render(source);
