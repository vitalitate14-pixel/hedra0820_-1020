export type BrowserProcessInfo = { pid: number; started: string; command: string };
export type BrowserWindowRef = { id: string; pid: number; name: string };
export type OwnedWindowRecord = { id: string; pid: number; started: string; label: string };

export function parseBrowserProcesses(output: string): BrowserProcessInfo[] {
  return output.split(/\r?\n/).flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(.{24})\s+(.*)$/);
    return match ? [{ pid: Number(match[1]), started: match[2].trim(), command: match[3] }] : [];
  });
}

export function browserProfilePath(command: string): string | undefined {
  if (/\s--type=/.test(command)) return undefined;
  const match = command.match(/--user-data-dir=(?:"([^"]+)"|'([^']+)'|(.+?)(?=\s+--|\s+(?:https?|about|chrome|file):|$))/);
  return (match?.[1] || match?.[2] || match?.[3])?.trim().replace(/[\\/]+$/, '');
}

export function filterOwnedBrowserWindows<T extends BrowserWindowRef>(
  windows: T[], privatePids: Map<number, string>, records: OwnedWindowRecord[], processes: BrowserProcessInfo[],
): T[] {
  const stamps = new Map(processes.map(process => [process.pid, process.started]));
  const explicit = new Map(records.filter(record => stamps.get(record.pid) === record.started).map(record => [record.id, record]));
  return windows.flatMap(window => {
    const record = explicit.get(window.id);
    if (record && record.pid === window.pid) return [{ ...window, name: record.label || window.name }];
    const label = privatePids.get(window.pid);
    return label ? [{ ...window, name: label }] : [];
  });
}

export function collapseDedicatedBrowserWindows<T extends BrowserWindowRef & { title?: string; active?: boolean }>(windows: T[], privatePids: Map<number, string>, frontPid?: number): Array<T & { dedicatedProcess?: boolean }> {
  const grouped = new Map<number, T & { dedicatedProcess?: boolean }>();
  const result: Array<T & { dedicatedProcess?: boolean }> = [];
  for (const window of windows) {
    if (!privatePids.has(window.pid)) { result.push(window); continue; }
    const previous = grouped.get(window.pid);
    // Prefer the actual browser over a separate developer-tools window.
    if (!previous || (/^devtools/i.test(previous.title || '') && !/^devtools/i.test(window.title || '')) || (window.active && !/^devtools/i.test(window.title || ''))) {
      grouped.set(window.pid, { ...window, id: `${window.pid}:0`, dedicatedProcess: true });
    }
  }
  return [...result, ...Array.from(grouped.values(), row => frontPid === undefined ? row : { ...row, active: row.pid === frontPid })];
}
