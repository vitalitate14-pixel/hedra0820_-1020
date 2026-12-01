import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve as resolvePath } from 'node:path';
import { dialog } from 'electron';
import WebSocket from 'ws';
import { db } from '@main/db/DBServer';
import { ensureSeedProfileForEmail, getStableProfilePath } from '@main/helpers/bookmarksTemplate';
import { renderLog } from '@main/helpers/LogsHelper';
import { clickLoadUnpackedExpression } from '@main/helpers/openChromeInternalPage';
import { runBrowserWindowNative } from '@main/helpers/browserWindowNative';
import { findWindowsChromePidByUserDataDir, isPidAliveCrossPlatform } from '@main/helpers/win32ProcessHelper';
import { getAvailablePort, loadConfigs } from './LoginCommon';

export interface BatchInstallExtensionSummary {
  total: number;
  installed: number;
  alreadyInstalled: number;
  failed: number;
  stopped: boolean;
  errors: Array<{ email: string; error: string }>;
}

export interface BatchInstallExtensionProgress {
  running: boolean;
  total: number;
  done: number;
  installed: number;
  alreadyInstalled: number;
  failed: number;
  concurrency: number;
  activeEmails: string[];
  currentEmail: string;
  extensionPath: string;
  stopped: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let stopRequested = false;
let currentProgress: BatchInstallExtensionProgress | null = null;

// 仅串行化 macOS 原生选目录弹窗那 ~0.8-1.2 秒，开窗/开开发者模式/验结果/关窗全并发流水线推进
let macDialogChain: Promise<void> = Promise.resolve();
function withMacDialogLock<T>(task: () => Promise<T>): Promise<T> {
  const run = macDialogChain.then(task, task);
  macDialogChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function getBatchInstallExtensionProgress(): BatchInstallExtensionProgress | null {
  return currentProgress
    ? { ...currentProgress, activeEmails: [...currentProgress.activeEmails] }
    : null;
}

export function stopBatchInstallUnpackedExtension(): boolean {
  if (!currentProgress?.running) return false;
  stopRequested = true;
  renderLog('[批量装插件] 收到停止请求，当前并发中的账号收尾后将停止', 'warn');
  return true;
}

export async function pickUnpackedExtensionDir(defaultPath?: string): Promise<{
  canceled: boolean;
  path?: string;
  name?: string;
  version?: string;
  error?: string;
}> {
  const res = await dialog.showOpenDialog({
    title: '选择已解压的 Chrome 插件目录（含 manifest.json）',
    defaultPath: defaultPath && existsSync(defaultPath) ? defaultPath : undefined,
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths?.length) {
    return { canceled: true };
  }
  const dir = res.filePaths[0];
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    return { canceled: false, path: dir, error: '所选目录中未找到 manifest.json，请确认选择了插件根目录' };
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return {
      canceled: false,
      path: dir,
      name: String(manifest.name || ''),
      version: String(manifest.version || ''),
    };
  } catch (e: any) {
    return { canceled: false, path: dir, error: `manifest.json 解析失败：${e?.message || e}` };
  }
}

function normalizeExtPath(p: string): string {
  const trimmed = String(p || '').trim();
  if (!trimmed) return '';
  const cleaned = resolvePath(trimmed).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function isPidAlive(pid: number): boolean {
  return isPidAliveCrossPlatform(pid);
}

function readAliveSingletonPid(userDataDir: string): number | null {
  try {
    const lock = readlinkSync(join(userDataDir, 'SingletonLock'));
    const pid = Number(lock.slice(lock.lastIndexOf('-') + 1));
    if (isPidAlive(pid)) return pid;
  } catch {}
  return null;
}

function readActiveDebugPort(userDataDir: string): number | null {
  for (const rel of ['DevToolsActivePort', join('Default', 'DevToolsActivePort')]) {
    const f = join(userDataDir, rel);
    if (!existsSync(f)) continue;
    try {
      const firstLine = readFileSync(f, 'utf8').split(/\r?\n/)[0]?.trim();
      const port = Number(firstLine);
      if (Number.isInteger(port) && port > 0 && port < 65536) return port;
    } catch {}
  }
  return null;
}

function isExtensionAlreadyPersisted(email: string, normalizedExtPath: string): boolean {
  if (!normalizedExtPath) return false;
  try {
    const root = getStableProfilePath(email);
    if (!root) return false;
    const spPath = join(root, 'Default', 'Secure Preferences');
    const pPath = join(root, 'Default', 'Preferences');
    if (!existsSync(spPath)) return false;

    const sp = JSON.parse(readFileSync(spPath, 'utf8'));
    let devMode = sp?.extensions?.ui?.developer_mode === true;
    if (!devMode && existsSync(pPath)) {
      try {
        const pr = JSON.parse(readFileSync(pPath, 'utf8'));
        devMode = pr?.extensions?.ui?.developer_mode === true;
      } catch {}
    }
    if (!devMode) return false;

    const settings = sp?.extensions?.settings;
    if (!settings || typeof settings !== 'object') return false;
    for (const info of Object.values(settings) as any[]) {
      if (!info || typeof info !== 'object') continue;
      const p = normalizeExtPath(String(info.path || ''));
      const reasons = Array.isArray(info.disable_reasons) ? info.disable_reasons : [];
      if (p === normalizedExtPath && info.creation_flags === 38 && reasons.length === 0) {
        return true;
      }
    }
  } catch {
    // ignore parse errors
  }
  return false;
}

function httpJson(port: number, method: 'GET' | 'PUT', urlPath: string, timeoutMs = 4000): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, method, path: urlPath }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(body ? JSON.parse(body) : null); } catch { resolve(body); }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 120)}`));
        }
      });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('CDP HTTP timeout')));
    req.on('error', reject);
    req.end();
  });
}

class LightCDP {
  private ws!: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void; timer: NodeJS.Timeout }>();

  constructor(private wsUrl: string) {}

  connect(timeoutMs = 8000): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      let settled = false;
      const t = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(); } catch {}
          reject(new Error('CDP WS connect timeout'));
        }
      }, timeoutMs);
      ws.on('open', () => {
        if (!settled) { settled = true; clearTimeout(t); resolve(); }
      });
      ws.on('error', (err) => {
        if (!settled) { settled = true; clearTimeout(t); reject(err instanceof Error ? err : new Error(String(err))); }
      });
      ws.on('close', () => {
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.rej(new Error('CDP WS closed'));
          this.pending.delete(id);
        }
      });
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.res(msg.result);
          }
        } catch {}
      });
    });
  }

  send<T = any>(method: string, params: Record<string, any> = {}, timeoutMs = 12000): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { res: resolve, rej: reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = any>(expression: string, timeoutMs = 12000): Promise<T> {
    const r = await this.send<any>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r?.exceptionDetails) {
      throw new Error(String(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'JS eval error'));
    }
    return r?.result?.value as T;
  }

  close(): void {
    try { this.ws?.close(); } catch {}
  }
}

function fastConfirmMacDialog(pid: number, extPath: string, directConfirmDefaultDir: boolean): void {
  if (!directConfirmDefaultDir) {
    execFileSync('/usr/bin/pbcopy', [], { input: extPath });
  }
  const navigateBlock = directConfirmDefaultDir
    ? `
    delay 0.12
    key code 36
    delay 0.15`
    : `
    delay 0.12
    keystroke "g" using {command down, shift down}
    delay 0.28
    keystroke "v" using {command down}
    delay 0.18
    key code 36
    delay 0.32
    key code 36
    delay 0.18`;

  const script = `tell application "System Events"
    set targetProc to missing value
    repeat with p in (every process whose unix id is ${pid})
      set targetProc to p
    end repeat
    if targetProc is not missing value then
      try
        set frontmost of targetProc to true
      end try
    end if

    set foundPanel to false
    repeat 50 times
      if targetProc is not missing value then
        try
          set frontmost of targetProc to true
        end try
        try
          tell targetProc
            if (count of windows) > 0 and (count of sheets of front window) > 0 then
              set foundPanel to true
              exit repeat
            end if
          end tell
        end try
      end if
      try
        repeat with proc in (every process whose name contains "openAndSavePanelService")
          if (count of windows of proc) > 0 then
            set foundPanel to true
            exit repeat
          end if
        end repeat
        if foundPanel then exit repeat
      end try
      delay 0.1
    end repeat
    if not foundPanel then error "未检测到扩展目录选择弹窗"
    ${navigateBlock}
    return "done"
  end tell`;
  execFileSync('/usr/bin/osascript', ['-e', script], { encoding: 'utf8', timeout: 20000 });
}

function dismissMacDialog(pid: number): void {
  try {
    const script = `tell application "System Events"
      repeat with p in (every process whose unix id is ${pid})
        set frontmost of p to true
      end repeat
      delay 0.1
      key code 53
      delay 0.1
      key code 53
    end tell`;
    execFileSync('/usr/bin/osascript', ['-e', script], { timeout: 4000 });
  } catch {}
}

async function launchLightweightChrome(
  email: string,
  executablePath: string,
): Promise<{ pid: number; port: number; browserWsUrl: string; reused: boolean }> {
  let userDataDir = getStableProfilePath(email);
  if (!userDataDir) {
    userDataDir = ensureSeedProfileForEmail(email, { forceBookmarks: true });
  }

  // 检查是否已有该账号的 Chrome 在运行
  const existingPid = process.platform === 'win32'
    ? await findWindowsChromePidByUserDataDir(userDataDir, true)
    : readAliveSingletonPid(userDataDir);
  if (existingPid) {
    const existingPort = readActiveDebugPort(userDataDir);
    if (existingPort) {
      try {
        const ver = await httpJson(existingPort, 'GET', '/json/version', 2500);
        if (ver?.webSocketDebuggerUrl) {
          return { pid: existingPid, port: existingPort, browserWsUrl: ver.webSocketDebuggerUrl, reused: true };
        }
      } catch {}
    }
  }

  const port = await getAvailablePort();
  const args = [
    `--user-data-dir=${userDataDir}`,
    '--profile-directory=Default',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-blink-features=AutomationControlled',
    `--remote-debugging-port=${port}`,
    '--enable-unsafe-extension-debugging',
    'about:blank',
  ];

  const child = spawn(executablePath, args, { detached: true, stdio: 'ignore' });
  child.unref();

  let browserWsUrl = '';
  for (let i = 0; i < 60; i++) {
    try {
      const ver = await httpJson(port, 'GET', '/json/version', 1000);
      if (ver?.webSocketDebuggerUrl) {
        browserWsUrl = ver.webSocketDebuggerUrl;
        break;
      }
    } catch {}
    await sleep(200);
  }
  if (!browserWsUrl) {
    try { if (child.pid) process.kill(child.pid, 'SIGTERM'); } catch {}
    throw new Error('轻量启动 Chrome 超时，调试端口未就绪');
  }

  const pid = readAliveSingletonPid(userDataDir) || Number(child.pid || 0);
  return { pid, port, browserWsUrl, reused: false };
}

async function installSingleAccount(
  accountId: number,
  email: string,
  executablePath: string,
  normalizedExtPath: string,
  directConfirmDefaultDir: boolean,
): Promise<'already' | 'installed'> {
  if (normalizedExtPath && isExtensionAlreadyPersisted(email, normalizedExtPath)) {
    return 'already';
  }

  const { pid, port, browserWsUrl, reused } = await launchLightweightChrome(email, executablePath);
  const browserCdp = new LightCDP(browserWsUrl);
  await browserCdp.connect();

  let extTargetId = '';
  let pageCdp: LightCDP | null = null;
  try {
    const target = await httpJson(port, 'PUT', `/json/new?${encodeURIComponent('chrome://extensions/')}`, 5000);
    extTargetId = String(target?.id || '');
    const wsUrl = String(target?.webSocketDebuggerUrl || '');
    if (!wsUrl) throw new Error('未能打开 chrome://extensions/ 调试页');

    pageCdp = new LightCDP(wsUrl);
    await pageCdp.connect();

    // 等待 developerPrivate 和工具栏就绪
    await pageCdp.eval(
      `(async () => {
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          if (window.chrome && chrome.developerPrivate && document.querySelector('extensions-manager')?.shadowRoot?.querySelector('extensions-toolbar')) {
            return true;
          }
          await new Promise(r => setTimeout(r, 80));
        }
        throw new Error('扩展管理页加载超时');
      })()`,
    );

    // 开启开发者模式
    await pageCdp.eval(
      `new Promise((resolve, reject) => {
        chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, () => {
          if (chrome.runtime?.lastError) reject(new Error(chrome.runtime.lastError.message));
          else resolve(true);
        });
      })`,
    );

    const getExtList = async () =>
      pageCdp!.eval<Array<{ id: string; name: string; state: string; path?: string; location?: string }>>(
        `new Promise(r => chrome.developerPrivate.getExtensionsInfo({}, list => r((list || []).map(e => ({
          id: e.id, name: e.name, state: e.state, path: e.path || '', location: e.location || ''
        })))))`,
      );

    const beforeList = await getExtList();
    if (normalizedExtPath) {
      const hit = beforeList.find(
        (e) => e.state === 'ENABLED' && normalizeExtPath(e.path || '') === normalizedExtPath,
      );
      if (hit) {
        return 'already';
      }
    }
    const beforeIds = new Set(beforeList.map((e) => e.id));

    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      throw new Error('当前批量原生目录安装仅支持 macOS 与 Windows');
    }

    const rawTargetExtPath = normalizedExtPath ? resolvePath(normalizedExtPath) : '';

    let installedOk = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const dialogErr = await withMacDialogLock(async () => {
        await pageCdp!.send('Page.bringToFront').catch(() => {});
        await pageCdp!.eval(`(() => { try { document.body?.click(); } catch {} return true; })()`).catch(() => {});
        await pageCdp!.eval(clickLoadUnpackedExpression);
        try {
          if (process.platform === 'darwin') {
            fastConfirmMacDialog(pid, normalizedExtPath, directConfirmDefaultDir);
          } else {
            const res = await runBrowserWindowNative([
              'confirm-folder-dialog',
              String(pid),
              rawTargetExtPath,
              directConfirmDefaultDir ? '1' : '0',
            ]);
            if (res?.error) throw new Error(res.error);
          }
          return null;
        } catch (e: any) {
          if (process.platform === 'darwin') {
            dismissMacDialog(pid);
          } else {
            await runBrowserWindowNative(['dismiss-dialog', String(pid)]).catch(() => {});
          }
          return e;
        }
      });

      if (dialogErr) {
        if (attempt === 2) throw dialogErr;
        await sleep(300);
        continue;
      }

      for (let w = 0; w < 20; w++) {
        const afterList = await getExtList();
        if (normalizedExtPath) {
          if (afterList.some((e) => e.state === 'ENABLED' && normalizeExtPath(e.path || '') === normalizedExtPath)) {
            installedOk = true;
            break;
          }
        } else if (afterList.some((e) => e.state === 'ENABLED' && e.location === 'UNPACKED' && !beforeIds.has(e.id))) {
          installedOk = true;
          break;
        }
        await sleep(150);
      }
      if (installedOk) break;
      await withMacDialogLock(async () => {
        if (process.platform === 'darwin') {
          dismissMacDialog(pid);
        } else {
          await runBrowserWindowNative(['dismiss-dialog', String(pid)]).catch(() => {});
        }
      });
      await sleep(250);
    }

    if (!installedOk) {
      throw new Error(
        directConfirmDefaultDir
          ? '已点默认「选择」，但未检测到扩展加载成功（可能该账号默认目录不是插件根目录，请取消勾选「跳过粘贴路径」重试）'
          : '未检测到目标扩展加载为 ENABLED',
      );
    }

    await db.Account.updateAccount(accountId, { logs: '已永久安装插件（开发者模式已开启）' }).catch(() => {});
    return 'installed';
  } finally {
    pageCdp?.close();
    if (extTargetId) {
      await httpJson(port, 'GET', `/json/close/${encodeURIComponent(extTargetId)}`, 2000).catch(() => {});
    }
    if (!reused) {
      await browserCdp.send('Browser.close', {}, 4000).catch(() => {});
      browserCdp.close();
      for (let i = 0; i < 20; i++) {
        if (!isPidAlive(pid)) break;
        await sleep(150);
      }
    } else {
      browserCdp.close();
    }
  }
}

export async function batchInstallUnpackedExtensionForAccounts(
  ids: number[],
  opts: { extensionPath?: string; directConfirmDefaultDir?: boolean; concurrency?: number },
): Promise<BatchInstallExtensionSummary> {
  if (currentProgress?.running) {
    throw new Error('已有批量安装插件任务正在运行中，请先等待完成或点击停止');
  }
  const directConfirm = Boolean(opts?.directConfirmDefaultDir);
  const normalizedExtPath = normalizeExtPath(opts?.extensionPath || '');
  const concurrency = Math.max(1, Math.min(10, Number(opts?.concurrency) || 3));

  if (!directConfirm) {
    if (!normalizedExtPath) throw new Error('请先选择插件目录');
    if (!existsSync(join(normalizedExtPath, 'manifest.json'))) {
      throw new Error(`目录中未找到 manifest.json：${normalizedExtPath}`);
    }
  } else if (normalizedExtPath && !existsSync(join(normalizedExtPath, 'manifest.json'))) {
    throw new Error(`目录中未找到 manifest.json：${normalizedExtPath}`);
  }

  const { executablePath } = await loadConfigs();
  if (!executablePath || !existsSync(executablePath)) {
    throw new Error(`未找到 Chrome 浏览器可执行文件：${executablePath || '(未配置)'}`);
  }

  const uniqueIds = Array.from(new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
  const accounts = uniqueIds.length ? await db.Account.getAccountsByIds(uniqueIds) : [];

  stopRequested = false;
  const summary: BatchInstallExtensionSummary = {
    total: accounts.length,
    installed: 0,
    alreadyInstalled: 0,
    failed: 0,
    stopped: false,
    errors: [],
  };
  if (accounts.length === 0) return summary;

  currentProgress = {
    running: true,
    total: accounts.length,
    done: 0,
    installed: 0,
    alreadyInstalled: 0,
    failed: 0,
    concurrency,
    activeEmails: [],
    currentEmail: '',
    extensionPath: normalizedExtPath || '(使用弹窗默认目录)',
    stopped: false,
  };

  renderLog(
    `[批量装插件] 开始（极速轻量模式）：共 ${accounts.length} 个账号，滑窗并发 ${concurrency}，模式=${directConfirm ? '直接点默认选择' : '自动定位路径'}，目录=${normalizedExtPath || '默认'}`,
    'info',
  );

  // 毫秒级离线预检：已装好的直接跳过，不占窗口名额
  const pendingAccounts: typeof accounts = [];
  for (const acc of accounts) {
    if (normalizedExtPath && isExtensionAlreadyPersisted(acc.email, normalizedExtPath)) {
      summary.alreadyInstalled += 1;
      currentProgress.alreadyInstalled += 1;
      currentProgress.done += 1;
    } else {
      pendingAccounts.push(acc);
    }
  }

  let cursor = 0;
  const worker = async () => {
    while (true) {
      if (stopRequested) {
        summary.stopped = true;
        if (currentProgress) currentProgress.stopped = true;
        return;
      }
      const idx = cursor++;
      if (idx >= pendingAccounts.length) return;
      const acc = pendingAccounts[idx];
      if (currentProgress) {
        currentProgress.activeEmails.push(acc.email);
        currentProgress.currentEmail = acc.email;
      }
      try {
        const res = await installSingleAccount(acc.id, acc.email, executablePath, normalizedExtPath, directConfirm);
        if (res === 'already') {
          summary.alreadyInstalled += 1;
          if (currentProgress) currentProgress.alreadyInstalled += 1;
        } else {
          summary.installed += 1;
          if (currentProgress) currentProgress.installed += 1;
          renderLog(`[批量装插件] ${acc.email} 安装成功并已落盘`, 'success');
        }
      } catch (err: any) {
        summary.failed += 1;
        if (currentProgress) currentProgress.failed += 1;
        const msg = String(err?.message || err || '未知错误');
        summary.errors.push({ email: acc.email, error: msg });
        renderLog(`[批量装插件] ${acc.email} 失败：${msg}`, 'error');
      } finally {
        if (currentProgress) {
          currentProgress.done += 1;
          currentProgress.activeEmails = currentProgress.activeEmails.filter((e) => e !== acc.email);
          currentProgress.currentEmail = currentProgress.activeEmails[0] || '';
        }
      }
    }
  };

  try {
    const workerCount = Math.min(concurrency, pendingAccounts.length);
    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }
  } finally {
    currentProgress.running = false;
    currentProgress.activeEmails = [];
    currentProgress.currentEmail = '';
    renderLog(
      `[批量装插件] 结束：新安装 ${summary.installed}，已装跳过 ${summary.alreadyInstalled}，失败 ${summary.failed}${summary.stopped ? '（已手动停止）' : ''}`,
      summary.failed === 0 && !summary.stopped ? 'success' : 'warn',
    );
  }

  return summary;
}
