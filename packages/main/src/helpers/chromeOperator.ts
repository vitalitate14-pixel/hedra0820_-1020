import { platform } from 'node:process';
import { existsSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';

import { getStableProfilePath } from './bookmarksTemplate';

export async function spawnFallbackOpen(ids: number[], emailOf: Record<number, string>, urlMap: Record<number, string> = {}) {
  const chrome = await guessChromeExecutablePath();
  if (!chrome) return;
  const openMap = {};
  for (const id of ids) {
    const email = emailOf[id];
    if (!email) continue;
    const userDataDir = getStableProfilePath(email);
    const url = urlMap[id];
    const pid = spawnChromeDetached(chrome, userDataDir, url);
    if (pid) openMap[id] = pid;
  }
  return openMap;
}

export function guessChromeExecutablePath(): Promise<string | undefined> {
  const map: Partial<Record<NodeJS.Platform, string[]>> = {
    win32: [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
    ],
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/snap/bin/chromium'],
  };
  const paths = map[platform as NodeJS.Platform];
  if (paths) for (const p of paths) if (p && existsSync(p)) return Promise.resolve(p);
  return Promise.resolve(undefined);
}

function spawnChromeDetached(chromePath: string, userDataDir: string, url?: string): number | null {
  try {
    mkdirSync(userDataDir, { recursive: true });
    const args = [
      `--user-data-dir=${userDataDir}`,
      '--profile-directory=Default',
      '--no-first-run',
      '--no-default-browser-check',
      // 如果提供了 url 则用它；否则 about:blank
      (url && typeof url === 'string' && url.trim()) ? url.trim() : 'about:blank',
    ];
    const child = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return child.pid ?? null;
  } catch (e) {
    console.error(e);

    return null;
  }
}

export function isPidAlive(pid?: number) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
