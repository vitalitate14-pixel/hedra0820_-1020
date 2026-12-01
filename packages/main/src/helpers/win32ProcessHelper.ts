import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface WinProcessInfo {
  pid: number;
  ppid: number;
  name: string;
  commandLine: string;
  creationDate: string;
}

const PROC_CACHE_TTL_MS = 2500;
let procCache: { at: number; list: WinProcessInfo[] } | null = null;
let procPending: Promise<WinProcessInfo[]> | null = null;

/**
 * 规范化 Windows / 跨平台路径用于比较（统一斜杠、去末尾分隔符、Windows 下忽略大小写）。
 */
export function normalizePathForCompare(p: string): string {
  const trimmed = String(p || '').trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed) return '';
  let resolved = trimmed;
  try {
    resolved = resolve(trimmed);
  } catch {}
  const cleaned = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' || process.platform === 'darwin'
    ? cleaned.toLowerCase()
    : cleaned;
}

/**
 * 提取命令行中的 --user-data-dir 参数值（兼容 Windows 引号与反斜杠路径）。
 */
export function extractUserDataDirFromCommand(cmd: string): string {
  if (!cmd) return '';
  const m = cmd.match(/--user-data-dir=(?:"([^"]+)"|'([^']+)'|(.+?)(?=\s+--|\s+(?:https?|about|chrome|file):|$))/i);
  return (m?.[1] || m?.[2] || m?.[3] || '').trim().replace(/[\\/]+$/, '');
}

/**
 * 跨平台检查 PID 是否存活（兼容 Windows 下 signal 0 返回 EINVAL / EPERM）。
 */
export function isPidAliveCrossPlatform(pid?: number | null): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM' || e?.code === 'EINVAL';
  }
}

/**
 * 列出 Windows 进程（使用 Get-CimInstance，不依赖 Win11 24H2 已移除的 wmic，也不会被 Format-Table 截断）。
 * 内置 2.5s 缓存与并发合并，避免多窗口连接时启动大量 PowerShell。
 */
export async function listWindowsProcesses(forceRefresh = false): Promise<WinProcessInfo[]> {
  if (process.platform !== 'win32') return [];
  const now = Date.now();
  if (!forceRefresh && procCache && now - procCache.at < PROC_CACHE_TTL_MS) {
    return procCache.list;
  }
  if (!forceRefresh && procPending) {
    return procPending;
  }

  procPending = (async () => {
    try {
      const psScript = [
        '$ErrorActionPreference="SilentlyContinue"',
        'Get-CimInstance Win32_Process | ForEach-Object {',
        '  $dt = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString("o") } else { "" }',
        '  [PSCustomObject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name; cmd = [string]$_.CommandLine; dt = $dt }',
        '} | ConvertTo-Json -Compress',
      ].join('; ');

      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeout: 10_000, maxBuffer: 24 * 1024 * 1024, windowsHide: true },
      );

      const trimmed = String(stdout || '').trim();
      if (!trimmed) return procCache?.list || [];
      const parsed = JSON.parse(trimmed);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      const list: WinProcessInfo[] = [];
      for (const r of rows) {
        const pid = Number(r?.pid);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        list.push({
          pid,
          ppid: Number(r?.ppid) || 0,
          name: String(r?.name || ''),
          commandLine: String(r?.cmd || ''),
          creationDate: String(r?.dt || ''),
        });
      }
      procCache = { at: Date.now(), list };
      return list;
    } catch {
      return procCache?.list || [];
    } finally {
      procPending = null;
    }
  })();

  return procPending;
}

/**
 * 查询连接到指定本地服务端口（例如 18198 / 18188）的所有本机客户端端口 -> 进程 PID 映射。
 * 优先使用 PowerShell Get-NetTCPConnection，失败时兜底解析 netstat -ano -p TCP。
 */
export async function listWindowsTcpClientPidsForServerPort(serverPort: number): Promise<Map<number, number>> {
  const map = new Map<number, number>();
  if (process.platform !== 'win32' || !Number.isInteger(serverPort) || serverPort <= 0) return map;

  try {
    const psScript = `Get-NetTCPConnection -RemotePort ${serverPort} -ErrorAction SilentlyContinue | Select-Object LocalPort,OwningProcess | ConvertTo-Json -Compress`;
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 6000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    );
    const trimmed = String(stdout || '').trim();
    if (trimmed) {
      const parsed = JSON.parse(trimmed);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      for (const r of rows) {
        const localPort = Number(r?.LocalPort);
        const pid = Number(r?.OwningProcess);
        if (localPort > 0 && localPort !== serverPort && pid > 0 && pid !== process.pid) {
          map.set(localPort, pid);
        }
      }
      if (map.size > 0) return map;
    }
  } catch {}

  // 兜底：netstat -ano -p TCP
  try {
    const { stdout } = await execFileAsync('netstat.exe', ['-ano', '-p', 'TCP'], {
      timeout: 6000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const m = line.trim().match(/^TCP\s+(\S+):(\d+)\s+(\S+):(\d+)\s+\S+\s+(\d+)$/i);
      if (!m) continue;
      const localPort = Number(m[2]);
      const remotePort = Number(m[4]);
      const pid = Number(m[5]);
      if (remotePort === serverPort && localPort > 0 && localPort !== serverPort && pid > 0 && pid !== process.pid) {
        map.set(localPort, pid);
      }
    }
  } catch {}

  return map;
}

/**
 * 查询占用指定本地客户端端口（例如 WebSocket remotePort）的进程 PID。
 */
export async function findWindowsPidForLocalPort(localPort: number): Promise<number | null> {
  if (process.platform !== 'win32' || !Number.isInteger(localPort) || localPort <= 0) return null;

  try {
    const psScript = `Get-NetTCPConnection -LocalPort ${localPort} -ErrorAction SilentlyContinue | Select-Object -First 3 OwningProcess | ConvertTo-Json -Compress`;
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 5000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
    );
    const trimmed = String(stdout || '').trim();
    if (trimmed) {
      const parsed = JSON.parse(trimmed);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      for (const r of rows) {
        const pid = Number(r?.OwningProcess);
        if (pid > 0 && pid !== process.pid) return pid;
      }
    }
  } catch {}

  try {
    const { stdout } = await execFileAsync('netstat.exe', ['-ano', '-p', 'TCP'], {
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const m = line.trim().match(/^TCP\s+(\S+):(\d+)\s+(\S+):(\d+)\s+\S+\s+(\d+)$/i);
      if (!m) continue;
      if (Number(m[2]) === localPort) {
        const pid = Number(m[5]);
        if (pid > 0 && pid !== process.pid) return pid;
      }
    }
  } catch {}

  return null;
}

/**
 * 根据 --user-data-dir 查找正在运行的 Windows Chrome 主进程 PID（替代 macOS/Linux 的 SingletonLock 软链接）。
 */
export async function findWindowsChromePidByUserDataDir(userDataDir: string, forceRefresh = false): Promise<number | null> {
  if (process.platform !== 'win32' || !userDataDir) return null;
  const target = normalizePathForCompare(userDataDir);
  if (!target) return null;
  const procs = await listWindowsProcesses(forceRefresh);
  for (const p of procs) {
    if (!/^chrome(\.exe)?$/i.test(p.name)) continue;
    if (/\s--type=/i.test(p.commandLine)) continue;
    const dir = extractUserDataDirFromCommand(p.commandLine);
    if (dir && normalizePathForCompare(dir) === target) {
      return p.pid;
    }
  }
  return null;
}

/**
 * 同步检查最近一次缓存的 Windows 进程快照中是否存在指定 userDataDir 的 Chrome 主进程。
 */
export function findCachedWindowsChromePidByUserDataDir(userDataDir: string): number | null {
  if (process.platform !== 'win32' || !userDataDir || !procCache) return null;
  const target = normalizePathForCompare(userDataDir);
  if (!target) return null;
  for (const p of procCache.list) {
    if (!/^chrome(\.exe)?$/i.test(p.name)) continue;
    if (/\s--type=/i.test(p.commandLine)) continue;
    const dir = extractUserDataDirFromCommand(p.commandLine);
    if (dir && normalizePathForCompare(dir) === target && isPidAliveCrossPlatform(p.pid)) {
      return p.pid;
    }
  }
  return null;
}

/**
 * 在 Windows 上强制结束进程树（含子进程）。
 */
export async function killWindowsProcessTree(pid: number): Promise<void> {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) return;
  await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
    timeout: 6000,
    windowsHide: true,
  }).catch(() => {});
}

/**
 * 查找 Windows 本机 .NET Framework 4.x C# 编译器 csc.exe。
 */
export function findWindowsCscExe(): string | null {
  if (process.platform !== 'win32') return null;
  const windir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    `${windir}\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe`,
    `${windir}\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe`,
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}
