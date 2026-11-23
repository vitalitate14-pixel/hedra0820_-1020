import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { db } from '@main/db/DBServer';
import type { Account } from '@main/db/entity';
import {
  candidateProfileDirs,
  ensureBaseDataPath,
  getProfilesRoot,
  getStableProfilePath,
  sanitizeForFolder,
} from './bookmarksTemplate';
import { browserProfilePath } from './browserWindowScope';
import { emailToPidMap, isPidAlive, sysDirToPidMap } from './chromeOperator';

const execFileAsync = promisify(execFile);

const PROC_CACHE_TTL_MS = 2000;
const PROC_SNAPSHOT_FALLBACK_TTL_MS = 12000;
const ACCOUNTS_CACHE_TTL_MS = 2500;

export interface RunningChromeProcess {
  pid: number;
  rawUserDataDir: string;
  canonicalProfile: string;
  profileDirectory: string;
  windowNameEmail?: string;
}

let procCache: { at: number; list: RunningChromeProcess[] } | undefined;
let lastSnapshot: { at: number; list: RunningChromeProcess[] } | undefined;
let scanPending: Promise<RunningChromeProcess[]> | undefined;
let accountsCache: { at: number; list: Account[] } | undefined;
let accountsPending: Promise<Account[]> | undefined;

function canonical(directory: string): string {
  try {
    return fs.realpathSync(directory);
  } catch {
    return path.resolve(directory);
  }
}

function normalizePathCompare(p: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
}

function decodeWindowNameEmail(command: string): string | undefined {
  const match = command.match(/--window-name=([A-Za-z0-9+/=]+)/);
  if (!match?.[1]) return undefined;
  try {
    const raw = match[1];
    const padded = raw.padEnd(Math.ceil(raw.length / 4) * 4, '=');
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    if (decoded.includes('@') && /^[\x20-\x7E]+$/.test(decoded)) {
      return decoded;
    }
  } catch {
    // Ignore invalid base64 window-name flags
  }
  return undefined;
}

function extractProfileDirectory(command: string): string {
  const match = command.match(
    /--profile-directory=(?:"([^"]+)"|'([^']+)'|(.+?)(?=\s+--|\s+(?:https?|about|chrome|file):|$))/,
  );
  const raw = (match?.[1] || match?.[2] || match?.[3] || '').trim();
  return raw || 'Default';
}

function parseRunningChromeOutput(output: string): RunningChromeProcess[] {
  const out: RunningChromeProcess[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const cmd = m[2] || '';
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (/\s--type=/.test(cmd) || cmd.includes('chrome_crashpad_handler')) continue;
    if (!/google chrome|chromium|chrome\.exe|google-chrome/i.test(cmd)) continue;
    if (!isPidAlive(pid)) continue;

    const rawUserDataDir = browserProfilePath(cmd)?.replace(/[\\/]+$/, '');
    if (!rawUserDataDir) continue;

    out.push({
      pid,
      rawUserDataDir,
      canonicalProfile: canonical(rawUserDataDir),
      profileDirectory: extractProfileDirectory(cmd),
      windowNameEmail: decodeWindowNameEmail(cmd),
    });
  }
  return out;
}

/**
 * Scan running main Chrome/Chromium processes across platforms with short caching and call coalescing.
 */
export async function scanRunningChromeProcesses(forceRefresh = false): Promise<RunningChromeProcess[]> {
  if (!forceRefresh && procCache && Date.now() - procCache.at < PROC_CACHE_TTL_MS) {
    return procCache.list;
  }
  if (!forceRefresh && scanPending) {
    return scanPending;
  }

  const runScan = async (): Promise<RunningChromeProcess[]> => {
    try {
      let stdout = '';
      if (process.platform === 'win32') {
        const psScript =
          'Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }';
        const res = await execFileAsync('powershell', ['-NoProfile', '-Command', psScript], {
          timeout: 8000,
          maxBuffer: 12 * 1024 * 1024,
        });
        stdout = String(res.stdout || '');
      } else {
        const psBin = fs.existsSync('/bin/ps') ? '/bin/ps' : 'ps';
        const res = await execFileAsync(psBin, ['-axo', 'pid=,command='], {
          timeout: 6000,
          maxBuffer: 12 * 1024 * 1024,
        });
        stdout = String(res.stdout || '');
      }

      const list = parseRunningChromeOutput(stdout);
      const now = Date.now();
      procCache = { at: now, list };
      lastSnapshot = { at: now, list };
      return list;
    } catch (err) {
      if (lastSnapshot && Date.now() - lastSnapshot.at < PROC_SNAPSHOT_FALLBACK_TTL_MS) {
        return lastSnapshot.list;
      }
      throw err;
    }
  };

  const promise = runScan();
  if (!forceRefresh) {
    scanPending = promise;
  }
  try {
    return await promise;
  } finally {
    if (scanPending === promise) {
      scanPending = undefined;
    }
  }
}

/**
 * Determine whether a Chrome `--user-data-dir` path belongs to a dedicated Hedra account profile.
 */
export function isDedicatedAccountProfile(
  canonicalProfile: string,
  baseRoot: string,
  profilesRoot: string,
): boolean {
  const normProfile = normalizePathCompare(canonicalProfile);
  const normBase = normalizePathCompare(baseRoot);
  const normProfiles = normalizePathCompare(profilesRoot);

  if (normProfile.startsWith(normProfiles + path.sep) && normProfile !== normProfiles) {
    return true;
  }
  for (const sub of ['UserData', 'ChromeProfiles']) {
    const subRoot = normalizePathCompare(path.join(baseRoot, sub));
    if (normProfile.startsWith(subRoot + path.sep) && normProfile !== subRoot) {
      return true;
    }
  }
  if (
    normalizePathCompare(path.dirname(canonicalProfile)) === normBase &&
    !['Profiles', 'UserData', 'ChromeProfiles', 'BookmarksTemplate', 'FirefoxProfiles'].includes(
      path.basename(canonicalProfile),
    )
  ) {
    return true;
  }
  return false;
}

async function cachedAllAccounts(forceRefresh = false): Promise<Account[]> {
  if (!forceRefresh && accountsCache && Date.now() - accountsCache.at < ACCOUNTS_CACHE_TTL_MS) {
    return accountsCache.list;
  }
  if (!forceRefresh && accountsPending) {
    return accountsPending;
  }

  const job = db.Account.getAllAccounts().then((list) => {
    accountsCache = { at: Date.now(), list };
    return list;
  });
  if (!forceRefresh) {
    accountsPending = job;
  }
  try {
    return await job;
  } finally {
    if (accountsPending === job) {
      accountsPending = undefined;
    }
  }
}

function addFolderVariants(byFolderLower: Map<string, Account[]>, account: Account) {
  const email = String(account.email || '').trim();
  if (!email) return;
  const variants = new Set<string>([
    sanitizeForFolder(email).toLowerCase(),
    email.toLowerCase(),
    email.replace(/[@]/g, '_at_').toLowerCase(),
    email.replace(/[.@]/g, '_').toLowerCase(),
    email.replace(/[^a-zA-Z0-9._-]+/g, '').toLowerCase(),
  ]);
  for (const key of variants) {
    if (!key) continue;
    const arr = byFolderLower.get(key);
    if (arr) arr.push(account);
    else byFolderLower.set(key, [account]);
  }
}

/**
 * Re-discover running dedicated account Chrome browsers and rehydrate taskManager + emailToPidMap.
 */
export async function syncRunningAccountBrowsers(
  forceRefresh = false,
): Promise<Map<number, number[]>> {
  for (const [em, pid] of emailToPidMap.entries()) {
    if (!isPidAlive(pid)) {
      emailToPidMap.delete(em);
    }
  }

  const [procs, accounts] = await Promise.all([
    scanRunningChromeProcesses(forceRefresh),
    cachedAllAccounts(forceRefresh),
  ]);

  const byEmailLower = new Map<string, Account[]>();
  const byFolderLower = new Map<string, Account[]>();

  for (const account of accounts) {
    const emailLower = String(account.email || '').trim().toLowerCase();
    if (!emailLower) continue;
    const list = byEmailLower.get(emailLower);
    if (list) list.push(account);
    else byEmailLower.set(emailLower, [account]);
    addFolderVariants(byFolderLower, account);
  }

  const pidToEmail = new Map<number, string>();
  for (const [em, pid] of emailToPidMap.entries()) {
    if (!pidToEmail.has(pid)) pidToEmail.set(pid, em);
  }

  const baseRoot = canonical(ensureBaseDataPath());
  const profilesRoot = canonical(getProfilesRoot());
  const { taskManager } = await import('@main/modules/taskManager');
  const result = new Map<number, number[]>();

  for (const proc of procs) {
    if (!isDedicatedAccountProfile(proc.canonicalProfile, baseRoot, profilesRoot)) {
      continue;
    }

    let matched: Account[] = [];
    let unambiguous = false;

    // Priority 1: Live PID already associated with an account email in memory
    const mappedEmail = pidToEmail.get(proc.pid);
    if (mappedEmail) {
      const candidates = byEmailLower.get(mappedEmail.trim().toLowerCase()) || [];
      const exact = candidates.find((a) => a.email === mappedEmail) || candidates[0];
      if (exact) {
        matched = [exact];
        unambiguous = true;
      }
    }

    // Priority 2: Base64 --window-name=<email> launch flag
    if (matched.length === 0 && proc.windowNameEmail) {
      const candidates = byEmailLower.get(proc.windowNameEmail.trim().toLowerCase()) || [];
      if (candidates.length > 0) {
        const exact = candidates.filter((a) => a.email === proc.windowNameEmail);
        if (exact.length === 1) {
          matched = exact;
          unambiguous = true;
        } else if (exact.length > 1) {
          matched = exact;
          unambiguous = false;
        } else {
          matched = candidates;
          unambiguous = candidates.length === 1;
        }
      }
    }

    // Priority 3: Profile folder matching (with case-sensitive and lastOpenedTimestamp disambiguation)
    if (matched.length === 0) {
      const folderKey = path.basename(proc.canonicalProfile).toLowerCase();
      const candidates = byFolderLower.get(folderKey) || [];
      if (candidates.length === 1) {
        matched = [candidates[0]];
        unambiguous = true;
      } else if (candidates.length > 1) {
        const rawFolder = path.basename(proc.rawUserDataDir);
        const caseExact = candidates.filter(
          (a) => sanitizeForFolder(a.email) === rawFolder || a.email.trim() === rawFolder,
        );
        if (caseExact.length === 1) {
          matched = [caseExact[0]];
          unambiguous = true;
        } else {
          const pool = (caseExact.length > 1 ? caseExact : candidates).slice();
          pool.sort((a, b) => Number(b.lastOpenedTimestamp || 0) - Number(a.lastOpenedTimestamp || 0));
          const topTs = Number(pool[0]?.lastOpenedTimestamp || 0);
          const secondTs = Number(pool[1]?.lastOpenedTimestamp || 0);
          if (topTs > 0 && topTs > secondTs) {
            matched = [pool[0]];
            unambiguous = false;
          } else {
            matched = pool;
            unambiguous = false;
          }
        }
      }
    }

    for (const acc of matched) {
      taskManager.registerExternalBrowser(acc, proc.pid);
      const pids = result.get(acc.id);
      if (pids) {
        if (!pids.includes(proc.pid)) pids.push(proc.pid);
      } else {
        result.set(acc.id, [proc.pid]);
      }

      if (unambiguous) {
        const existingPid = emailToPidMap.get(acc.email);
        if (!existingPid || !isPidAlive(existingPid)) {
          emailToPidMap.set(acc.email, proc.pid);
        }
      }
    }
  }

  return result;
}

/**
 * Synchronously resolve a running Chrome PID for an account email using in-memory state or SingletonLock.
 */
export function findRunningPidForAccountEmail(email: string): number | undefined {
  if (!email) return undefined;
  const mappedPid = emailToPidMap.get(email);
  if (mappedPid && isPidAlive(mappedPid)) {
    return mappedPid;
  }

  const dirs = new Set<string>([getStableProfilePath(email), ...candidateProfileDirs(email)]);
  for (const dir of dirs) {
    try {
      const lockTarget = fs.readlinkSync(path.join(dir, 'SingletonLock'));
      const pid = Number(lockTarget.slice(lockTarget.lastIndexOf('-') + 1));
      if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
        return pid;
      }
    } catch {
      // SingletonLock missing or non-symlink on this platform
    }
  }
  return undefined;
}

/**
 * Discover running System Chrome profiles by matching `--user-data-dir` against the system Chrome root.
 */
export async function scanRunningSystemChromeProfiles(
  systemRoot: string,
  forceRefresh = false,
): Promise<Map<string, number>> {
  for (const [dir, pid] of sysDirToPidMap.entries()) {
    if (!isPidAlive(pid)) {
      sysDirToPidMap.delete(dir);
    }
  }

  const out = new Map<string, number>();
  if (!systemRoot) return out;

  const targetRoot = normalizePathCompare(canonical(systemRoot));
  const procs = await scanRunningChromeProcesses(forceRefresh);

  for (const proc of procs) {
    if (!proc.profileDirectory) continue;
    if (normalizePathCompare(proc.canonicalProfile) !== targetRoot) continue;
    if (!out.has(proc.profileDirectory)) {
      out.set(proc.profileDirectory, proc.pid);
      sysDirToPidMap.set(proc.profileDirectory, proc.pid);
    }
  }

  return out;
}
