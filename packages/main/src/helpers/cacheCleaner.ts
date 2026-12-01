import { existsSync, readdirSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { db } from '@main/db/DBServer';
import { candidateProfileDirs, getProfilesRoot } from './bookmarksTemplate';

/**
 * 100% 安全白名单：仅清理纯临时缓存、崩溃日志和 Chrome 自动下载的本地模型包。
 * 绝不触碰 Cookies、Login Data（保存的密码）、Local Storage、IndexedDB、Service Worker、Bookmarks、Extensions、Preferences。
 */
const SAFE_DEFAULT_CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'GPUPersistentCache'] as const;
const SAFE_ROOT_CACHE_DIRS = ['Crashpad'] as const;
const SAFE_DEEP_ROOT_CACHE_DIRS = ['optimization_guide_model_store'] as const;

type RmStatus = 'success' | 'skipped' | 'failed';
type ProfileCleanStatus = 'success' | 'skipped' | 'failed' | 'partial_failed';

export interface CleanAllAccountsResult {
  statistics: Partial<Record<ProfileCleanStatus, number>>;
  size: number;
  failedNames: string[];
  scannedCount: number;
}

async function getDirSize(dirPath: string): Promise<number> {
  let total = 0;
  try {
    const stat = await lstat(dirPath);
    if (!stat.isDirectory()) return stat.size;
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dirPath, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        total += await getDirSize(full);
      } else if (entry.isFile()) {
        try {
          total += (await lstat(full)).size;
        } catch {}
      }
    }
  } catch {}
  return total;
}

async function safeRmDir(targetPath: string): Promise<{ status: RmStatus; size: number }> {
  if (!existsSync(targetPath)) {
    return { status: 'skipped', size: 0 };
  }
  const size = await getDirSize(targetPath);
  try {
    await rm(targetPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 120 });
    return { status: 'success', size };
  } catch {
    const remaining = await getDirSize(targetPath);
    const freed = Math.max(0, size - remaining);
    return { status: 'failed', size: freed };
  }
}

async function cleanSingleProfileCache(
  userDataRoot: string,
  clearAll: boolean,
): Promise<{ status: ProfileCleanStatus; size: number; profile: string }> {
  const defaultDir = join(userDataRoot, 'Default');
  const targets: string[] = [
    ...SAFE_DEFAULT_CACHE_DIRS.map((name) => join(defaultDir, name)),
    ...SAFE_ROOT_CACHE_DIRS.map((name) => join(userDataRoot, name)),
    ...(clearAll ? SAFE_DEEP_ROOT_CACHE_DIRS.map((name) => join(userDataRoot, name)) : []),
  ];

  const results = await Promise.all(targets.map((p) => safeRmDir(p)));
  let success = 0;
  let skipped = 0;
  let failed = 0;
  let size = 0;

  for (const r of results) {
    size += r.size;
    if (r.status === 'success') success++;
    else if (r.status === 'skipped') skipped++;
    else failed++;
  }

  let status: ProfileCleanStatus;
  if (failed > 0) {
    status = success > 0 || skipped > 0 ? 'partial_failed' : 'failed';
  } else {
    status = success > 0 ? 'success' : 'skipped';
  }

  return { status, size, profile: basename(userDataRoot) };
}

export async function cleanAllAccountsCache(
  params?: { clearAll?: boolean },
): Promise<CleanAllAccountsResult> {
  const clearAll = params?.clearAll !== false;
  const profileRoots = new Set<string>();

  try {
    const accounts = await db.Account.getAllAccounts();
    for (const acc of accounts) {
      if (!acc?.email) continue;
      for (const root of candidateProfileDirs(acc.email)) {
        if (existsSync(join(root, 'Default'))) {
          profileRoots.add(resolve(root));
        }
      }
    }
  } catch {}

  // 同时兜底扫描当前 Profiles 根目录下的所有账号目录
  try {
    const profilesRoot = getProfilesRoot();
    if (existsSync(profilesRoot)) {
      for (const entry of readdirSync(profilesRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = join(profilesRoot, entry.name);
        if (existsSync(join(candidate, 'Default'))) {
          profileRoots.add(resolve(candidate));
        }
      }
    }
  } catch {}

  const rootList = Array.from(profileRoots);
  const results: Array<{ status: ProfileCleanStatus; size: number; profile: string }> = [];

  // 分批并发，避免目录数量很大时同时打开过多文件句柄
  const BATCH_SIZE = 12;
  for (let i = 0; i < rootList.length; i += BATCH_SIZE) {
    const chunk = rootList.slice(i, i + BATCH_SIZE);
    const chunkResults = await Promise.all(
      chunk.map((root) => cleanSingleProfileCache(root, clearAll)),
    );
    results.push(...chunkResults);
  }

  const statistics: Partial<Record<ProfileCleanStatus, number>> = {};
  let totalSize = 0;
  const failedNames: string[] = [];

  for (const r of results) {
    statistics[r.status] = (statistics[r.status] || 0) + 1;
    totalSize += r.size;
    if (r.status === 'failed' || r.status === 'partial_failed') {
      failedNames.push(r.profile);
    }
  }

  return {
    statistics,
    size: totalSize,
    failedNames,
    scannedCount: rootList.length,
  };
}
