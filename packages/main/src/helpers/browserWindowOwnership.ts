import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runBrowserWindowNative } from './browserWindowNative';
import { browserProfilePath, filterOwnedBrowserWindows, collapseDedicatedBrowserWindows, parseBrowserProcesses, OwnedWindowRecord, BrowserProcessInfo } from './browserWindowScope';
import { ensureBaseDataPath, getProfilesRoot } from './bookmarksTemplate';
import { findWindowsChromePidByUserDataDir, listWindowsProcesses } from './win32ProcessHelper';
const run = promisify(execFile);
const registryFile = () => path.join(app.getPath('userData'), 'hedra-owned-browser-windows.json');
let records: OwnedWindowRecord[] | undefined;
let lastProcessSnapshot: { at: number; list: BrowserProcessInfo[] } | undefined;
function readRegistry() {
  if (!records) {
    try {
      const data = JSON.parse(fs.readFileSync(registryFile(), 'utf8'));
      records = Array.isArray(data) ? data.filter(row => /^\d+:\d+$/.test(row.id) && Number.isInteger(row.pid) && typeof row.started === 'string') : [];
    } catch { records = []; }
  }
  return records!;
}
function saveRegistry() {
  try { fs.writeFileSync(registryFile(), JSON.stringify(readRegistry())); } catch {}
}
async function processes() {
  try {
    let parsed: BrowserProcessInfo[];
    if (process.platform === 'win32') {
      const winProcs = await listWindowsProcesses();
      parsed = winProcs.map((p) => ({
        pid: p.pid,
        started: p.creationDate || '',
        command: p.commandLine || '',
      }));
    } else {
      const { stdout } = await run('ps', ['-axo', 'pid=,lstart=,command='], { timeout: 8000, maxBuffer: 12 * 1024 * 1024 });
      parsed = parseBrowserProcesses(stdout);
    }
    lastProcessSnapshot = { at: Date.now(), list: parsed };
    return parsed;
  } catch (err) {
    // 批量拉起多个浏览器瞬间若 ps / PowerShell 偶发超时，短暂复用最近一次进程快照，防止 Mini 悬浮窗图标整排闪烁消失
    if (lastProcessSnapshot && Date.now() - lastProcessSnapshot.at < 12000) {
      return lastProcessSnapshot.list;
    }
    throw err;
  }
}
function canonical(directory: string) {
  let out: string;
  try { out = fs.realpathSync(directory); } catch { out = path.resolve(directory); }
  return process.platform === 'win32' ? out.toLowerCase() : out;
}
function isDedicatedAccountProfile(profile: string, baseRoot: string, profilesRoot: string): boolean {
  if (profile.startsWith(profilesRoot + path.sep) && profile !== profilesRoot) return true;
  for (const sub of ['UserData', 'ChromeProfiles']) {
    const subRoot = canonical(path.join(baseRoot, sub));
    if (profile.startsWith(subRoot + path.sep) && profile !== subRoot) return true;
  }
  const baseName = path.basename(profile).toLowerCase();
  if (path.dirname(profile) === baseRoot && !['profiles', 'userdata', 'chromeprofiles', 'bookmarkstemplate'].includes(baseName)) {
    return true;
  }
  return false;
}
export async function scopedBrowserWindowList() {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return runBrowserWindowNative();
  try {
    const [raw, running] = await Promise.all([runBrowserWindowNative(), processes()]);
    if (raw.error) return raw;
    const baseRoot = canonical(ensureBaseDataPath());
    const root = canonical(getProfilesRoot());
    const privatePids = new Map<number, string>();
    for (const process of running) {
      const directory = browserProfilePath(process.command);
      if (!directory) continue;
      const profile = canonical(directory);
      // Dedicated account profiles created by Hedra. Normal system Chrome roots never qualify.
      if (isDedicatedAccountProfile(profile, baseRoot, root)) privatePids.set(process.pid, path.basename(directory));
    }
    const stamps = new Map(running.map(process => [process.pid, process.started]));
    const current = readRegistry().filter(record => stamps.get(record.pid) === record.started);
    if (current.length !== readRegistry().length) { records = current; saveRegistry(); }
    const windows = collapseDedicatedBrowserWindows(filterOwnedBrowserWindows(raw.windows || [], privatePids, current, running), privatePids, raw.frontPid);
    // 原生返回的是窗口层级顺序；初次加载按浏览器进程启动时间排序。
    const started = new Map(running.map(row => [row.pid, Date.parse(row.started) || 0]));
    windows.sort((a, b) => (started.get(a.pid) || 0) - (started.get(b.pid) || 0) || a.pid - b.pid || a.id.localeCompare(b.id));
    return { ...raw, windows };
  } catch {
    // Fail closed: a failed ownership check must never expose unrelated browser windows.
    return { windows: [], error: '暂时无法确认 Hedra 浏览器归属，请稍后重试。' };
  }
}

export async function captureBrowserWindowsBeforeLaunch(): Promise<Set<string> | null> {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return null;
  const result = await runBrowserWindowNative();
  return result.error ? null : new Set((result.windows || []).map(row => String(row.id)));
}

// Only dedicated Hedra profiles may be closed at process level. A shared system
// Chrome process must retain its other, unrelated windows.
export async function closeDedicatedHedraBrowsers(pids: number[]): Promise<number[]> {
  const running = await processes();
  const root = canonical(getProfilesRoot());
  const owned = running.filter(row => {
    const directory = browserProfilePath(row.command);
    return pids.includes(row.pid) && directory && canonical(directory).startsWith(root + path.sep);
  });
  const { taskManager } = await import('../modules/taskManager');
  const { closeChromeProcess } = await import('./chromeOperator');
  await taskManager.closeBrowsersByPids(owned.map(row => row.pid));
  const remaining = await processes();
  const closed: number[] = [];
  for (const row of owned) {
    try {
      if (remaining.some(current => current.pid === row.pid && current.started === row.started)) await closeChromeProcess(row.pid);
      closed.push(row.pid);
    } catch (error: any) { if (error.code === 'ESRCH') closed.push(row.pid); }
  }
  return closed;
}

export function recordNewHedraBrowserWindows(before: Set<string> | null, pid: number, userDataDir: string, label: string) {
  const isWin = process.platform === 'win32';
  if (!before || (process.platform !== 'darwin' && !isWin)) return;
  void (async () => {
    for (let attempt = 0; attempt < 15; attempt++) {
      let actualPid = pid;
      if (isWin) {
        const resolvedWinPid = await findWindowsChromePidByUserDataDir(userDataDir, attempt > 0).catch(() => null);
        if (resolvedWinPid) actualPid = resolvedWinPid;
      } else {
        try {
          const lock = fs.readlinkSync(path.join(userDataDir, 'SingletonLock'));
          const resolved = Number(lock.slice(lock.lastIndexOf('-') + 1));
          if (Number.isInteger(resolved) && resolved > 0) actualPid = resolved;
        } catch {}
      }
      const [raw, running] = await Promise.all([runBrowserWindowNative(), processes()]);
      const proc = running.find(row => row.pid === actualPid);
      if (proc) {
        const newWindows = (raw.windows || []).filter(row => row.pid === actualPid && !before.has(row.id));
        if (newWindows.length) {
          const existing = readRegistry();
          for (const row of newWindows) if (!existing.some(record => record.id === row.id && record.started === proc.started)) existing.push({ id: row.id, pid: actualPid, started: proc.started, label });
          saveRegistry();
          return;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  })().catch(error => console.error('[Hedra Browser Ownership]', error));
}
