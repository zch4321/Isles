import Database from 'better-sqlite3';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';

export type DataLock = () => void;
const heldLocks = new WeakMap<DataLock, string>();
export const databaseSidecars = ['-wal', '-shm', '-journal'];

export function resolveDataDirectory(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true });
  return realpathSync.native(dataDir);
}

/** SQLite opens the main file and its sidecars within the resolved directory. */
export function dataDatabasePath(directory: string, filename: string): string {
  if (basename(filename) !== filename || filename === '.' || filename === '..')
    throw new Error('Isles 数据库文件名须位于数据目录内。');
  const filenamePath = join(directory, filename);
  for (const suffix of ['', ...databaseSidecars]) {
    const stat = lstatSync(filenamePath + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1))
      throw new Error(`Isles 数据文件须为数据目录内的独立普通文件：${filename + suffix}`);
  }
  return filenamePath;
}

export function holdsDataLock(directory: string, lock: DataLock | undefined): boolean {
  return lock !== undefined && heldLocks.get(lock) === directory;
}

export function acquireDataLock(dataDir: string): DataLock {
  const directory = resolveDataDirectory(dataDir);
  const owner = new Database(dataDatabasePath(directory, 'runtime-lock.sqlite'));
  try {
    owner.pragma('busy_timeout = 0');
    // This separate empty database only holds an OS-backed ownership lock.
    // It never holds business data/transactions across RPC waits. SQLite releases
    // the lock on normal close and on abrupt process exit; no stale PID cleanup.
    owner.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    owner.close();
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')
    ) {
      throw new Error('该数据目录已由另一个 Isles 服务使用；请使用独立数据目录或先停止现有服务。', {
        cause: error,
      });
    }
    throw new Error('无法锁定 Isles 数据目录，请检查文件权限和磁盘状态。', { cause: error });
  }
  const release = () => {
    if (!heldLocks.delete(release)) return;
    owner.close();
  };
  heldLocks.set(release, directory);
  return release;
}
