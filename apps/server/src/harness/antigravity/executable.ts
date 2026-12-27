import { join } from 'node:path';
import {
  findCliExecutable,
  type CliCommand,
  type CliDiscoveryOptions,
  type CliExecutable,
} from '../shared/executable.js';

export function findAntigravityExecutable(
  options: CliDiscoveryOptions = {},
  probe?: (command: CliCommand) => Promise<string>,
): Promise<CliExecutable> {
  return findCliExecutable(
    {
      name: 'agy',
      displayName: 'Antigravity CLI',
      // `agy --version` prints the bare release version.
      versionPattern: /^\d+\.\d+\.\d+$/,
      installDirectories: (home, environment) =>
        (options.platform ?? process.platform) === 'win32'
          ? [join(environment.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'agy', 'bin')]
          : [],
    },
    options,
    probe,
  );
}
