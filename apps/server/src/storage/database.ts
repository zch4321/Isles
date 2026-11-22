import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, renameSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dataDatabasePath, databaseSidecars, holdsDataLock, resolveDataDirectory } from './lock.js';
import type { DataLock } from './lock.js';
import { ADMIN_ID, SYSTEM_ID, schema } from './schema.js';

const applicationId = 0x49534c53; // ISLS
const databaseFilename = 'isles.sqlite';
const migrationTable = '__drizzle_migrations';
const migrationsFolder = fileURLToPath(new URL('../../migrations/', import.meta.url));
const currentTables = Object.values(schema).map(getTableConfig);

// Drizzle hashes of the pre-P1 baselines shipped by Isles (LF and CRLF checkouts).
const legacyHashes = new Set([
  'dd7723c3922eb3c1507046327fffe6c76d4ad78dab9ae927c6f083634c3d5202',
  'd4251d760af7dfee24c53b5ba97cf9f64a2ef16f47480c3f4ae6b9d25656f861',
  '414639ed770a4526851f28c4701e2ea55fa151065ab50d9c1cb222978723bf37',
  '19e309940ebbfba81bd0654957e27f7aa49337e70abd3974c36b514f17d01ed2',
  '91738284ca435d5872ec2344d7f0965cdf18060ab907b43f4937cedd56343d96',
  '8e5fb313da3f2136c36701faa715b024a0cc7ae1239f24168303faf133ae1319',
  '35dcb2ff4508b5f432481a08f309212a4adae75c6ee4fd639e1968b2979859b9',
  'c998b1c67088930a4e4fcc4f576267df6d275efac75a525effe72050e5a0ee5e',
  'd8426161473d6185ac615adf8b62b1f063f2126391f91220320661f4575bd6aa',
  '437f12a8d3a0f2e00b4e51472a6ca43169388f2d25e7ebe3ac589ef79886ea7f',
  '2b5cfe8723e176023f242c0b6a2a0ccad2f7d56ec20054b1034ebc0b8d803b4a',
  '7b6878fa75fa76aabb1fa60fa456d7bf9758ef59df792cdb52e5122518ec2133',
  '6731387abbe986e677f9d009b1c9f69655508edbe161fc69605f7fcdeea9de47',
  '6ab6f7f5d9cc6e1fb6ce1555ede749986e9ee1c37db2a260b5387f2fb8502e04',
]);
const legacyTables = [
  migrationTable,
  'agents',
  'channel_members',
  'channels',
  'deliveries',
  'events',
  'messages',
  'questions',
  'run_items',
  'runs',
];
const optionalLegacyTables = new Set(['image_assets', 'steer_batches']);

type Baseline = ReturnType<typeof readMigrationFiles>[number];

function sameNames(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && expected.every((name) => actual.includes(name));
}

function columnNames(sqlite: Database.Database, table: string): string[] {
  return sqlite
    .prepare<[string], { name: string }>('select name from pragma_table_info(?)')
    .all(table)
    .map((column) => column.name);
}

function classifyDatabase(sqlite: Database.Database, baseline: Baseline) {
  const objects = sqlite
    .prepare<[], { name: string; type: string }>(
      "select name, type from sqlite_schema where substr(name, 1, 7) <> 'sqlite_' and type <> 'index'",
    )
    .all();
  const mark = sqlite.pragma('application_id', { simple: true });
  if (!objects.length && (mark === 0 || mark === applicationId)) return { kind: 'empty' } as const;
  if (objects.some(({ type }) => type !== 'table')) return { kind: 'unrecognized' } as const;
  const tables = objects.map(({ name }) => name);
  const migrations =
    tables.includes(migrationTable) &&
    sameNames(columnNames(sqlite, migrationTable), ['id', 'hash', 'created_at'])
      ? sqlite.prepare<[], { hash: string }>(`select hash from ${migrationTable}`).all()
      : [];
  const currentNames = [migrationTable, ...currentTables.map(({ name }) => name)];
  if (
    mark === applicationId &&
    migrations.length === 1 &&
    sameNames(tables, currentNames) &&
    currentTables.every(({ name, columns }) =>
      sameNames(
        columnNames(sqlite, name),
        columns.map((column) => column.name),
      ),
    )
  ) {
    const contents = baseline.sql.join('--> statement-breakpoint').replace(/\r\n/g, '\n');
    const hashes = [contents, contents.replace(/\n/g, '\r\n')].map((text) =>
      createHash('sha256').update(text).digest('hex'),
    );
    if (hashes.includes(migrations[0]!.hash)) return { kind: 'current' } as const;
  }
  const legacy =
    mark === 0 &&
    legacyTables.every((name) => tables.includes(name)) &&
    tables.every((name) => legacyTables.includes(name) || optionalLegacyTables.has(name)) &&
    migrations.length > 0 &&
    migrations.every(({ hash }) => legacyHashes.has(hash)) &&
    columnNames(sqlite, 'agents').includes('desired_state') &&
    columnNames(sqlite, 'channel_members').includes('agent_id') &&
    columnNames(sqlite, 'messages').includes('sender');
  if (legacy || (mark === applicationId && tables.every((name) => currentNames.includes(name))))
    return { kind: 'obsolete' } as const;
  return { kind: 'unrecognized' } as const;
}

function verifyDatabase(sqlite: Database.Database, baseline: Baseline, allowReset: boolean) {
  const existing = classifyDatabase(sqlite, baseline);
  if (existing.kind === 'unrecognized')
    throw new Error('isles.sqlite 的数据库标记与 Isles 基线不符，请检查配置中的数据目录。');
  if (existing.kind === 'obsolete' && !allowReset)
    throw new Error('请在取得 Isles 数据目录独占锁后重建旧数据库。');
  return existing;
}

function installBaseline(sqlite: Database.Database, baseline: Baseline) {
  const install = sqlite.transaction(() => {
    if (verifyDatabase(sqlite, baseline, false).kind === 'current') return;
    for (const statement of baseline.sql) sqlite.exec(statement);
    sqlite.exec(
      `create table ${migrationTable} (id serial primary key, hash text not null, created_at numeric)`,
    );
    sqlite
      .prepare(`insert into ${migrationTable} (hash, created_at) values (?, ?)`)
      .run(baseline.hash, baseline.folderMillis);
    const date = new Date().toISOString();
    const participant = sqlite.prepare(
      'insert into participants (id, kind, display_name, created_at, updated_at) values (?, ?, ?, ?, ?)',
    );
    participant.run(ADMIN_ID, 'admin', 'Admin', date, date);
    participant.run(SYSTEM_ID, 'system', 'Isles', date, date);
    sqlite.pragma(`application_id = ${applicationId}`);
    if (sqlite.prepare('pragma foreign_key_check').all().length)
      throw new Error('Isles 数据库基线违反外键约束。');
  });
  install.exclusive();
}

function rebuildDatabase(
  directory: string,
  sqlite: Database.Database,
  baseline: Baseline,
  lock: DataLock | undefined,
): Database.Database {
  const original = dataDatabasePath(directory, databaseFilename);
  const identity = lstatSync(original, { bigint: true });
  const stageName = `.isles-baseline-${randomUUID()}.sqlite`;
  const staging = dataDatabasePath(directory, stageName);
  closeSync(openSync(staging, 'wx'));
  try {
    const replacement = new Database(staging, { fileMustExist: true });
    try {
      installBaseline(replacement, baseline);
    } finally {
      replacement.close();
    }

    if (!holdsDataLock(directory, lock))
      throw new Error('请在取得 Isles 数据目录独占锁后重建旧数据库。');
    // SQLite must close its WAL before the old database can be retired.
    if (sqlite.pragma('journal_mode', { simple: true }) === 'wal') {
      const [{ busy } = { busy: 1 }] = sqlite
        .prepare<[], { busy: number }>('pragma wal_checkpoint(TRUNCATE)')
        .all();
      if (busy) throw new Error('请停止正在访问旧 Isles 数据库的进程后重试。');
      if (sqlite.pragma('journal_mode = DELETE', { simple: true }) !== 'delete')
        throw new Error('请停止正在访问旧 Isles 数据库的进程后重试。');
    }
    sqlite.pragma('locking_mode = EXCLUSIVE');
    sqlite
      .transaction(() => {
        if (verifyDatabase(sqlite, baseline, true).kind !== 'obsolete')
          throw new Error('旧 Isles 数据库发生变化，请重新启动。');
        if (sqlite.pragma('quick_check', { simple: true }) !== 'ok')
          throw new Error('旧 Isles 数据库的完整性检查失败，请检查配置中的数据目录。');
      })
      .exclusive();
    sqlite.close();

    dataDatabasePath(directory, databaseFilename);
    const checked = lstatSync(original, { bigint: true });
    if (identity.dev !== checked.dev || identity.ino !== checked.ino)
      throw new Error('旧 Isles 数据库文件发生变化，请重新启动。');
    for (const suffix of databaseSidecars) rmSync(original + suffix, { force: true });
    renameSync(staging, original);
    return new Database(original, { fileMustExist: true });
  } finally {
    dataDatabasePath(directory, stageName);
    for (const suffix of ['', ...databaseSidecars]) rmSync(staging + suffix, { force: true });
  }
}

export function openDatabase(dataDir: string, lock?: DataLock) {
  const directory = resolveDataDirectory(dataDir);
  let sqlite = new Database(dataDatabasePath(directory, databaseFilename));
  try {
    const migrations = readMigrationFiles({ migrationsFolder });
    if (migrations.length !== 1) throw new Error('Isles 数据库初始化需要一份基线。');
    const baseline = migrations[0]!;
    const allowReset = holdsDataLock(directory, lock);
    const existing = verifyDatabase(sqlite, baseline, allowReset);
    sqlite.pragma('busy_timeout = 5000');
    if (existing.kind === 'empty') installBaseline(sqlite, baseline);
    else if (existing.kind === 'obsolete')
      sqlite = rebuildDatabase(directory, sqlite, baseline, lock);
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');
    sqlite.pragma('busy_timeout = 5000');
    return { db: drizzle(sqlite, { schema }), sqlite };
  } catch (error) {
    if (sqlite.open) sqlite.close();
    throw error;
  }
}

export type IslesDatabase = ReturnType<typeof openDatabase>;
