import type { Model } from '@isles/contracts';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { CachedCatalog, type CatalogSnapshot } from '../shared/catalog-cache.js';
import { OpenCodeClient, type OpenCodeClientFactory, type OpenCodeConnection } from './client.js';
import type { OpenCodeEnvironment } from './environment.js';
import { defaultModelResponseSchema, modelKey, modelsResponseSchema } from './protocol.js';

const providerLabels: Record<string, string> = {
  'opencode-go': 'Go（订阅）',
  opencode: 'Zen（按量）',
};

export class OpenCodeCatalog extends CachedCatalog {
  constructor(
    private environment: OpenCodeEnvironment,
    private factory: OpenCodeClientFactory = (...args) => new OpenCodeClient(...args),
  ) {
    super();
  }
  protected async fetch(): Promise<CatalogSnapshot> {
    let version: string | null = null;
    let client: OpenCodeConnection | undefined;
    try {
      const command = await this.environment.executable(true);
      version = command.version;
      const cwd = join(this.environment.workspace.dataDir, 'opencode-catalog');
      await this.environment.learnSecrets(cwd);
      await mkdir(cwd, { recursive: true });
      client = this.factory(
        command,
        cwd,
        this.environment.env,
        { exit: () => {} },
        this.environment.redactor,
        this.environment.log.child({ scope: 'catalog' }),
      );
      await client.start();
      await this.environment.learnCredentials(client);
      const query = `?location%5Bdirectory%5D=${encodeURIComponent(cwd)}`;
      await client.request('GET', `/api/integration${query}`);
      const catalog = await readEnabledModels(client, query);
      const selected = defaultModelResponseSchema.parse(
        await client.request('GET', `/api/model/default${query}`),
      ).data;
      const models: Model[] = catalog.map((model) => ({
        id: modelKey(model),
        model: modelKey(model),
        displayName: `${providerLabels[model.providerID] ?? model.providerID} · ${model.name}`,
        description: modelKey(model),
        supportedReasoningEfforts: ['default', ...model.variants.map((variant) => variant.id)],
        defaultReasoningEffort: 'default',
        isDefault: selected != null && modelKey(model) === modelKey(selected),
      }));
      const authenticated = models.length > 0;
      return {
        status: {
          available: true,
          authenticated,
          version,
          binaryPath: this.environment.binaryPath,
          error: authenticated
            ? null
            : 'OpenCode 暂无可用模型，请在原生 CLI 配置提供商或完成登录。',
        },
        models,
      };
    } catch (error) {
      this.environment.log.warn(
        { err: this.environment.redactor.text(error) },
        'OpenCode status check failed',
      );
      return {
        status: {
          available: false,
          authenticated: false,
          version,
          binaryPath: this.environment.binaryPath,
          error: this.environment.redactor.text(error),
        },
        models: [],
      };
    } finally {
      await client?.close();
    }
  }
}

// OpenCode can publish its built-in models before the configured providers. Wait for
// two matching nonempty snapshots before caching the list and reading the default.
async function readEnabledModels(client: OpenCodeConnection, query: string) {
  const read = async () =>
    modelsResponseSchema
      .parse(await client.request('GET', `/api/model${query}`))
      .data.filter((model) => model.enabled);
  let models = await read();
  for (const delay of [50, 100, 200, 400, 800, 1000]) {
    const previous = new Set(models.map(modelKey));
    await wait(previous.size ? 200 : delay);
    models = await read();
    if (
      previous.size > 0 &&
      previous.size === models.length &&
      models.every((model) => previous.has(modelKey(model)))
    )
      break;
  }
  return models;
}
