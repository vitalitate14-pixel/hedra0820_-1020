import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app } from 'electron';

export interface PasswordBackupItem {
  accountId: number;
  email: string;
  oldPassword: string;
  newPassword: string;
}

export interface PasswordBackupBatch {
  batchId: string;
  ts: number;
  note?: string;
  items: PasswordBackupItem[];
}

export function getPasswordBackupFilePath(): string {
  return join(app.getPath('userData'), 'password-change-backups.json');
}

function readBatches(): PasswordBackupBatch[] {
  const filePath = getPasswordBackupFilePath();
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (Array.isArray(parsed)) return parsed as PasswordBackupBatch[];
  } catch (e) {
    console.error('[PasswordBackupStore] 读取老密码备份失败:', e);
  }
  return [];
}

function writeBatches(batches: PasswordBackupBatch[]): void {
  const filePath = getPasswordBackupFilePath();
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(batches, null, 2), 'utf8');
}

export function listPasswordBackupBatches(): {
  backupFilePath: string;
  batches: PasswordBackupBatch[];
} {
  return {
    backupFilePath: getPasswordBackupFilePath(),
    batches: readBatches(),
  };
}

export function appendPasswordBackupBatch(
  items: PasswordBackupItem[],
  note?: string,
): PasswordBackupBatch {
  const batches = readBatches();
  const batch: PasswordBackupBatch = {
    batchId: `pwd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ts: Date.now(),
    note: note?.trim() || undefined,
    items,
  };
  batches.unshift(batch);
  writeBatches(batches);
  return batch;
}

export function findPasswordBackupBatch(batchId: string): PasswordBackupBatch | undefined {
  return readBatches().find((b) => b.batchId === batchId);
}
