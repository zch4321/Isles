import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigManager, ConfigurationError } from '../src/index.js';

const directories: string[] = [];

function fixture(contents?: string) {
  const homeDir = mkdtempSync(join(tmpdir(), 'isles-config-'));
  directories.push(homeDir);
  const configFilePath = join(homeDir, '.Isles', 'config.toml');
  if (contents !== undefined) {
    mkdirSync(dirname(configFilePath), { recursive: true });
    writeFileSync(configFilePath, contents, 'utf8');
  }
  return {
    homeDir,
    configFilePath,
    create: (environment: NodeJS.ProcessEnv = {}) => new ConfigManager({ homeDir, environment }),
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('ConfigManager startup configuration', () => {
  it('creates the home-level default TOML and resolves default directories beside it', () => {
    const { create, homeDir, configFilePath } = fixture();
    const manager = create();
    expect(manager.current).toEqual({
      configFilePath,
      mcpServers: {},
      skills: {},
      host: '127.0.0.1',
      port: 4310,
      webPort: 5173,
      dataDir: join(homeDir, '.Isles', 'data'),
      workspaceDir: join(homeDir, '.Isles', 'workspace'),
      sharedDir: join(homeDir, '.Isles', 'workspace', 'shared'),
      sharedWorkspacePaths: [],
      logDir: join(homeDir, '.Isles', 'logs'),
      logLevel: 'info',
      platforms: { telegram: { apiBaseUrl: 'https://api.telegram.org' } },
      events: null,
      cli: {
        codex: { home: join(homeDir, '.codex'), binaryPath: null },
        claude: { home: join(homeDir, '.claude'), binaryPath: null },
        kimi: { home: join(homeDir, '.kimi-code'), binaryPath: null },
        opencode: {
          home: join(homeDir, '.config', 'opencode'),
          databasePath: join(homeDir, '.local', 'share', 'opencode', 'opencode.db'),
          binaryPath: null,
        },
        dsh: { home: join(homeDir, '.dsh'), binaryPath: null },
        antigravity: { home: join(homeDir, '.gemini'), binaryPath: null },
      },
    });
    const contents = readFileSync(configFilePath, 'utf8');
    expect(parse(contents)).toEqual({
      server: { port: 4310 },
      paths: { data_dir: 'data', workspace_dir: 'workspace', log_dir: 'logs' },
      log: { level: 'info' },
      codex: {},
      claude: {},
      kimi: {},
      opencode: {},
      dsh: {},
      antigravity: {},
      platforms: { telegram: {} },
      dev: { port: 5173 },
    });
    expect(contents).toContain('# api_base_url = "https://api.telegram.org"');
    expect(contents).toContain('# proxy = "http://127.0.0.1:7890"');
    create();
    expect(readFileSync(configFilePath, 'utf8')).toBe(contents);
    expect(Object.isFrozen(manager.current)).toBe(true);
  });

  it('preserves an existing TOML and uses its values before defaults', () => {
    const contents = `# keep this comment
[server]
port = 4400
[paths]
data_dir = "db"
workspace_dir = "work"
[codex]
binary_path = "codex-custom"
home = "codex-profile"
[dev]
port = 5500
`;
    const { create, homeDir, configFilePath } = fixture(contents);
    const manager = create({ CODEX_HOME: 'fallback-ignored' });
    expect(manager.current).toMatchObject({
      port: 4400,
      webPort: 5500,
      dataDir: join(homeDir, '.Isles', 'db'),
      workspaceDir: join(homeDir, '.Isles', 'work'),
      sharedDir: join(homeDir, '.Isles', 'work', 'shared'),
      cli: {
        codex: { home: join(homeDir, '.Isles', 'codex-profile'), binaryPath: 'codex-custom' },
      },
    });
    expect(readFileSync(configFilePath, 'utf8')).toBe(contents);
  });

  it('gives environment overrides priority over TOML values', () => {
    const { create, homeDir } = fixture(`
[server]
port = 4400
[paths]
data_dir = "file-db"
[codex]
binary_path = "file-codex"
home = "file-home"
[dev]
port = 5500
`);
    const manager = create({
      ISLES_SERVER_PORT: '4500',
      ISLES_WEB_PORT: '5600',
      ISLES_DATA_DIR: 'env-db',
      ISLES_CODEX_BIN: './env-codex',
      ISLES_CODEX_HOME: 'env-home',
      CODEX_HOME: 'fallback-home',
    });
    expect(manager.current).toMatchObject({
      port: 4500,
      webPort: 5600,
      dataDir: join(homeDir, '.Isles', 'env-db'),
      cli: {
        codex: {
          home: join(homeDir, '.Isles', 'env-home'),
          binaryPath: join(homeDir, '.Isles', 'env-codex'),
        },
      },
    });
    expect(manager.cliConfiguration('codex')).toMatchObject({
      binaryPath: 'file-codex',
      environmentBinaryPath: join(homeDir, '.Isles', 'env-codex'),
    });
  });

  it('expands tilde paths in the file and environment and resolves relative paths beside the file', () => {
    const { create, homeDir } = fixture(`
[paths]
data_dir = "~/database"
workspace_dir = "../work"
[codex]
binary_path = "~/bin/codex"
home = "~/profiles/codex"
`);
    expect(create().current).toMatchObject({
      dataDir: join(homeDir, 'database'),
      workspaceDir: join(homeDir, 'work'),
      cli: {
        codex: {
          binaryPath: join(homeDir, 'bin', 'codex'),
          home: join(homeDir, 'profiles', 'codex'),
        },
      },
    });
    expect(create({ ISLES_DATA_DIR: '~\\env-data', ISLES_CODEX_HOME: '~' }).current).toMatchObject({
      dataDir: join(homeDir, 'env-data'),
      cli: { codex: { home: homeDir } },
    });
    expect(create({ ISLES_CODEX_BIN: 'tools/codex' }).current.cli.codex.binaryPath).toBe(
      join(homeDir, '.Isles', 'tools', 'codex'),
    );
  });

  it('reads the log directory and level from TOML with an environment level override', () => {
    const { create, homeDir } = fixture(
      '[paths]\nlog_dir = "~/isles-logs"\n[log]\nlevel = "warn"\n',
    );
    expect(create().current).toMatchObject({
      logDir: join(homeDir, 'isles-logs'),
      logLevel: 'warn',
    });
    expect(create({ ISLES_LOG_LEVEL: 'debug' }).current.logLevel).toBe('debug');
  });

  it('uses CODEX_HOME only when no explicit Codex home exists', () => {
    const { create, homeDir } = fixture('');
    expect(create({ CODEX_HOME: 'profiles/fallback' }).current.cli.codex.home).toBe(
      join(homeDir, '.Isles', 'profiles', 'fallback'),
    );
    expect(create({ CODEX_HOME: '~/fallback' }).current.cli.codex.home).toBe(
      join(homeDir, 'fallback'),
    );
  });

  it('uses native OpenCode XDG config and database scope without changing login storage', () => {
    const { create, homeDir } = fixture('');
    const native = create({
      XDG_CONFIG_HOME: join(homeDir, 'native-config'),
      XDG_DATA_HOME: join(homeDir, 'native-data'),
      OPENCODE_DB: 'profiles/work.db',
    });
    expect(native.current.cli.opencode).toEqual({
      home: join(homeDir, 'native-config', 'opencode'),
      databasePath: join(homeDir, 'native-data', 'opencode', 'profiles', 'work.db'),
      binaryPath: null,
    });
    expect(
      create({
        OPENCODE_CONFIG_DIR: join(homeDir, 'explicit'),
        XDG_CONFIG_HOME: join(homeDir, 'ignored'),
      }).current.cli.opencode.home,
    ).toBe(join(homeDir, 'explicit'));
    expect(
      create({ OPENCODE_DB: join(homeDir, 'native.db') }).current.cli.opencode.databasePath,
    ).toBe(join(homeDir, 'native.db'));
    expect(create({ OPENCODE_DB: '~/literal.db' }).current.cli.opencode.databasePath).toBe(
      join(homeDir, '.local', 'share', 'opencode', '~', 'literal.db'),
    );
  });

  it('gives explicit Isles OpenCode home and binary priority while retaining its native database', () => {
    const { create, homeDir } = fixture(
      '[opencode]\nbinary_path = "file-opencode"\nhome = "~/file-config"',
    );
    const manager = create({
      ISLES_OPENCODE_HOME: '~/selected-config',
      ISLES_OPENCODE_BIN: './bin/opencode',
      OPENCODE_CONFIG_DIR: join(homeDir, 'native-config'),
      OPENCODE_DB: join(homeDir, 'native.db'),
    });
    expect(manager.current.cli.opencode).toEqual({
      home: join(homeDir, 'selected-config'),
      databasePath: join(homeDir, 'native.db'),
      binaryPath: join(homeDir, '.Isles', 'bin', 'opencode'),
    });
    expect(manager.cliConfiguration('opencode').binaryPath).toBe('file-opencode');
  });

  it('reuses DSH_HOME with explicit Isles overrides and saves the CLI path separately', async () => {
    const { create, homeDir } = fixture('[dsh]\nhome="~/selected-dsh"\nbinary_path="dsh-file"');
    const manager = create({
      DSH_HOME: '~/native-dsh',
      ISLES_DSH_HOME: '~/isles-dsh',
      ISLES_DSH_BIN: './bin/dsh',
    });
    expect(manager.current.cli.dsh).toEqual({
      home: join(homeDir, 'isles-dsh'),
      binaryPath: join(homeDir, '.Isles', 'bin', 'dsh'),
    });
    expect(create({ DSH_HOME: '~/native-dsh' }).current.cli.dsh.home).toBe(
      join(homeDir, 'selected-dsh'),
    );
    await manager.configureCliBinary('dsh', 'saved-dsh');
    expect(manager.cliConfiguration('dsh')).toMatchObject({
      binaryPath: 'saved-dsh',
      environmentBinaryPath: join(homeDir, '.Isles', 'bin', 'dsh'),
    });
    expect(create({}).current.cli.dsh.binaryPath).toBe('saved-dsh');
    const native = fixture('');
    expect(native.create({ DSH_HOME: '~/native-dsh' }).current.cli.dsh.home).toBe(
      join(native.homeDir, 'native-dsh'),
    );
  });

  it('selects the Antigravity home from Isles settings and saves the CLI path separately', async () => {
    const { create, homeDir } = fixture(
      '[antigravity]\nhome="~/selected-gemini"\nbinary_path="agy-file"',
    );
    const manager = create({
      ISLES_ANTIGRAVITY_HOME: '~/isles-gemini',
      ISLES_ANTIGRAVITY_BIN: './bin/agy',
    });
    expect(manager.current.cli.antigravity).toEqual({
      home: join(homeDir, 'isles-gemini'),
      binaryPath: join(homeDir, '.Isles', 'bin', 'agy'),
    });
    expect(create({}).current.cli.antigravity.home).toBe(join(homeDir, 'selected-gemini'));
    await manager.configureCliBinary('antigravity', 'saved-agy');
    expect(create({}).current.cli.antigravity.binaryPath).toBe('saved-agy');
    const native = fixture('');
    expect(native.create({}).current.cli.antigravity.home).toBe(join(native.homeDir, '.gemini'));
  });

  it('accepts explicit and environment-selected config files', () => {
    const { homeDir } = fixture();
    const override = new ConfigManager({
      homeDir,
      environment: { ISLES_CONFIG_FILE: '~/settings/config.toml' },
    });
    expect(override.current.configFilePath).toBe(join(homeDir, 'settings', 'config.toml'));
    expect(override.current.dataDir).toBe(join(homeDir, 'settings', 'data'));
    const explicit = new ConfigManager({
      homeDir,
      configFilePath: join(homeDir, 'explicit', 'settings.toml'),
      environment: { ISLES_CONFIG_FILE: '~/ignored.toml' },
    });
    expect(explicit.current.configFilePath).toBe(join(homeDir, 'explicit', 'settings.toml'));
  });

  it.each([
    ['[server]\nport = "4310"', 'server.port'],
    ['[server]\nport = 0', 'server.port'],
    ['[dev]\nport = 65536', 'dev.port'],
    ['[paths]\ndata_dir = " "', 'paths.data_dir'],
    ['[paths]\nworkspace_dir = 1', 'paths.workspace_dir'],
    ['[paths]\nlog_dir = ""', 'paths.log_dir'],
    ['[log]\nlevel = "verbose"', 'log.level'],
    ['[codex]\nbinary_path = false', 'codex.binary_path'],
    ['[codex]\nhome = ""', 'codex.home'],
    ['[server]\nhost = "0.0.0.0"', 'server'],
    ['secret = "not-supported"', '<root>'],
  ])('rejects invalid TOML fields without fallback: %s', (contents, field) => {
    const { create, configFilePath } = fixture(contents);
    expect(() => create()).toThrow(field);
    expect(() => create()).toThrow(configFilePath);
    expect(readFileSync(configFilePath, 'utf8')).toBe(contents);
  });

  it('rejects malformed TOML with the source filename', () => {
    const { create, configFilePath } = fixture('[server\nport = 4310');
    expect(() => create()).toThrow('cannot read TOML');
    expect(() => create()).toThrow(configFilePath);
  });

  it.each([
    ['ISLES_SERVER_PORT', 'invalid'],
    ['ISLES_WEB_PORT', '0'],
    ['ISLES_DATA_DIR', ''],
    ['ISLES_CODEX_BIN', ' '],
    ['ISLES_CODEX_HOME', ''],
    ['ISLES_LOG_LEVEL', 'verbose'],
    ['ISLES_OPENCODE_HOME', ''],
    ['OPENCODE_DB', ':memory:'],
  ])('rejects invalid environment override %s', (key, value) => {
    const { create, configFilePath } = fixture('');
    expect(() => create({ [key]: value })).toThrow(key);
    expect(() => create({ [key]: value })).toThrow(configFilePath);
  });
});

describe('ConfigManager Telegram network settings', () => {
  const fallback = 'socks5h://proxy.example:1080';

  it('normalizes the base address and applies environment overrides before TOML and ambient proxies', () => {
    const { create } = fixture(`
[platforms.telegram]
api_base_url = "https://mirror.example/bot-api///"
proxy = "https://file-proxy.example:8443"
`);
    expect(create({ HTTPS_PROXY: fallback, NO_PROXY: '*' }).current.platforms.telegram).toEqual({
      apiBaseUrl: 'https://mirror.example/bot-api',
      proxy: 'https://file-proxy.example:8443',
    });
    expect(
      create({
        ISLES_TELEGRAM_API_BASE_URL: ' http://localhost:8080/shared/ ',
        ISLES_TELEGRAM_PROXY: ' http://env-proxy.example:8080 ',
        HTTPS_PROXY: fallback,
        NO_PROXY: '*',
      }).current.platforms.telegram,
    ).toEqual({
      apiBaseUrl: 'http://localhost:8080/shared',
      proxy: 'http://env-proxy.example:8080',
    });
  });

  it.each(['http', 'https', 'socks', 'socks4', 'socks5', 'socks5h'])(
    'accepts %s proxy addresses',
    (protocol) => {
      const proxy = `${protocol}://name:password@proxy.example:8888`;
      expect(
        fixture(`[platforms.telegram]\nproxy = "${proxy}"`).create().current.platforms.telegram
          .proxy,
      ).toBe(proxy);
      expect(
        fixture().create({ ISLES_TELEGRAM_PROXY: proxy }).current.platforms.telegram.proxy,
      ).toBe(proxy);
    },
  );

  it.each(['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'])(
    'uses %s as an ambient fallback',
    (key) => {
      expect(fixture().create({ [key]: fallback }).current.platforms.telegram.proxy).toBe(fallback);
    },
  );

  it('prefers the target protocol and lowercase variable, and skips unusable ambient values', () => {
    const { create } = fixture();
    const proxy = 'http://http-proxy.example:8080';
    const environment = {
      https_proxy: fallback,
      HTTPS_PROXY: 'http://upper.example',
      HTTP_PROXY: proxy,
    };
    expect(create(environment).current.platforms.telegram.proxy).toBe(fallback);
    expect(
      create({ HTTPS_PROXY: 'ftp://invalid.example', ALL_PROXY: fallback }).current.platforms
        .telegram.proxy,
    ).toBe(fallback);
  });

  it.each(['127.0.0.1', 'localhost', '[::1]'])('bypasses ambient proxies for %s', (host) => {
    const { create } = fixture();
    const env = {
      ISLES_TELEGRAM_API_BASE_URL: `http://${host}:8080///`,
      HTTPS_PROXY: fallback,
      HTTP_PROXY: fallback,
      ALL_PROXY: fallback,
    };
    expect(create(env).current.platforms.telegram).toEqual({ apiBaseUrl: `http://${host}:8080` });
    expect(
      create({ ...env, ISLES_TELEGRAM_PROXY: fallback }).current.platforms.telegram.proxy,
    ).toBe(fallback);
  });

  it.each([
    ['NO_PROXY', '*', 'https://api.telegram.org', undefined],
    ['no_proxy', 'other.example, API.Telegram.org:443', 'https://api.telegram.org', undefined],
    ['NO_PROXY', '.telegram.org', 'https://api.telegram.org:8443', undefined],
    ['no_proxy', '*.telegram.org:8443', 'https://api.telegram.org:8443/base', undefined],
    ['NO_PROXY', 'api.telegram.org:80', 'https://api.telegram.org', fallback],
    ['NO_PROXY', 'telegram.org', 'https://api.telegram.org', fallback],
    ['NO_PROXY', '[2001:db8::2]:8443', 'https://[2001:db8::2]:8443', undefined],
  ])('uses %s=%s for %s', (key, bypass, apiBaseUrl, expected) => {
    const { create } = fixture();
    expect(
      create({ ISLES_TELEGRAM_API_BASE_URL: apiBaseUrl, HTTPS_PROXY: fallback, [key]: bypass })
        .current.platforms.telegram.proxy,
    ).toBe(expected);
  });

  it.each([
    ['api_base_url', 'ISLES_TELEGRAM_API_BASE_URL', 'ftp://api.example'],
    ['api_base_url', 'ISLES_TELEGRAM_API_BASE_URL', 'http://api.example'],
    ['api_base_url', 'ISLES_TELEGRAM_API_BASE_URL', 'http://192.168.1.5:8080'],
    ['api_base_url', 'ISLES_TELEGRAM_API_BASE_URL', 'https://api.example?secret=hidden'],
    ['api_base_url', 'ISLES_TELEGRAM_API_BASE_URL', 'https://user:password@api.example'],
    ['api_base_url', 'ISLES_TELEGRAM_API_BASE_URL', '//api.example'],
    ['proxy', 'ISLES_TELEGRAM_PROXY', 'file:///proxy'],
    ['proxy', 'ISLES_TELEGRAM_PROXY', 'http://proxy.example:99999'],
    ['proxy', 'ISLES_TELEGRAM_PROXY', ''],
  ])('rejects an invalid %s or %s', (key, variable, value) => {
    expect(() => fixture(`[platforms.telegram]\n${key} = "${value}"`).create()).toThrow(
      `platforms.telegram.${key}`,
    );
    expect(() => fixture().create({ [variable]: value })).toThrow(variable);
  });

  it('retains TOML platform values across binary and shared workspace saves', async () => {
    const platforms = {
      telegram: { api_base_url: 'https://mirror.example/api///', proxy: fallback },
    };
    const { create, configFilePath, homeDir } = fixture(stringify({ platforms }));
    const manager = create({ ISLES_TELEGRAM_PROXY: 'https://override.example:8443' });
    await manager.configureCliBinary('codex', 'codex-custom');
    expect(parse(readFileSync(configFilePath, 'utf8'))).toMatchObject({ platforms });
    await manager.configureSharedWorkspaces(['shared-project']);
    expect(parse(readFileSync(configFilePath, 'utf8'))).toMatchObject({ platforms });
    expect(manager.current.platforms.telegram.proxy).toBe('https://override.example:8443');
    expect(create().current).toMatchObject({
      platforms: { telegram: { apiBaseUrl: 'https://mirror.example/api', proxy: fallback } },
      cli: { codex: { binaryPath: 'codex-custom' } },
      sharedWorkspacePaths: [join(homeDir, '.Isles', 'shared-project')],
    });
  });
});

describe('ConfigManager event reception', () => {
  it('keeps reception off without [events]', () => {
    expect(fixture().create().current.events).toBeNull();
  });

  it('uses the listen address as the default public URL', () => {
    expect(fixture('[events]\nlisten = "127.0.0.1:4311"').create().current.events).toEqual({
      host: '127.0.0.1',
      port: 4311,
      publicUrl: 'http://127.0.0.1:4311',
    });
    expect(fixture('[events]\nlisten = "[::1]:4311"').create().current.events).toEqual({
      host: '::1',
      port: 4311,
      publicUrl: 'http://[::1]:4311',
    });
  });

  it('reads the public URL and lets environment variables override both values', () => {
    const toml = '[events]\nlisten = "127.0.0.1:4311"\npublic_url = "https://hooks.example.com/"';
    expect(fixture(toml).create().current.events).toEqual({
      host: '127.0.0.1',
      port: 4311,
      publicUrl: 'https://hooks.example.com',
    });
    expect(
      fixture(toml).create({
        ISLES_EVENTS_LISTEN: '0.0.0.0:9000',
        ISLES_EVENTS_PUBLIC_URL: 'https://env.example.com/base',
      }).current.events,
    ).toEqual({ host: '0.0.0.0', port: 9000, publicUrl: 'https://env.example.com/base' });
    expect(fixture().create({ ISLES_EVENTS_LISTEN: 'localhost:9001' }).current.events).toEqual({
      host: 'localhost',
      port: 9001,
      publicUrl: 'http://localhost:9001',
    });
  });

  it.each([
    ['listen', 'ISLES_EVENTS_LISTEN', '4311'],
    ['listen', 'ISLES_EVENTS_LISTEN', 'host:0'],
    ['listen', 'ISLES_EVENTS_LISTEN', 'host:70000'],
    ['listen', 'ISLES_EVENTS_LISTEN', '::1:4311'],
    ['public_url', 'ISLES_EVENTS_PUBLIC_URL', 'ftp://hooks.example.com'],
    ['public_url', 'ISLES_EVENTS_PUBLIC_URL', 'https://hooks.example.com?x=1'],
    ['public_url', 'ISLES_EVENTS_PUBLIC_URL', 'https://hooks.example.com/#frag'],
    ['public_url', 'ISLES_EVENTS_PUBLIC_URL', '//hooks.example.com'],
  ])('rejects an invalid %s or %s: %s', (key, variable, value) => {
    const listen = key === 'listen' ? '' : 'listen = "127.0.0.1:4311"\n';
    expect(() => fixture(`[events]\n${listen}${key} = "${value}"`).create()).toThrow(
      `events.${key}`,
    );
    expect(() =>
      fixture('[events]\nlisten = "127.0.0.1:4311"').create({ [variable]: value }),
    ).toThrow(variable);
  });

  it('requires a listen address when a public URL is set', () => {
    expect(() => fixture('[events]\npublic_url = "https://hooks.example.com"').create()).toThrow(
      'events.listen',
    );
  });
});

describe('ConfigManager binary configuration writes', () => {
  it.each(['""', '"   "', '"\t\r\n"'])(
    'rejects quote-only file and environment binaries with the actual custom filename: %s',
    (value) => {
      const { homeDir } = fixture();
      const configFilePath = join(homeDir, 'custom-isles-settings.toml');
      const invalid = stringify({ codex: { binary_path: value } });
      writeFileSync(configFilePath, invalid);
      const fromFile = () => new ConfigManager({ homeDir, configFilePath, environment: {} });
      expect(fromFile).toThrow(ConfigurationError);
      expect(fromFile).toThrow('codex.binary_path');
      expect(fromFile).toThrow(configFilePath);
      expect(readFileSync(configFilePath, 'utf8')).toBe(invalid);

      const valid = '[server]\nport = 4400';
      writeFileSync(configFilePath, valid);
      const fromEnvironment = () =>
        new ConfigManager({
          homeDir,
          configFilePath,
          environment: { ISLES_CODEX_BIN: value },
        });
      expect(fromEnvironment).toThrow('ISLES_CODEX_BIN');
      expect(fromEnvironment).toThrow(ConfigurationError);
      expect(fromEnvironment).toThrow(configFilePath);
      expect(readFileSync(configFilePath, 'utf8')).toBe(valid);
    },
  );

  it.each(['""', '"   "', '"\t\r\n"'])(
    'rejects quote-only UI binaries before changing a custom file or live settings: %s',
    async (value) => {
      const { homeDir } = fixture();
      const configFilePath = join(homeDir, 'custom-isles-settings.toml');
      const manager = new ConfigManager({ homeDir, configFilePath, environment: {} });
      await manager.configureCliBinary('codex', 'codex-valid');
      const before = readFileSync(configFilePath, 'utf8');
      const snapshot = manager.current;
      const failure = manager.configureCliBinary('codex', value);
      await expect(failure).rejects.toBeInstanceOf(ConfigurationError);
      await expect(failure).rejects.toThrow('codex.binary_path');
      await expect(failure).rejects.toThrow(configFilePath);
      expect(readFileSync(configFilePath, 'utf8')).toBe(before);
      expect(manager.current).toBe(snapshot);
      expect(manager.cliConfiguration('codex').binaryPath).toBe('codex-valid');
    },
  );

  it.each(['absolute', 'relative', 'tilde', 'command'] as const)(
    'resolves a quoted %s UI binary before classification and after restart',
    async (kind) => {
      const { create, configFilePath, homeDir } = fixture();
      const binaries = {
        absolute: {
          value: join(homeDir, 'Program Files', 'Codex', 'codex.exe'),
          expected: join(homeDir, 'Program Files', 'Codex', 'codex.exe'),
        },
        relative: {
          value: './Program Files/Codex/codex.exe',
          expected: join(homeDir, '.Isles', 'Program Files', 'Codex', 'codex.exe'),
        },
        tilde: {
          value: '~/Program Files/Codex/codex.exe',
          expected: join(homeDir, 'Program Files', 'Codex', 'codex.exe'),
        },
        command: { value: 'codex-custom', expected: 'codex-custom' },
      };
      const { value, expected } = binaries[kind];
      const manager = create();
      const quoted = `"${value}"`;
      expect(await manager.configureCliBinary('codex', quoted)).toMatchObject({
        binaryPath: expected,
      });
      expect(manager.current.cli.codex.binaryPath).toBe(expected);
      expect(parse(readFileSync(configFilePath, 'utf8'))).toMatchObject({
        codex: { binary_path: quoted },
      });
      expect(create().current.cli.codex.binaryPath).toBe(expected);
    },
  );

  it('resolves quoted environment binaries before applying their priority', async () => {
    const { create, homeDir } = fixture();
    const environmentBinaryPath = join(homeDir, 'Program Files', 'Codex', 'codex.exe');
    const manager = create({ ISLES_CODEX_BIN: `"${environmentBinaryPath}"` });
    expect(manager.cliConfiguration('codex').environmentBinaryPath).toBe(environmentBinaryPath);
    expect(await manager.configureCliBinary('codex', '"codex-custom"')).toMatchObject({
      binaryPath: 'codex-custom',
      environmentBinaryPath,
    });
    expect(manager.current.cli.codex.binaryPath).toBe(environmentBinaryPath);
  });

  it('rereads current disk values and changes only the binary selection live', async () => {
    const { create, configFilePath, homeDir } = fixture();
    const manager = create();
    const snapshot = manager.current;
    writeFileSync(
      configFilePath,
      `[server]
port = 4500
[paths]
data_dir = "edited-data"
workspace_dir = "edited-workspace"
[codex]
home = "edited-home"
[dev]
port = 5600
`,
    );
    const result = await manager.configureCliBinary('codex', './tools/codex');
    expect(result).toEqual({
      binaryPath: join(homeDir, '.Isles', 'tools', 'codex'),
      environmentBinaryPath: null,
      configFilePath,
    });
    expect(parse(readFileSync(configFilePath, 'utf8'))).toEqual({
      server: { port: 4500 },
      paths: { data_dir: 'edited-data', workspace_dir: 'edited-workspace' },
      codex: { home: 'edited-home', binary_path: './tools/codex' },
      dev: { port: 5600 },
    });
    expect(manager.current).toEqual({
      ...snapshot,
      cli: { ...snapshot.cli, codex: { ...snapshot.cli.codex, binaryPath: result.binaryPath } },
    });
    expect(create().current).toMatchObject({
      port: 4500,
      webPort: 5600,
      dataDir: join(homeDir, '.Isles', 'edited-data'),
      workspaceDir: join(homeDir, '.Isles', 'edited-workspace'),
      cli: { codex: { home: join(homeDir, '.Isles', 'edited-home') } },
    });
    expect(readdirSync(dirname(configFilePath))).toEqual(['config.toml']);
  });

  it('clears the stored binary while preserving environment priority and Codex home', async () => {
    const { create, configFilePath } = fixture('[codex]\nbinary_path = "old"\nhome = "~/profile"');
    const manager = create({ ISLES_CODEX_BIN: 'env-codex' });
    expect(await manager.configureCliBinary('codex', 'new')).toMatchObject({
      binaryPath: 'new',
      environmentBinaryPath: 'env-codex',
    });
    expect(manager.current.cli.codex.binaryPath).toBe('env-codex');
    expect(await manager.configureCliBinary('codex', null)).toMatchObject({
      binaryPath: null,
      environmentBinaryPath: 'env-codex',
    });
    expect(parse(readFileSync(configFilePath, 'utf8'))).toEqual({ codex: { home: '~/profile' } });
    expect(create().current.cli.codex.binaryPath).toBeNull();
  });

  it('serializes concurrent writes across managers sharing a file', async () => {
    const { create, configFilePath } = fixture('[server]\nport = 4500');
    const first = create();
    const second = create();
    const responses = await Promise.all([
      first.configureCliBinary('codex', 'first'),
      second.configureCliBinary('codex', 'second'),
      first.configureCliBinary('codex', null),
      second.configureCliBinary('codex', 'last'),
    ]);
    expect(responses.map((response) => response.binaryPath)).toEqual([
      'first',
      'second',
      null,
      'last',
    ]);
    expect(parse(readFileSync(configFilePath, 'utf8'))).toEqual({
      server: { port: 4500 },
      codex: { binary_path: 'last' },
    });
    expect(readdirSync(dirname(configFilePath))).toEqual(['config.toml']);
  });

  it('refuses invalid edits without overwriting them and allows subsequent retries', async () => {
    const { create, configFilePath } = fixture();
    const manager = create();
    const invalid = '[server]\nport = "invalid"';
    writeFileSync(configFilePath, invalid);
    await expect(manager.configureCliBinary('codex', 'codex')).rejects.toThrow('server.port');
    expect(readFileSync(configFilePath, 'utf8')).toBe(invalid);
    expect(manager.current.cli.codex.binaryPath).toBeNull();
    writeFileSync(configFilePath, '[server]\nport = 4400');
    await expect(manager.configureCliBinary('codex', 'codex')).resolves.toMatchObject({
      binaryPath: 'codex',
    });
    expect(manager.current.port).toBe(4310);
  });

  it('rejects empty UI values and resolves absolute binary paths', async () => {
    const { create, homeDir, configFilePath } = fixture();
    const manager = create();
    const before = readFileSync(configFilePath, 'utf8');
    await expect(manager.configureCliBinary('codex', ' ')).rejects.toThrow('codex.binary_path');
    expect(readFileSync(configFilePath, 'utf8')).toBe(before);
    const binaryPath = resolve(homeDir, 'bin', 'codex');
    await expect(manager.configureCliBinary('codex', binaryPath)).resolves.toMatchObject({
      binaryPath,
    });
  });
});

describe('operator-managed MCP services and skills', () => {
  it('resolves paths from the config, preserves command names and opaque credential references on save', async () => {
    const { create, configFilePath } = fixture(`[mcp_servers.local]
command = "./tools/bridge"
cwd = "./tools"
args = ["start"]
env = { SERVER_KEY = "\${MY_KEY}" }
enabled_tools = ["open"]
[mcp_servers.remote]
url = "https://example.org/mcp"
headers = { Authorization = "Bearer secret" }
[skills.notes]
path = "skills/notes"
description = "Check notes"
`);
    const manager = create();
    const base = dirname(configFilePath);
    expect(manager.current.mcpServers.local).toMatchObject({
      command: join(base, 'tools/bridge'),
      cwd: join(base, 'tools'),
      enabled_tools: ['open'],
    });
    expect(manager.current.skills.notes?.path).toBe(join(base, 'skills/notes'));
    await manager.configureSharedWorkspaces([]);
    expect(create().current.mcpServers).toEqual(manager.current.mcpServers);
    expect(readFileSync(configFilePath, 'utf8')).toContain('${MY_KEY}');
  });
  it.each([
    '[mcp_servers.browser]\ncommand="echo"',
    '[mcp_servers.local]\ncommand="foo"\nurl="http://example.org"',
    '[mcp_servers.local]\nurl="file:///tmp/mcp"',
    '[mcp_servers.local]\ncommand="foo"\nenabled_tools=[]',
    '[skills.empty]\npath=""',
  ])('rejects invalid catalog entries: %s', (value) => {
    expect(() => fixture(value).create()).toThrow(ConfigurationError);
  });
});
