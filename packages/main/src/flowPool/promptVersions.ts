import type { FlowRow, PromptVersionEntry, VideoPromptRecord } from './types';

function normalizePathKey(p: string): string {
  return String(p || '').trim().normalize('NFC');
}

function pathBasename(p: string): string {
  const clean = normalizePathKey(p).replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

/** 读取任务行的规范化版本列表和当前激活版本号（兼容无历史字段的旧数据） */
export function getRowPromptVersions(
  row?: Pick<FlowRow, 'prompt' | 'promptVersions' | 'activePromptVersion' | 'updatedAt'> | null,
): { versions: PromptVersionEntry[]; activeVersion: number } {
  if (!row) return { versions: [], activeVersion: 1 };
  const rawList = Array.isArray(row.promptVersions) ? row.promptVersions : [];
  const versions = rawList
    .filter((v) => v && Number.isFinite(v.version) && String(v.prompt || '').trim())
    .map((v) => ({
      version: Math.max(1, Math.floor(v.version)),
      prompt: String(v.prompt).trim(),
      createdAt: Number(v.createdAt) || Number(row.updatedAt) || 0,
      note: v.note,
    }))
    .sort((a, b) => a.version - b.version);

  const curPrompt = String(row.prompt || '').trim();
  if (!versions.length) {
    if (!curPrompt) return { versions: [], activeVersion: 1 };
    return {
      versions: [
        {
          version: 1,
          prompt: curPrompt,
          createdAt: Number(row.updatedAt) || 0,
          note: '初始版本',
        },
      ],
      activeVersion: 1,
    };
  }

  const preferred = Number(row.activePromptVersion) || 0;
  const matchedByVer = versions.find((v) => v.version === preferred);
  if (matchedByVer && (!curPrompt || matchedByVer.prompt === curPrompt)) {
    return { versions, activeVersion: matchedByVer.version };
  }
  const matchedByPrompt = curPrompt ? versions.find((v) => v.prompt === curPrompt) : undefined;
  if (matchedByPrompt) {
    return { versions, activeVersion: matchedByPrompt.version };
  }
  return { versions, activeVersion: versions[versions.length - 1].version };
}

/** 懒初始化任务行的 V1 版本及已有旧视频归属，确保历史版本不丢失 */
export function ensureRowPromptVersions(row: FlowRow, initialNote = '初始版本'): number {
  const { versions, activeVersion } = getRowPromptVersions(row);
  if (!versions.length) return 1;

  row.promptVersions = versions;
  const curPrompt = String(row.prompt || '').trim();
  const hasCur = versions.some((v) => v.prompt === curPrompt);
  if (curPrompt && !hasCur) {
    const nextVer = Math.max(...versions.map((v) => v.version)) + 1;
    row.promptVersions.push({
      version: nextVer,
      prompt: curPrompt,
      createdAt: Date.now(),
      note: '改词版本',
    });
    row.activePromptVersion = nextVer;
  } else {
    row.activePromptVersion = activeVersion;
    if (!row.promptVersions[0]?.note && initialNote) {
      row.promptVersions[0].note = initialNote;
    }
  }

  // 把已存在但尚未标记版本的视频关联到 V1（仅在历史版本还只有 1 个时自动补全，避免误归属）
  if (row.promptVersions.length === 1) {
    const v1 = row.promptVersions[0];
    const existingPaths = [
      row.outputPath,
      row.rejectedOutputPath,
      ...(Array.isArray(row.outputPaths) ? row.outputPaths : []),
    ].filter((p): p is string => Boolean(p && String(p).trim()));
    if (existingPaths.length > 0) {
      row.videoPromptVersions ||= {};
      for (const p of existingPaths) {
        const key = normalizePathKey(p);
        if (!row.videoPromptVersions[key]) {
          row.videoPromptVersions[key] = {
            version: v1.version,
            prompt: v1.prompt,
            createdAt: Number(row.updatedAt) || v1.createdAt || Date.now(),
          };
        }
      }
    }
  }

  return row.activePromptVersion || 1;
}

/** 提交一条新描述词：与历史版本不同时自动递增为 V2/V3...，相同则切换到对应版本号 */
export function upsertRowPromptVersion(
  row: FlowRow,
  nextPrompt: string,
  note = '改词版本',
): { version: number; promptChanged: boolean; createdNew: boolean } {
  const clean = String(nextPrompt || '').trim();
  const prevPrompt = String(row.prompt || '').trim();
  ensureRowPromptVersions(row);
  if (!clean) {
    return {
      version: row.activePromptVersion || 1,
      promptChanged: false,
      createdNew: false,
    };
  }

  row.promptVersions ||= [];
  const existing = row.promptVersions.find((v) => v.prompt === clean);
  if (existing) {
    row.activePromptVersion = existing.version;
    row.prompt = existing.prompt;
    return {
      version: existing.version,
      promptChanged: clean !== prevPrompt,
      createdNew: false,
    };
  }

  const maxVer = row.promptVersions.reduce((m, v) => Math.max(m, v.version), 0);
  const nextVer = maxVer + 1;
  row.promptVersions.push({
    version: nextVer,
    prompt: clean,
    createdAt: Date.now(),
    note,
  });
  row.activePromptVersion = nextVer;
  row.prompt = clean;
  return {
    version: nextVer,
    promptChanged: clean !== prevPrompt,
    createdNew: true,
  };
}

/** 切换到指定的历史描述词版本 */
export function selectRowPromptVersion(
  row: FlowRow,
  version: number,
): { entry: PromptVersionEntry; promptChanged: boolean } | null {
  ensureRowPromptVersions(row);
  const target = (row.promptVersions || []).find((v) => v.version === version);
  if (!target) return null;
  const prevPrompt = String(row.prompt || '').trim();
  row.activePromptVersion = target.version;
  row.prompt = target.prompt;
  return {
    entry: target,
    promptChanged: target.prompt !== prevPrompt,
  };
}

/** 记录某个生成好的视频文件对应的描述词版本 */
export function recordVideoPromptVersion(
  row: FlowRow,
  filePath: string,
  version: number,
  prompt: string,
) {
  const key = normalizePathKey(filePath);
  if (!key) return;
  row.videoPromptVersions ||= {};
  row.videoPromptVersions[key] = {
    version: Math.max(1, Math.floor(version || 1)),
    prompt: String(prompt || row.prompt || '').trim(),
    createdAt: Date.now(),
  };
}

/** 当视频文件在硬盘被移动（如移入「已选素材」或「不合格」）时同步迁移版本映射 */
export function migrateVideoPromptPath(row: FlowRow, fromPath: string, toPath: string) {
  if (!row.videoPromptVersions) return;
  const fromKey = normalizePathKey(fromPath);
  const toKey = normalizePathKey(toPath);
  if (!fromKey || !toKey || fromKey === toKey) return;
  const rec = row.videoPromptVersions[fromKey] || row.videoPromptVersions[fromPath];
  if (!rec) return;
  row.videoPromptVersions[toKey] = rec;
  delete row.videoPromptVersions[fromKey];
  if (fromPath !== fromKey) delete row.videoPromptVersions[fromPath];
}

/** 结合视频路径与任务行信息，解析该视频对应的描述词版本（V1/V2/V3）与原文 */
export function resolveVideoPromptRecord(
  row: FlowRow | undefined,
  filePath: string,
): VideoPromptRecord | null {
  if (!row) return null;
  const { versions, activeVersion } = getRowPromptVersions(row);
  const map = row.videoPromptVersions;
  const key = normalizePathKey(filePath);
  if (map) {
    const direct = map[key] || map[filePath];
    if (direct) return direct;
    // 若路径变化（例如归档到子目录或跨目录查找），按文件名兜底匹配（仅当文件名唯一匹配时）
    const targetBase = pathBasename(filePath).toLowerCase();
    if (targetBase) {
      const baseMatches = Object.entries(map).filter(
        ([k]) => pathBasename(k).toLowerCase() === targetBase,
      );
      if (baseMatches.length === 1) return baseMatches[0][1];
    }
  }
  // 兼容旧数据：若尚未建立多版本或只有 V1，所有属于该行的视频归为 V1
  if (versions.length === 1) {
    return { version: versions[0].version, prompt: versions[0].prompt };
  }
  // 若有多个版本但该旧视频没有记录（例如在首次改词前的原始文件），但文件名不是 (1)(2) 副本，大概率是 V1
  if (versions.length > 1) {
    const base = pathBasename(filePath);
    if (!/\(\d+\)\.[^.]+$/i.test(base) && versions[0]) {
      return { version: versions[0].version, prompt: versions[0].prompt };
    }
    const cur = versions.find((v) => v.version === activeVersion);
    if (cur) return { version: cur.version, prompt: cur.prompt };
  }
  return null;
}
