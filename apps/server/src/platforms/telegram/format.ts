import MarkdownIt, { type Token } from 'markdown-it';
import type { OutboundJob } from '../types.js';

interface Style {
  open: string;
  close: string;
  userId?: string;
}
interface Span {
  text: string;
  styles: readonly Style[];
}
export interface TelegramText {
  plain: string;
  html?: string;
}

const markdown = new MarkdownIt({ html: false }).disable('table');
const { escapeHtml, escapeRE } = markdown.utils;
const tag = (name: string): Style => ({ open: `<${name}>`, close: `</${name}>` });
const bold = tag('b');
const italic = tag('i');
const strike = tag('s');
const quote = tag('blockquote');
const code = tag('code');
const pre = tag('pre');
const telegramUserLink = /^tg:\/\/user\?id=([1-9]\d*)$/i;

function link(href: string): Style | undefined {
  const userId = telegramUserLink.exec(href)?.[1];
  const url = URL.parse(href);
  if (!userId && !['http:', 'https:', 'mailto:'].includes(url?.protocol ?? '')) return;
  return { open: `<a href="${escapeHtml(href)}">`, close: '</a>', ...(userId && { userId }) };
}

function inlineStyle(token: Token) {
  switch (token.type) {
    case 'strong_open':
      return bold;
    case 'em_open':
      return italic;
    case 's_open':
      return strike;
    case 'link_open':
      return link(String(token.attrGet('href') ?? ''));
  }
}

function markdownSpans(source: string): Span[] {
  const spans: Span[] = [];
  const lists: (number | null)[] = [];
  let quoteDepth = 0;
  let heading = false;
  let newlineCount = 0;
  const breakAfter = (count: number) => {
    newlineCount = Math.max(count, newlineCount);
  };
  const append = (text: string, styles: readonly Style[] = []) => {
    if (!text) return;
    if (newlineCount && spans.length) spans.push({ text: '\n'.repeat(newlineCount), styles: [] });
    newlineCount = 0;
    spans.push({ text, styles });
  };

  for (const token of markdown.parse(source, {})) {
    if (token.type === 'inline') {
      const block = [...(quoteDepth ? [quote] : []), ...(heading ? [bold] : [])];
      const styles: (Style | undefined)[] = [];
      for (const child of token.children ?? []) {
        if (child.nesting === 1) styles.push(inlineStyle(child));
        else if (child.nesting === -1) styles.pop();
        else if (child.type === 'code_inline') append(child.content, [code]);
        else {
          const visible =
            child.type === 'softbreak' || child.type === 'hardbreak' ? '\n' : child.content;
          append(visible, [
            ...new Set([...block, ...styles.filter((style) => style !== undefined)]),
          ]);
        }
      }
    } else if (token.type === 'fence' || token.type === 'code_block') {
      append(token.content.replace(/\n$/, ''), [pre, code]);
      breakAfter(2);
    } else if (token.type === 'paragraph_close') breakAfter(token.hidden ? 1 : 2);
    else if (token.type === 'heading_open') heading = true;
    else if (token.type === 'heading_close') {
      heading = false;
      breakAfter(2);
    } else if (token.type === 'blockquote_open') quoteDepth++;
    else if (token.type === 'blockquote_close') quoteDepth--;
    else if (token.type === 'bullet_list_open') lists.push(null);
    else if (token.type === 'ordered_list_open') lists.push(Number(token.attrGet('start') ?? 1));
    else if (token.type === 'list_item_open') {
      const number = lists.at(-1);
      append(
        `${'  '.repeat(lists.length - 1)}${number == null ? '•' : `${number}.`} `,
        quoteDepth ? [quote] : [],
      );
      if (number != null) lists[lists.length - 1] = number + 1;
    } else if (token.type === 'bullet_list_close' || token.type === 'ordered_list_close') {
      lists.pop();
      breakAfter(lists.length ? 1 : 2);
    } else if (token.type === 'hr') {
      append('───', quoteDepth ? [quote] : []);
      breakAfter(2);
    }
  }
  return spans;
}

function addMentions(spans: Span[], mentions: OutboundJob['mentions']) {
  const plain = spans.map(({ text }) => text).join('');
  const userLinks = new Set(spans.flatMap(({ styles }) => styles.map((style) => style.userId)));
  const names = new Set<string>();
  for (const mention of mentions) {
    const username = mention.username?.replace(/^@/, '');
    const userId =
      mention.externalId && /^[1-9]\d*$/.test(mention.externalId) ? mention.externalId : undefined;
    const hasUsername = username !== undefined && /^[a-z\d_]+$/i.test(username);
    const display = mention.displayName.replace(/\s+/g, ' ').trim().replace(/^@+/, '');
    const name = `@${hasUsername ? username : display || userId || ''}`;
    if (name === '@' || (userId && userLinks.has(userId)) || names.has(name.toLowerCase()))
      continue;
    if (new RegExp(`(?<![\\w@])${escapeRE(name)}(?![\\w])`, 'iu').test(plain)) continue;
    const style = userId && !hasUsername ? link(`tg://user?id=${userId}`) : undefined;
    if (spans.length) spans.push({ text: names.size ? ' ' : '\n\n', styles: [] });
    spans.push({ text: name, styles: style ? [style] : [] });
    names.add(name.toLowerCase());
    if (userId) userLinks.add(userId);
  }
}

function chunkEnd(text: string, start: number, limit: number): number {
  const end = start + limit;
  if (end >= text.length) return text.length;
  const windowStart = start + Math.floor(limit / 2);
  const window = text.slice(windowStart, end);
  const paragraph = window.lastIndexOf('\n\n');
  if (paragraph !== -1) return windowStart + paragraph + 2;
  const line = window.lastIndexOf('\n');
  if (line !== -1) return windowStart + line + 1;
  const whitespace = /\s\S*$/.exec(window)?.index;
  if (whitespace !== undefined) return windowStart + whitespace + 1;
  const codePoint = text.codePointAt(end - 1)!;
  return codePoint > 0xffff ? end - 1 : end;
}

function renderHtml(spans: Span[], start: number, end: number): string {
  let html = '';
  let offset = 0;
  let open: readonly Style[] = [];
  const transition = (next: readonly Style[]) => {
    let common = 0;
    while (common < open.length && open[common] === next[common]) common++;
    for (const style of open.slice(common).reverse()) html += style.close;
    for (const style of next.slice(common)) html += style.open;
    open = next;
  };
  for (const span of spans) {
    const from = Math.max(0, start - offset);
    const to = Math.min(span.text.length, end - offset);
    if (to > from) {
      transition(span.styles);
      html += escapeHtml(span.text.slice(from, to));
    }
    offset += span.text.length;
    if (offset >= end) break;
  }
  transition([]);
  return html;
}

export function formatTelegramText(job: OutboundJob) {
  const spans =
    job.format === 'markdown' ? markdownSpans(job.body) : [{ text: job.body, styles: [] }];
  if (!spans.length && job.body.trim()) spans.push({ text: job.body, styles: [] });
  if (job.mentions.length) addMentions(spans, job.mentions);
  const text = spans.map(({ text }) => text).join('');
  const useHtml = job.format === 'markdown' || spans.some(({ styles }) => styles.length);
  return {
    length: text.length,
    chunks(limit: number): TelegramText[] {
      const result: TelegramText[] = [];
      for (let start = 0; start < text.length;) {
        const end = chunkEnd(text, start, limit);
        const plain = text.slice(start, end);
        if (plain.trim())
          result.push({ plain, ...(useHtml && { html: renderHtml(spans, start, end) }) });
        start = end;
      }
      return result;
    },
  };
}
