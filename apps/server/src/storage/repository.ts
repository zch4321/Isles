import type { Store } from './store.js';

/** A domain repository; it reaches sibling repositories through the unit of work. */
export const now = () => new Date().toISOString();

export abstract class Repository {
  constructor(protected readonly store: Store) {}

  protected get db() {
    return this.store.db;
  }
}
