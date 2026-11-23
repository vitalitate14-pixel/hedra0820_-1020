import { app, BrowserWindow } from 'electron';
import low from 'lowdb';
import path from 'node:path';
import fs from 'node:fs';

const folderPath = path.join(app.getPath('userData'), 'lowdb');
const dbFilePath = path.join(folderPath, 'db.json');
const bakFilePath = path.join(folderPath, 'db.json.bak');
const rollingBackupDir = path.join(folderPath, 'backups');
const MAX_ROLLING_BACKUPS = 20;

if (!fs.existsSync(folderPath)) {
  fs.mkdirSync(folderPath, { recursive: true });
}
if (!fs.existsSync(rollingBackupDir)) {
  fs.mkdirSync(rollingBackupDir, { recursive: true });
}

function tryReadJson(filePath: string): Record<string, any> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    console.error(`[lowdb] Failed to parse ${filePath}:`, err);
    return null;
  }
}

function atomicWriteString(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { }
    throw err;
  }
}

function writeHourlyRollingBackupIfNeeded(serialized: string): void {
  try {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const hourStamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}`;
    const snapFile = path.join(rollingBackupDir, `db-${hourStamp}.json`);
    if (!fs.existsSync(snapFile)) {
      atomicWriteString(snapFile, serialized);
      const snaps = fs
        .readdirSync(rollingBackupDir)
        .filter((f) => /^db-\d{4}-\d{2}-\d{2}_\d{2}\.json$/.test(f))
        .sort();
      while (snaps.length > MAX_ROLLING_BACKUPS) {
        const oldest = snaps.shift();
        if (oldest) {
          try {
            fs.unlinkSync(path.join(rollingBackupDir, oldest));
          } catch { }
        }
      }
    }
  } catch (err) {
    console.error('[lowdb] Rolling backup error:', err);
  }
}

function findLatestRollingBackup(): Record<string, any> | null {
  try {
    if (!fs.existsSync(rollingBackupDir)) return null;
    const snaps = fs
      .readdirSync(rollingBackupDir)
      .filter((f) => /^db-\d{4}-\d{2}-\d{2}_\d{2}\.json$/.test(f))
      .sort()
      .reverse();
    for (const f of snaps) {
      const parsed = tryReadJson(path.join(rollingBackupDir, f));
      if (parsed && Object.keys(parsed.accountMeta || {}).length > 0) {
        return parsed;
      }
    }
  } catch { }
  return null;
}

let lastBakWriteAt = 0;
let lastSelfWriteMtimeMs = 0;

function recordSelfMtime(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      lastSelfWriteMtimeMs = fs.statSync(filePath).mtimeMs;
    }
  } catch { }
}

class AtomicSafeFileAdapter {
  source: string;
  defaultValue: Record<string, any>;

  constructor(source: string, defaultValue: Record<string, any> = {}) {
    this.source = source;
    this.defaultValue = defaultValue;
  }

  read(): Record<string, any> {
    const primary = tryReadJson(this.source);
    const primaryMetaCount = Object.keys(primary?.accountMeta || {}).length;

    if (primary && primaryMetaCount > 0) {
      recordSelfMtime(this.source);
      const serialized = JSON.stringify(primary, null, 2);
      if (!fs.existsSync(bakFilePath)) {
        try {
          atomicWriteString(bakFilePath, serialized);
        } catch { }
      }
      writeHourlyRollingBackupIfNeeded(serialized);
      return primary;
    }

    // 主文件损坏、被热重载截断为空、或 accountMeta 意外归零时，自动从 .bak 或按小时历史快照恢复
    const backup = tryReadJson(bakFilePath) || findLatestRollingBackup();
    const backupMetaCount = Object.keys(backup?.accountMeta || {}).length;
    if (backup && (primary === null || backupMetaCount > primaryMetaCount)) {
      console.warn(
        `[lowdb] Recovering state from backup (primaryMeta=${primaryMetaCount}, backupMeta=${backupMetaCount})`,
      );
      const merged = primary
        ? {
            ...backup,
            ...primary,
            accountMeta: backup.accountMeta,
            baseDataPath: backup.baseDataPath || primary.baseDataPath,
            settings: backup.settings || primary.settings,
          }
        : backup;
      try {
        atomicWriteString(this.source, JSON.stringify(merged, null, 2));
        recordSelfMtime(this.source);
      } catch { }
      return merged;
    }

    if (primary) {
      recordSelfMtime(this.source);
      return primary;
    }

    const initial = { ...this.defaultValue };
    try {
      atomicWriteString(this.source, JSON.stringify(initial, null, 2));
      recordSelfMtime(this.source);
    } catch { }
    return initial;
  }

  write(data: Record<string, any>): void {
    let nextData = data && typeof data === 'object' ? data : {};
    const nextMetaCount = Object.keys(nextData.accountMeta || {}).length;

    // 防止空状态覆盖磁盘上已有的分组标签数据
    if (nextMetaCount === 0) {
      const backup = tryReadJson(bakFilePath) || findLatestRollingBackup();
      const backupMetaCount = Object.keys(backup?.accountMeta || {}).length;
      if (backup && backupMetaCount > 5) {
        console.warn(
          `[lowdb] Blocked empty accountMeta overwrite; preserving ${backupMetaCount} entries from backup.`,
        );
        nextData = {
          ...backup,
          ...nextData,
          accountMeta: backup.accountMeta,
          baseDataPath: backup.baseDataPath || nextData.baseDataPath,
        };
      }
    }

    const serialized = JSON.stringify(nextData, null, 2);
    atomicWriteString(this.source, serialized);
    recordSelfMtime(this.source);

    const finalMetaCount = Object.keys(nextData.accountMeta || {}).length;
    const now = Date.now();
    if (finalMetaCount > 0 && now - lastBakWriteAt > 10_000) {
      lastBakWriteAt = now;
      try {
        atomicWriteString(bakFilePath, serialized);
        writeHourlyRollingBackupIfNeeded(serialized);
      } catch { }
    }
  }
}

const DEFAULT_SETTINGS = {
  chromeExecutablePath: '',
  runFlag: true,
  autoCloseBrowserOnSuccess: false,
  autoCloseBrowserOnSuccessDelaySec: 5,
  maxConcurrentTasks: 2,
  allowManualGoogleRecaptcha: false,
  backgroundLogin: true,
  focusGuardEnabled: true,
  baseDataPath: '',
  autoArrange: false,
  gridCols: 2,
  gridRows: 2,
};

const adapter = new AtomicSafeFileAdapter(dbFilePath, { settings: DEFAULT_SETTINGS });
const lowDb = low(adapter as any);

// 仅在内存中补齐缺失默认字段，避免每次主进程热重启都无条件重写整个大文件
const currentSettings = (lowDb.get('settings').value() as Record<string, any>) || {};
lowDb.defaults({ settings: DEFAULT_SETTINGS }).value();
if (!lowDb.has('settings').value()) {
  lowDb.set('settings', { ...DEFAULT_SETTINGS, ...currentSettings }).write();
}

// 监听磁盘外部变更（如脚本批量调整分组标签/导入恢复），自动同步到内存并刷新前端窗口
fs.watchFile(dbFilePath, { interval: 1500 }, (curr, prev) => {
  if (curr.mtimeMs <= 0 || curr.mtimeMs === prev.mtimeMs) return;
  if (Math.abs(curr.mtimeMs - lastSelfWriteMtimeMs) <= 25) return;
  const diskData = tryReadJson(dbFilePath);
  if (!diskData || Object.keys(diskData.accountMeta || {}).length === 0) return;
  try {
    lowDb.read();
    const hasGroups = Boolean(lowDb.has('groups').value());
    const latestGroups = hasGroups
      ? ((lowDb.get('groups').value() as string[]) || []).filter(Boolean)
      : null;
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('IPC-bridge', { name: 'accountMetaChange', payload: [] });
        if (latestGroups !== null) {
          win.webContents.send('IPC-bridge', { name: 'groupsChange', payload: [latestGroups] });
        }
        win.webContents.send('IPC-bridge', { name: 'accountDataChange', payload: [] });
      }
    }
  } catch (err) {
    console.error('[lowdb] Failed to reload external db.json change:', err);
  }
});

app.once('will-quit', () => {
  try {
    fs.unwatchFile(dbFilePath);
  } catch { }
});

export { lowDb };
