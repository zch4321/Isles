import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserContext, Page } from 'playwright';
import { HttpError } from '../errors.js';

export const browserActions = [
  'click',
  'fill',
  'press',
  'select',
  'hover',
  'check',
  'uncheck',
  'scroll',
  'back',
  'forward',
  'reload',
] as const;

interface BrowserAction {
  tabId: string;
  action: (typeof browserActions)[number];
  ref?: string | undefined;
  value?: string | undefined;
  deltaY?: number | undefined;
}

/** A dedicated temporary Chromium profile. Pages and references never cross member boundaries. */
export class AgentBrowser {
  private context?: Promise<BrowserContext>;
  private readonly tabs = new Map<string, Page>();
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  constructor(
    private readonly workspace: string,
    private readonly serverPort: string,
  ) {}

  async run<T>(
    check: () => unknown,
    signal: AbortSignal,
    action: (browser: AgentBrowser) => Promise<T>,
  ) {
    const request = this.queue.then(async () => {
      check();
      signal.throwIfAborted();
      if (this.closed) throw new HttpError(409, '浏览器已关闭，请重新打开页面');
      try {
        const value = await action(this);
        check();
        return value;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (error instanceof Error && error.name === 'TimeoutError')
          throw new HttpError(504, '浏览器操作超时，请查看当前页面后重试');
        throw new HttpError(502, '浏览器操作失败，请检查网址、标签页或重新读取页面元素');
      }
    });
    this.queue = request.then(
      () => {},
      () => {},
    );
    return request;
  }

  private async launch() {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true, timeout: 15_000 }).catch(() => {
      throw new HttpError(
        503,
        'Chromium 启动失败。请在 Isles 目录运行 pnpm exec playwright install chromium 并检查运行环境。',
      );
    });
    try {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        acceptDownloads: false,
        serviceWorkers: 'block',
      });
      context.setDefaultTimeout(6_000);
      context.setDefaultNavigationTimeout(18_000);
      await context.route('**/*', (route) => {
        const url = new URL(route.request().url());
        if (!this.allowed(url)) return route.abort('blockedbyclient');
        return route.continue();
      });
      context.on('page', (page) => {
        const id = randomUUID();
        this.tabs.set(id, page);
        page.once('close', () => this.tabs.delete(id));
      });
      browser.once('disconnected', () => {
        delete this.context;
        this.tabs.clear();
      });
      return context;
    } catch (error) {
      await browser.close();
      throw error;
    }
  }
  private allowed(url: URL) {
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !(
        url.port === this.serverPort &&
        ['127.0.0.1', 'localhost', '[::1]', '0.0.0.0'].includes(url.hostname)
      )
    );
  }

  private page(tabId: string) {
    const page = this.tabs.get(tabId);
    if (!page || page.isClosed()) throw new HttpError(404, '请用 browser_tabs 查看本成员的标签页');
    return page;
  }
  async list() {
    return Promise.all(
      [...this.tabs].map(async ([tabId, page]) => ({
        tabId,
        url: page.url(),
        title: await page.title().catch(() => ''),
      })),
    );
  }
  async open(url: string, tabId?: string) {
    if (!this.allowed(new URL(url)))
      throw new HttpError(400, '请选择 HTTP 或 HTTPS 网页，Isles 管理接口由用户操作');
    let page: Page;
    if (tabId) page = this.page(tabId);
    else {
      this.context ??= this.launch().catch((error) => {
        delete this.context;
        throw error;
      });
      const context = await this.context;
      if (this.closed) throw new HttpError(409, '浏览器已关闭，请重新打开页面');
      page = await context.newPage();
    }
    try {
      const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
      const id = [...this.tabs].find(([, tab]) => tab === page)?.[0];
      if (!id) throw new HttpError(409, '标签页已关闭，请重新打开页面');
      return {
        tabId: id,
        url: page.url(),
        title: await page.title(),
        status: response?.status() ?? null,
      };
    } catch (error) {
      if (!tabId) await page.close().catch(() => {});
      throw error;
    }
  }
  async snapshot(tabId: string, offset: number) {
    const page = this.page(tabId);
    const tree = await page.ariaSnapshot({ mode: 'ai', timeout: 6_000 });
    const end = offset + 24_000;
    return {
      tabId,
      url: page.url(),
      title: await page.title(),
      snapshot: tree.slice(offset, end),
      nextOffset: tree.length > end ? end : null,
    };
  }

  async act({ tabId, action, ref, value, deltaY }: BrowserAction) {
    const page = this.page(tabId);
    const element = () => {
      if (!ref) throw new HttpError(400, '请从 browser_snapshot 中选择元素 ref');
      return page.locator('aria-ref=' + ref);
    };
    const input = () => {
      if (value === undefined) throw new HttpError(400, '请提供 value');
      return value;
    };
    switch (action) {
      case 'click':
        await element().click();
        break;
      case 'fill':
        await element().fill(input());
        break;
      case 'press':
        await (ref ? element() : page.keyboard).press(input());
        break;
      case 'hover':
        await element().hover();
        break;
      case 'check':
        await element().check();
        break;
      case 'uncheck':
        await element().uncheck();
        break;
      case 'select':
        await element().selectOption(input());
        break;
      case 'scroll':
        await page.mouse.wheel(0, deltaY ?? 650);
        break;
      case 'back':
        await page.goBack({ waitUntil: 'domcontentloaded' });
        break;
      case 'forward':
        await page.goForward({ waitUntil: 'domcontentloaded' });
        break;
      case 'reload':
        await page.reload({ waitUntil: 'domcontentloaded' });
        break;
    }
    return { tabId, url: page.url(), closed: page.isClosed() };
  }
  async screenshot(tabId: string, save: boolean) {
    const page = this.page(tabId);
    const bytes = await page.screenshot({ type: 'png', timeout: 8_000 });
    const path = save ? join(this.workspace, 'browser-' + randomUUID() + '.png') : undefined;
    if (path) await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    return { data: bytes.toString('base64'), path };
  }
  async closeTab(tabId?: string) {
    if (tabId) await this.page(tabId).close();
    if (!tabId || !this.tabs.size) {
      const context = await this.context;
      await context?.browser()?.close();
      this.tabs.clear();
      delete this.context;
    }
    return { tabId, closed: true };
  }
  async close() {
    this.closed = true;
    const context = await this.context?.catch(() => undefined);
    await context
      ?.browser()
      ?.close()
      .catch(() => {});
    this.tabs.clear();
  }
}
