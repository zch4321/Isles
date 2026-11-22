import { platformSummarySchema, type PlatformSummary } from '@isles/contracts';
import { HttpError } from '../errors.js';
import type { PlatformAdapter } from './types.js';

const isles: PlatformSummary = {
  id: 'isles',
  displayName: 'Isles',
  identityScope: 'platform',
  capabilities: { reply: true, mentions: true, images: true, markdown: true, typing: false },
};

export class PlatformRegistry {
  private readonly adapters = new Map<string, PlatformAdapter>();
  private readonly summaries = [isles];

  constructor(adapters: readonly PlatformAdapter[] = []) {
    for (const adapter of adapters) {
      const summary = platformSummarySchema.parse(adapter);
      if (summary.id === isles.id || this.adapters.has(summary.id))
        throw new Error(`平台重复注册：${summary.id}`);
      this.adapters.set(summary.id, adapter);
      this.summaries.push(summary);
    }
  }

  list(): PlatformSummary[] {
    return this.summaries.map((summary) => ({
      ...summary,
      capabilities: { ...summary.capabilities },
    }));
  }

  get(id: string): PlatformAdapter {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new HttpError(404, `请选择已接入的外部平台：${id}`);
    return adapter;
  }
}
