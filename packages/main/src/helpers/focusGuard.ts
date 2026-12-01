import { app } from 'electron';
import { join } from 'node:path';
import { appendFileSync, existsSync } from 'node:fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { db } from '@main/db/DBServer';
import { resolveNativeHelperBinary } from './browserWindowNative';

/**
 * 焦点保安（支持 macOS 与 Windows）
 *
 * 后台运行的账号浏览器（后台登录、后台开窗、滑窗群发、自动分配、Flow 后台启动等）启动后登记为「受保护」。
 * 受保护的 Chrome 如果自己跳到前台（例如网页弹出 Google 授权小窗），保安会立即把它藏回去，
 * 并把焦点还给用户之前正在使用的程序；如果只是窗口露出来挡住屏幕，也会直接隐藏。
 *
 * 用户主动查看时自动放行：
 *  - 软件里点「切窗」等按钮（所有 activate-app 调用都会先解除保护，见 browserWindowNative.ts）
 *  - 需要人工处理（验证码等）时的置顶
 *  - 从 Dock / 任务栏点击该 Chrome 图标 / Cmd+Tab / Alt+Tab 切过去（由原生保安识别并解除保护）
 */

export interface FocusGuardStatus {
  supported: boolean;
  running: boolean;
  enabled: boolean;
  pausedUntil: number;
  protectedCount: number;
  interceptCount: number;
  rehideCount: number;
  allowCount: number;
  lastInterceptAt: number;
}

const isSupportedPlatform = process.platform === 'darwin' || process.platform === 'win32';
/** hide = 隐藏式（批量登录等纯自动化）；soft = 轻保护，只还焦点不隐藏（Muse 工作台 / Flow 池，隐藏后网页会被暂停导致消息发不出去） */
export type FocusGuardMode = 'hide' | 'soft';
const protectedPids = new Map<number, FocusGuardMode>();
let proc: ChildProcessWithoutNullStreams | null = null;
let enabled = true;
let pausedUntil = 0;
let restartTimer: NodeJS.Timeout | null = null;
let settingsTimer: NodeJS.Timeout | null = null;
let started = false;
const stats = { interceptCount: 0, rehideCount: 0, allowCount: 0, lastInterceptAt: 0 };

function binaryPath(): string | null {
  return resolveNativeHelperBinary('focus-guard');
}

function logFilePath() {
  try {
    return join(app.getPath('userData'), 'focus-guard.log');
  } catch {
    return '';
  }
}

function writeLog(line: string) {
  const file = logFilePath();
  if (!file) return;
  try {
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* 日志失败不影响功能 */
  }
}

function send(cmd: string) {
  if (!proc || proc.killed || !proc.stdin.writable) return false;
  try {
    proc.stdin.write(`${cmd}\n`);
    return true;
  } catch {
    return false;
  }
}

function handleEvent(raw: string) {
  let ev: any;
  try {
    ev = JSON.parse(raw);
  } catch {
    return;
  }
  switch (ev.ev) {
    case 'intercept':
    case 'intercept_retry':
      stats.interceptCount++;
      stats.lastInterceptAt = Date.now();
      writeLog(raw);
      break;
    case 'rehide':
      stats.rehideCount++;
      writeLog(raw);
      break;
    case 'allow':
      stats.allowCount++;
      if (typeof ev.pid === 'number') protectedPids.delete(ev.pid);
      writeLog(raw);
      break;
    case 'exit':
      if (typeof ev.pid === 'number') protectedPids.delete(ev.pid);
      break;
    case 'ready':
    case 'unhide_all':
      writeLog(raw);
      break;
    default:
      break;
  }
}

function spawnGuard() {
  if (!isSupportedPlatform || proc) return;
  const bin = binaryPath();
  if (!bin || !existsSync(bin)) {
    console.warn('[FocusGuard] 未找到保安程序：', bin);
    return;
  }
  try {
    const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    proc = child;
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) handleEvent(line);
        idx = buf.indexOf('\n');
      }
    });
    child.stderr.on('data', () => {});
    child.on('error', (err) => {
      console.error('[FocusGuard] 启动失败：', err);
    });
    child.on('exit', () => {
      proc = null;
      // 意外退出时自动重启，并把当前状态重新同步过去
      if (started && !restartTimer) {
        restartTimer = setTimeout(() => {
          restartTimer = null;
          spawnGuard();
        }, 2000);
      }
    });
    // 同步当前状态
    send(enabled ? 'enable' : 'disable');
    const remain = Math.ceil((pausedUntil - Date.now()) / 1000);
    if (remain > 0) send(`pause ${remain}`);
    for (const [pid, mode] of protectedPids) send(`${mode === 'soft' ? 'soft' : 'protect'} ${pid}`);
    // 修复旧状态：上一版保安可能把 Muse / Flow 浏览器隐藏了（隐藏会导致网页暂停、消息发不出去），启动时统一恢复显示
    send('unhide-all-chrome');
  } catch (e) {
    console.error('[FocusGuard] spawn 失败：', e);
    proc = null;
  }
}

async function syncEnabledFromSettings() {
  try {
    const settings: any = await db.Settings.getSettings();
    const next = settings?.focusGuardEnabled !== false;
    if (next !== enabled) {
      enabled = next;
      send(enabled ? 'enable' : 'disable');
    }
  } catch {
    /* ignore */
  }
}

export function startFocusGuard() {
  if (!isSupportedPlatform || started) return;
  started = true;
  void syncEnabledFromSettings().finally(() => spawnGuard());
  settingsTimer = setInterval(() => void syncEnabledFromSettings(), 5000);
  settingsTimer.unref?.();
  app.on('will-quit', () => {
    started = false;
    if (settingsTimer) clearInterval(settingsTimer);
    send('quit');
    try {
      proc?.kill();
    } catch {
      /* ignore */
    }
  });
}

/**
 * 登记一个后台运行的浏览器进程，开始保护
 * @param mode hide = 隐藏式（默认，批量登录）；soft = 只还焦点不隐藏（需要网页持续运行的 Muse / Flow）
 */
export function protectBrowserPid(pid?: number | null, mode: FocusGuardMode = 'hide') {
  if (!isSupportedPlatform || !pid || pid <= 0) return;
  protectedPids.set(pid, mode);
  if (!proc && started) spawnGuard();
  send(`${mode === 'soft' ? 'soft' : 'protect'} ${pid}`);
}

/** 解除保护（用户主动查看 / 需要人工处理）。等待片刻确保指令已送达，再执行激活。 */
export async function unprotectBrowserPid(pid?: number | null) {
  if (!isSupportedPlatform || !pid || pid <= 0) return;
  const had = protectedPids.delete(pid);
  if (send(`unprotect ${pid}`) && had) {
    await new Promise((r) => setTimeout(r, 60));
  }
}

export function isBrowserPidProtected(pid?: number | null) {
  return Boolean(pid && protectedPids.has(pid) && enabled && Date.now() >= pausedUntil);
}

/** 暂停保护 N 分钟（0 = 立即恢复） */
export function pauseFocusGuard(minutes: number) {
  const sec = Math.max(0, Math.round((Number(minutes) || 0) * 60));
  pausedUntil = sec > 0 ? Date.now() + sec * 1000 : 0;
  send(`pause ${sec}`);
  return getFocusGuardStatus();
}

export function getFocusGuardStatus(): FocusGuardStatus {
  return {
    supported: isSupportedPlatform,
    running: Boolean(proc),
    enabled,
    pausedUntil: pausedUntil > Date.now() ? pausedUntil : 0,
    protectedCount: protectedPids.size,
    ...stats,
  };
}
