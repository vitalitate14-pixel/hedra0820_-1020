import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow } from 'electron';
import { runBrowserWindowNative } from '@main/helpers/browserWindowNative';
import { listWindowsProcesses } from '@main/helpers/win32ProcessHelper';
import type { VkReturnRow, VkReturnReceipt } from './vkReturnRouting';

// Stable across restarts; dev/packaged stores remain distinct.
export function getHedraSourceId() {
  return 'flow-store:' + join(app.getPath('userData'), 'flow-pool').replace(/\\/g, '/').normalize('NFC');
}

export const VK_HEDRA_BRIDGE_DIR = join(homedir(), '.videokit', 'hedra-bridge');
export const HEDRA_DEFAULT_BRIDGE_PORT = 18189;
export const VK_DEFAULT_BRIDGE_PORT = 18190;
export const VK_CANDIDATE_PORTS = [18190, 18194, 18195, 18196];

export interface VkInstanceInfo {
  instanceId: string;
  mode: 'dev' | 'packaged';
  port?: number;
  taskCount?: number;
  taskNames?: string[];
  label: string;
}

export interface VkPushPayload {
  id: string;
  timestamp: number;
  folders: string[];
  suiteNames: string[];
  generationTableText: string;
  scriptsBySuite: Record<string, string>;
  autoAnalyze?: boolean;
  replace?: boolean;
  fillMissingScripts?: boolean;
  outputDir: string;
  rowCount: number;
  suiteCount: number;
  clipCount: number;
  targetInstanceId?: string;
  targetMode?: 'dev' | 'packaged' | 'all';
  targetPort?: number;
  consumed?: boolean;
}

export interface VkClipUpdatedEvent {
  id: string;
  timestamp: number;
  groupName: string;
  suiteName: string;
  suiteFolder: string;
  outputPath: string;
  imageName?: string;
}

export interface HedraProblemRowsPayload {
  id?: string;
  timestamp?: number;
  rows: VkReturnRow[];
  dryRun?: boolean;
  targetSourceId?: string;
  autoStart?: boolean;
  fromStart?: boolean;
  appendUnmatched?: boolean;
  focusWindow?: boolean;
  source?: string;
}

function ensureBridgeDir() {
  try {
    mkdirSync(VK_HEDRA_BRIDGE_DIR, { recursive: true });
  } catch { }
}

function focusHedraMainWindow() {
  try {
    const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
    const mainWin = wins[0];
    if (mainWin) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    }
    if (process.platform === 'darwin') {
      app.focus({ steal: true });
    }
  } catch { }
}

function getCandidateVkPorts(): number[] {
  const ports = [...VK_CANDIDATE_PORTS];
  try {
    const infoPath = join(VK_HEDRA_BRIDGE_DIR, 'vk-server.json');
    if (existsSync(infoPath)) {
      const info = JSON.parse(readFileSync(infoPath, 'utf-8'));
      const port = Number(info?.port);
      if (Number.isInteger(port) && port > 1024 && port < 65535 && !ports.includes(port)) {
        ports.unshift(port);
      }
    }
  } catch { }
  return ports;
}

function getJson(port: number, pathName = '/status', timeoutMs = 700): Promise<{ ok: boolean; data?: any }> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathName,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let parsed: any = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { }
          resolve({
            ok: Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300),
            data: parsed,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false });
    });
    req.on('error', () => resolve({ ok: false }));
    req.end();
  });
}

function postJson(port: number, pathName: string, body: any, timeoutMs = 2500): Promise<{ ok: boolean; status?: number; data?: any }> {
  return new Promise((resolve) => {
    const payloadStr = JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathName,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payloadStr),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let parsed: any = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { }
          resolve({
            ok: Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300),
            status: res.statusCode,
            data: parsed,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false });
    });
    req.on('error', () => {
      resolve({ ok: false });
    });
    req.write(payloadStr);
    req.end();
  });
}

function checkPortAlive(port: number, pathName = '/', timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathName,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve(Boolean(res.statusCode && res.statusCode < 500));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

function execCmd(cmd: string, args: string[], timeout = 3000): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout }, (_err, stdout) => resolve(String(stdout || '').trim()));
  });
}

async function detectRunningVideoKitModes(): Promise<Array<'dev' | 'packaged'>> {
  const modes = new Set<'dev' | 'packaged'>();
  const ports = getCandidateVkPorts();
  const checks = await Promise.all(ports.map((p) => getJson(p, '/status', 550)));
  for (const c of checks) {
    if (c.ok) {
      modes.add(c.data?.isPackaged ? 'packaged' : 'dev');
    }
  }
  if (process.platform === 'darwin') {
    const psOut = await execCmd('/bin/ps', ['-ax', '-o', 'command=']);
    const lines = psOut.split('\n');
    if (lines.some((l) => /VideoKit Studio\.app\/Contents\/MacOS\/VideoKit Studio/i.test(l) && !l.includes('--type='))) {
      modes.add('packaged');
    }
    if (lines.some((l) => /字幕整合.*\/VideoKit/i.test(l) && /Electron\.app\/Contents\/MacOS\/Electron/i.test(l) && !l.includes('--type='))) {
      modes.add('dev');
    }
  } else if (process.platform === 'win32') {
    const procs = await listWindowsProcesses();
    for (const p of procs) {
      if (/\s--type=/i.test(p.commandLine)) continue;
      if (/videokit\s*studio/i.test(p.name) || /videokit\s*studio\.exe/i.test(p.commandLine)) {
        modes.add('packaged');
      } else if (/electron\.exe/i.test(p.name) && /videokit/i.test(p.commandLine)) {
        modes.add('dev');
      }
    }
  }
  return Array.from(modes);
}

async function isVideoKitProcessRunning(): Promise<{ running: boolean; mode?: 'dev' | 'packaged'; modes?: Array<'dev' | 'packaged'> }> {
  const modes = await detectRunningVideoKitModes();
  return {
    running: modes.length > 0,
    mode: modes[0],
    modes,
  };
}

async function focusOrLaunchVideoKit(
  autoLaunch = true,
  preferredMode?: 'dev' | 'packaged',
): Promise<{ launched: boolean; target?: string; alreadyRunning?: boolean }> {
  const status = await isVideoKitProcessRunning();
  const targetMode = preferredMode && status.modes?.includes(preferredMode) ? preferredMode : (preferredMode || status.mode);
  if (status.running && (!preferredMode || status.modes?.includes(preferredMode))) {
    if (process.platform === 'darwin') {
      if (targetMode === 'packaged') {
        await execCmd('/usr/bin/osascript', ['-e', 'tell application "VideoKit Studio" to activate']).catch(() => {});
      } else if (targetMode === 'dev') {
        await execCmd('/usr/bin/osascript', [
          '-e',
          'tell application "System Events" to set frontmost of (first process whose unix id is (do shell script "pgrep -f \\"Electron.app/Contents/MacOS/Electron .*VideoKit\\" | head -n 1" as integer)) to true',
        ]).catch(() => {});
      }
    } else if (process.platform === 'win32') {
      const procs = await listWindowsProcesses();
      const targetProc = procs.find((p) => {
        if (/\s--type=/i.test(p.commandLine)) return false;
        if (targetMode === 'dev') return /electron\.exe/i.test(p.name) && /videokit/i.test(p.commandLine);
        return /videokit\s*studio/i.test(p.name) || /videokit\s*studio\.exe/i.test(p.commandLine);
      });
      if (targetProc?.pid) {
        await runBrowserWindowNative(['activate-app', String(targetProc.pid)]).catch(() => {});
      }
    }
    return { launched: false, alreadyRunning: true, target: targetMode || 'running' };
  }

  if (!autoLaunch || (process.platform !== 'darwin' && process.platform !== 'win32')) {
    return { launched: false, alreadyRunning: false };
  }

  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    const pf = process.env.PROGRAMFILES || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const exeCandidates = [
      process.env.VIDEOKIT_EXE || '',
      join(local, 'Programs', 'VideoKit Studio', 'VideoKit Studio.exe'),
      join(local, 'Programs', 'videokit-studio', 'VideoKit Studio.exe'),
      join(pf, 'VideoKit Studio', 'VideoKit Studio.exe'),
      join(pf86, 'VideoKit Studio', 'VideoKit Studio.exe'),
    ].filter(Boolean);
    for (const exePath of exeCandidates) {
      if (existsSync(exePath)) {
        try {
          const child = spawn(exePath, [], { detached: true, stdio: 'ignore' });
          child.unref();
          return { launched: true, target: exePath };
        } catch {}
      }
    }
    return { launched: false, alreadyRunning: false };
  }

  if (preferredMode !== 'dev') {
    const appCandidates = [
      '/Applications/VideoKit Studio.app',
      '/Volumes/jw/代码/字幕整合_副本2/VideoKit/dist-electron/mac-arm64/VideoKit Studio.app',
      join(homedir(), 'Applications', 'VideoKit Studio.app'),
    ];
    for (const appPath of appCandidates) {
      if (existsSync(appPath)) {
        await execCmd('/usr/bin/open', ['-a', appPath]);
        return { launched: true, target: appPath };
      }
    }
  }

  const devDir = '/Volumes/jw/代码/字幕整合_副本2/VideoKit';
  if (existsSync(join(devDir, 'package.json'))) {
    try {
      const child = spawn('npm', ['start'], {
        cwd: devDir,
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}` },
      });
      child.unref();
      return { launched: true, target: `${devDir} (开发版)` };
    } catch { }
  }

  return { launched: false, alreadyRunning: false };
}

/** HTTP receipt only confirms IPC forwarding. Import success needs a renderer receipt. */
export async function waitForVkImportReceipt(payload: VkPushPayload, timeoutMs = 30000, receiptDir = VK_HEDRA_BRIDGE_DIR): Promise<{status: string; message: string; taskCount?: number; clipCount?: number}> {
  const safe = (value: string) => String(value).replace(/[^a-zA-Z0-9_-]/g, '_');
  const prefix = `vk-import-${safe(payload.id)}-`;
  const deadline = Date.now() + timeoutMs;
  let last: any = null;
  while (Date.now() < deadline) {
    const receipts: any[] = [];
    try {
      for (const name of readdirSync(receiptDir).filter(name => name.startsWith(prefix) && name.endsWith('.json'))) {
        try {
          const r = JSON.parse(readFileSync(join(receiptDir, name), 'utf-8'));
          if (r.id !== payload.id || Number(r.timestamp) < payload.timestamp) continue;
          if (payload.targetMode && payload.targetMode !== 'all' && r.mode !== payload.targetMode) continue;
          if (payload.targetInstanceId && !['all', 'dev', 'packaged'].includes(payload.targetInstanceId)
            && r.instanceId !== payload.targetInstanceId && r.status !== 'skipped') continue;
          receipts.push(r);
        } catch { }
      }
    } catch { }
    const imported = receipts.find(r => r.status === 'imported');
    if (imported) return imported;
    const failed = receipts.find(r => r.status === 'failed');
    if (failed) return failed;
    last = receipts.find(r => r.status === 'processing') || receipts.find(r => r.status === 'skipped') || last;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return {status: 'failed', message: last?.status === 'skipped' ? last.message
    : last?.status === 'processing' ? 'VideoKit 正在读取文件夹，但尚未完成导入。请查看 VideoKit 的接收状态，完成前本次不会标为已推送。'
    : '未收到 VideoKit 页面导入回执。连接在线不代表载入成功；请刷新目标 VideoKit，确认接收窗口后重新推送。'};
}

export class VkBridgeService {
  private server: http.Server | null = null;
  private activePort = HEDRA_DEFAULT_BRIDGE_PORT;
  private returnResults = new Map<string, Promise<VkReturnReceipt>>();
  private returnQueue: Promise<void> = Promise.resolve();
  private pollTimer: NodeJS.Timeout | null = null;

  private started = false;

  constructor(
    private handlers: {
      getStatus: () => Record<string, any>;
      getExportPayload: (opts?: any) => VkPushPayload;
      onMarkProblemRows: (payload: HedraProblemRowsPayload) => Promise<VkReturnReceipt>;
    },
  ) {
    this.start();
  }

  start() {
    if (this.started) return;
    this.started = true;
    ensureBridgeDir();
    this.startHttpServer([18189, 18191, 18192, 18193]);
    this.startFileWatcher();
  }

  /** HTTP delivery and the file watcher share the same receipt and in-flight promise. */
  private processProblemRows(payload: HedraProblemRowsPayload): Promise<VkReturnReceipt> {
    const sourceId = getHedraSourceId();
    const empty = (reason: string): VkReturnReceipt => ({matchedCount: 0, addedCount: 0,
      updatedPromptCount: 0, matches: [], unresolved: payload.rows.map((_, requestIndex) => ({requestIndex, reason}))});
    if (payload.targetSourceId && payload.targetSourceId !== sourceId) return Promise.resolve(empty('foreign-source'));
    if (!payload.dryRun && payload.rows.some(row => !row.hedraOrigin?.sourceId || !row.hedraOrigin?.tabId || !row.hedraOrigin?.rowId)) {
      return Promise.resolve(empty('origin-required'));
    }
    if (!payload.dryRun && payload.id && this.returnResults.has(payload.id)) return this.returnResults.get(payload.id)!;
    const work = this.returnQueue.then(() => this.handlers.onMarkProblemRows(payload));
    this.returnQueue = work.then(() => undefined, () => undefined);
    if (!payload.dryRun && payload.id) {
      this.returnResults.set(payload.id, work);
      work.catch(() => { if (payload.id) this.returnResults.delete(payload.id); });
      if (this.returnResults.size > 1000) {
        const oldest = this.returnResults.keys().next().value;
        if (oldest) this.returnResults.delete(oldest);
      }
    }
    return work;
  }

  private writeServerStatus() {
    ensureBridgeDir();
    try {
      writeFileSync(
        join(VK_HEDRA_BRIDGE_DIR, 'hedra-server.json'),
        JSON.stringify(
          {
            port: this.activePort,
            pid: process.pid,
            isPackaged: app.isPackaged,
            problemRowsProtocol: 2,
            sourceId: getHedraSourceId(),
            updatedAt: Date.now(),
            ...this.handlers.getStatus(),
          },
          null,
          2,
        ),
        'utf-8',
      );
    } catch { }
  }

  writeExportSnapshot() {
    ensureBridgeDir();
    try {
      const snapshot = this.handlers.getExportPayload({ scope: 'all' });
      writeFileSync(
        join(VK_HEDRA_BRIDGE_DIR, 'hedra-latest-batch.json'),
        JSON.stringify(snapshot, null, 2),
        'utf-8',
      );
      this.writeServerStatus();
    } catch { }
  }

  private startHttpServer(candidatePorts: number[], idx = 0) {
    if (idx >= candidatePorts.length) return;
    const port = candidatePorts[idx];
    const srv = http.createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const urlObj = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      const pathname = urlObj.pathname;

      if (req.method === 'GET' && pathname === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: true,
            app: 'hedra',
            port: this.activePort,
            pid: process.pid,
            isPackaged: app.isPackaged,
            problemRowsProtocol: 2,
            sourceId: getHedraSourceId(),
            ...this.handlers.getStatus(),
          }),
        );
        return;
      }

      if (req.method === 'GET' && pathname === '/export-current-batch') {
        try {
          const payload = this.handlers.getExportPayload({ scope: 'all' });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, payload }));
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: e?.message || String(e) }));
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/mark-problem-rows') {
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          if (raw.length < 10 * 1024 * 1024) raw += chunk;
        });
        req.on('end', async () => {
          try {
            const body: HedraProblemRowsPayload = raw ? JSON.parse(raw) : {};
            if (!Array.isArray(body.rows) || !body.rows.length) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'rows 不能为空' }));
              return;
            }
            const result = await this.processProblemRows(body);
            if (!body.dryRun && result.matchedCount > 0 && body.focusWindow !== false) focusHedraMainWindow();
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({
                ok: true,
                ...result,
                ...this.handlers.getStatus(),
              }),
            );
          } catch (e: any) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: e?.message || String(e) }));
          }
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
    });

    srv.on('error', () => {
      try { srv.close(); } catch { }
      this.startHttpServer(candidatePorts, idx + 1);
    });

    srv.listen(port, '127.0.0.1', () => {
      this.server = srv;
      this.activePort = port;
      this.writeServerStatus();
    });
  }

  private startFileWatcher() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    let polling = false;
    this.pollTimer = setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const files = readdirSync(VK_HEDRA_BRIDGE_DIR).filter(name => /^pending-to-hedra(?:-[a-zA-Z0-9_-]+)?\.json$/.test(name));
        for (const name of files) {
          const path = join(VK_HEDRA_BRIDGE_DIR, name);
          try {
            const data: HedraProblemRowsPayload & {consumed?: boolean} = JSON.parse(readFileSync(path, 'utf-8'));
            if (!data || data.consumed || !Array.isArray(data.rows) || !data.rows.length || data.dryRun) continue;
            if (data.timestamp && Date.now() - Number(data.timestamp) > 24 * 60 * 60 * 1000) continue;
            // A queue file belongs to one source store; another open instance must leave it alone.
            if (data.targetSourceId !== getHedraSourceId() || data.rows.some(row => row.hedraOrigin?.sourceId !== getHedraSourceId())) continue;
            const receipt = await this.processProblemRows(data);
            const latest = JSON.parse(readFileSync(path, 'utf-8'));
            if (latest.id !== data.id) continue;
            writeFileSync(path, JSON.stringify({...latest, consumed: true, consumedAt: Date.now(), receipt}, null, 2), 'utf-8');
            if (receipt.matchedCount > 0 && data.focusWindow !== false) focusHedraMainWindow();
          } catch { }
        }
      } catch { } finally { polling = false; }
    }, 1200);
  }

  async pushToVideoKit(payload: VkPushPayload, autoLaunchIfClosed = true) {
    ensureBridgeDir();
    // 1) 始终写入共享桥接文件（带 targetInstanceId / targetMode，非目标 VK 窗口会自动忽略，不打扰其他多开窗口）
    const pendingVkPath = join(VK_HEDRA_BRIDGE_DIR, 'pending-to-vk.json');
    writeFileSync(pendingVkPath, JSON.stringify({ ...payload, consumed: false }, null, 2), 'utf-8');
    writeFileSync(join(VK_HEDRA_BRIDGE_DIR, 'hedra-latest-batch.json'), JSON.stringify(payload, null, 2), 'utf-8');

    const preferredMode =
      payload.targetMode === 'dev' || payload.targetMode === 'packaged' ? payload.targetMode : undefined;

    // 2) 向目标 VK 实例端口推送（若指定了 targetPort 则仅推该端口，否则向在线端口推送并由 VK 按 targetMode/targetInstanceId 过滤）
    const vkPorts = payload.targetPort ? [payload.targetPort] : getCandidateVkPorts();
    const results = await Promise.all(vkPorts.map((p) => postJson(p, '/import-from-hedra', payload, 2000)));
    const forwarded = results.some(r => r.ok && r.data?.ok !== false);
    const launchRes = forwarded ? {launched: false, alreadyRunning: true, target: undefined}
      : await focusOrLaunchVideoKit(autoLaunchIfClosed, preferredMode);
    const receipt = await waitForVkImportReceipt(payload);
    if (receipt.status !== 'imported') throw new Error(`推送未完成：${receipt.message}`);
    if (preferredMode) await focusOrLaunchVideoKit(false, preferredMode).catch(() => {});
    return {
      ok: true, received: true,
      delivery: forwarded ? ('http' as const) : ('file-bridge' as const),
      launched: launchRes.launched,
      launchedTarget: launchRes.target,
      alreadyRunning: launchRes.alreadyRunning,
      suiteCount: receipt.taskCount ?? payload.suiteCount,
      clipCount: receipt.clipCount ?? payload.clipCount,
      rowCount: payload.rowCount,
      receiptMessage: receipt.message,
    };
  }

  async notifyClipUpdated(event: VkClipUpdatedEvent) {
    ensureBridgeDir();
    try {
      const eventsPath = join(VK_HEDRA_BRIDGE_DIR, 'clip-events-to-vk.json');
      let list: VkClipUpdatedEvent[] = [];
      if (existsSync(eventsPath)) {
        try {
          const parsed = JSON.parse(readFileSync(eventsPath, 'utf-8'));
          if (Array.isArray(parsed?.events)) list = parsed.events;
        } catch { }
      }
      // 只保留最近 10 分钟内的最多 40 条事件
      const cutoff = Date.now() - 10 * 60 * 1000;
      list = list.filter((e) => e && Number(e.timestamp) > cutoff).slice(-39);
      list.push(event);
      writeFileSync(eventsPath, JSON.stringify({ updatedAt: Date.now(), events: list }, null, 2), 'utf-8');
    } catch { }

    const vkPorts = getCandidateVkPorts();
    await Promise.all(vkPorts.map((p) => postJson(p, '/hedra-clip-updated', event, 1200).catch(() => {})));
  }

  async getVkStatus(): Promise<{
    connected: boolean;
    mode?: 'dev' | 'packaged';
    port?: number;
    taskCount?: number;
    hedraPort: number;
    instances?: VkInstanceInfo[];
  }> {
    ensureBridgeDir();
    const buildLabel = (info: {
      mode: 'dev' | 'packaged';
      port?: number;
      taskCount?: number;
      taskNames?: string[];
    }) => {
      const modeText = info.mode === 'dev' ? '🛠️ 开发版' : '📦 打包版';
      const portText = info.port ? ` :${info.port}` : '';
      if (typeof info.taskCount === 'number') {
        if (info.taskCount === 0) return `${modeText}${portText}（当前空闲）`;
        const preview =
          info.taskNames && info.taskNames.length > 0
            ? `：${info.taskNames.slice(0, 2).map((n) => (n.length > 16 ? `${n.slice(0, 16)}…` : n)).join('、')}`
            : '';
        return `${modeText}${portText}（已载入 ${info.taskCount} 套${preview}）`;
      }
      return `${modeText}${portText}`;
    };

    const instanceMap = new Map<string, VkInstanceInfo>();

    // 1) 扫描所有活跃的 VK 窗口心跳文件（支持多开任意数量的 VK 窗口，每个窗口有独立 instanceId 与任务概览）
    try {
      const files = readdirSync(VK_HEDRA_BRIDGE_DIR).filter(
        (f) => f.startsWith('vk-heartbeat') && f.endsWith('.json'),
      );
      // 先读通用文件，再读具体 instance 文件，以便具体 instanceId 优先
      files.sort((a, b) => a.length - b.length);
      for (const hbFile of files) {
        try {
          const hbPath = join(VK_HEDRA_BRIDGE_DIR, hbFile);
          const hb = JSON.parse(readFileSync(hbPath, 'utf-8'));
          if (hb && Number(hb.updatedAt) && Date.now() - Number(hb.updatedAt) < 12000) {
            const m: 'dev' | 'packaged' = hb.mode === 'dev' ? 'dev' : 'packaged';
            const instId = String(hb.instanceId || m);
            // 若已经有带具体 instanceId 的同模式实例，跳过通用模式键避免重复
            if (instId === m && Array.from(instanceMap.values()).some((x) => x.mode === m)) {
              continue;
            }
            if (instId !== m && instanceMap.has(m)) {
              instanceMap.delete(m);
            }
            const taskCount = typeof hb.taskCount === 'number' ? hb.taskCount : undefined;
            const taskNames = Array.isArray(hb.taskNames) ? hb.taskNames.map(String) : undefined;
            instanceMap.set(instId, {
              instanceId: instId,
              mode: m,
              taskCount,
              taskNames,
              label: buildLabel({ mode: m, taskCount, taskNames }),
            });
          }
        } catch { }
      }
    } catch { }

    // 2) 并行探测所有 VK HTTP 候选端口（18190, 18194, 18195, 18196）
    const vkPorts = getCandidateVkPorts();
    const portChecks = await Promise.all(
      vkPorts.map(async (p) => ({ port: p, res: await getJson(p, '/status', 650) })),
    );
    for (const item of portChecks) {
      if (item.res.ok) {
        const m: 'dev' | 'packaged' = item.res.data?.isPackaged ? 'packaged' : 'dev';
        const matchingEntry = Array.from(instanceMap.values()).find((x) => x.mode === m && !x.port);
        if (matchingEntry) {
          matchingEntry.port = item.port;
          matchingEntry.label = buildLabel(matchingEntry);
        } else if (!Array.from(instanceMap.values()).some((x) => x.mode === m)) {
          instanceMap.set(m, {
            instanceId: m,
            mode: m,
            port: item.port,
            label: buildLabel({ mode: m, port: item.port }),
          });
        }
      }
    }

    // 3) 补充检测正在运行的 VK 进程（即使某个 VK 窗口刚打开还没发心跳，也能在列表里看到并手动点选）
    const runningModes = await detectRunningVideoKitModes();
    for (const m of runningModes) {
      if (!Array.from(instanceMap.values()).some((x) => x.mode === m)) {
        instanceMap.set(m, {
          instanceId: m,
          mode: m,
          label: buildLabel({ mode: m }),
        });
      }
    }

    const instances = Array.from(instanceMap.values());
    if (instances.length > 0) {
      const primary = instances[0];
      return {
        connected: true,
        mode: primary.mode,
        port: primary.port,
        taskCount: primary.taskCount,
        hedraPort: this.activePort,
        instances,
      };
    }

    return {
      connected: false,
      mode: undefined,
      port: undefined,
      taskCount: undefined,
      hedraPort: this.activePort,
      instances: [],
    };
  }
}
