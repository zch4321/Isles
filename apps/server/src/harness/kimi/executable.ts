import { join } from 'node:path';
import {
  findCliExecutable,
  type CliCommand,
  type CliDiscoveryOptions,
  type CliExecutable,
} from '../shared/executable.js';

export function findKimiExecutable(
  options: CliDiscoveryOptions = {},
  probe?: (command: CliCommand) => Promise<string>,
): Promise<CliExecutable> {
  return findCliExecutable(
    {
      name: 'kimi',
      displayName: 'Kimi Code',
      npmEntry: '@moonshot-ai/kimi-code/dist/main.mjs',
      installDirectories: (home) => [join(home, '.kimi-code', 'bin')],
      // `kimi --version` prints the bare package version.
      versionPattern: /^\d+\.\d+\.\d+$/,
    },
    options,
    probe,
  );
}
