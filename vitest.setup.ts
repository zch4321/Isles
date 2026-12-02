import { vi } from 'vitest';

// Native fixture processes run in parallel; polled conditions get room under load.
const waitFor = vi.waitFor.bind(vi);
vi.waitFor = ((callback, options) =>
  waitFor(
    callback,
    typeof options === 'number' ? options : { timeout: 5_000, ...options },
  )) as typeof vi.waitFor;
