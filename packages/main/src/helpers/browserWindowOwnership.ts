import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runBrowserWindowNative } from './browserWindowNative';
import { browserProfilePath, filterOwnedBrowserWindows, collapseDedicatedBrowserWindows, parseBrowserProcesses, OwnedWindowRecord } from './browserWindowScope';
import { getProfilesRoot } from './bookmarksTemplate';
const run = promisify(execFile);
const registryFile = () => path.join(app.getPath('userData'), 'hedra-owned-browser-windows.json');
let records: OwnedWindowRecord[] | undefined;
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
  const { stdout } = await run('ps', ['-axo', 'pid=,lstart=,command='], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 });
  return parseBrowserProcesses(stdout);
}
function canonical(directory: string) {
  try { return fs.realpathSync(directory); } catch { return path.resolve(directory); }
}
export async function scopedBrowserWindowList() {
  const raw = await runBrowserWindowNative();
  if (raw.error || process.platform !== 'darwin') return raw;
  try {
    const running = await processes();
    const root = canonical(getProfilesRoot());
    const privatePids = new Map<number, string>();
    for (const process of running) {
      const directory = browserProfilePath(process.command);
      if (!directory) continue;
      const profile = canonical(directory);
      // Dedicated account profiles created by Hedra. Normal system Chrome roots never qualify.
      if (profile.startsWith(root + path.sep) && profile !== root) privatePids.set(process.pid, path.basename(profile));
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
    return { trusted: raw.trusted, windows: [], error: '暂时无法确认 Hedra 浏览器归属，请稍后重试。' };
  }
}

export async function captureBrowserWindowsBeforeLaunch(): Promise<Set<string> | null> {
  if (process.platform !== 'darwin') return null;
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
  if (!before || process.platform !== 'darwin') return;
  void (async () => {
    for (let attempt = 0; attempt < 15; attempt++) {
      let actualPid = pid;
      try {
        const lock = fs.readlinkSync(path.join(userDataDir, 'SingletonLock'));
        const resolved = Number(lock.slice(lock.lastIndexOf('-') + 1));
        if (Number.isInteger(resolved) && resolved > 0) actualPid = resolved;
      } catch {}
      const [raw, running] = await Promise.all([runBrowserWindowNative(), processes()]);
      const process = running.find(row => row.pid === actualPid);
      if (process) {
        const newWindows = (raw.windows || []).filter(row => row.pid === actualPid && !before.has(row.id));
        if (newWindows.length) {
          const existing = readRegistry();
          for (const row of newWindows) if (!existing.some(record => record.id === row.id && record.started === process.started)) existing.push({ id: row.id, pid: actualPid, started: process.started, label });
          saveRegistry();
          return;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  })().catch(error => console.error('[Hedra Browser Ownership]', error));
}
