import { ConfigManager } from '@isles/config';
import { openDatabase } from './database.js';
import { acquireDataLock } from './lock.js';

const dataDir = new ConfigManager().current.dataDir;
const releaseDataLock = acquireDataLock(dataDir);

try {
  const database = openDatabase(dataDir, releaseDataLock);
  database.sqlite.close();
  console.info('Database migrations are up to date.');
} finally {
  releaseDataLock();
}
