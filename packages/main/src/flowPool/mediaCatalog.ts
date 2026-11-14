import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { FlowRow } from './types';

export type MediaReviewStatus = 'pass' | 'usable' | 'reject';
export const excludedMediaDirs = new Set(['_旧视频回收站', '不合格淘汰', '_auto_edit', '_autoedit', 'backup_clips', '不合格', '已排除素材', '已废除素材']);
export function mediaKey(path: string): string {
  return basename(path).replace(/\.(mp4|mov|mkv|webm|avi|m4v)$/i, '').replace(/(?:\s+[(（]\d+[)）]|[_-]v\d+|[_-]副本\d*)+$/gi, '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}
export function scanMediaCatalog(roots: string[], rows: FlowRow[]) {
  const byKey = new Map<string, FlowRow[]>();
  for (const row of rows) {
    const key = mediaKey(row.groupName);
    byKey.set(key, [...(byKey.get(key) || []), row]);
  }
  const videos: Array<{ path: string; rowIds: string[]; mtimeMs: number; size: number }> = [];
  const reviews: Array<{ path: string; mtimeMs: number }> = [];
  const visited = new Set<string>();
  const walk = (dir: string) => {
    const absolute = resolve(dir);
    if (absolute.split(/[/\\]/).some((part) => excludedMediaDirs.has(part))) return;
    if (visited.has(absolute)) return;
    visited.add(absolute);
    let entries: import('node:fs').Dirent[];
    try { entries = readdirSync(absolute, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const path = join(absolute, entry.name);
      if (entry.isDirectory()) {
        if (!excludedMediaDirs.has(entry.name)) walk(path);
      } else if (entry.isFile()) {
        try {
          const st = statSync(path);
          if (entry.name === 'review.json') reviews.push({ path, mtimeMs: st.mtimeMs });
          else if (/\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(entry.name) && st.size > 0) {
            const matches = byKey.get(mediaKey(entry.name)) || [];
            if (matches.length) videos.push({ path, rowIds: matches.map((r) => r.id), mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch { }
      }
    }
  };
  for (const root of roots.filter(Boolean)) walk(root);
  const statuses: Record<string, MediaReviewStatus> = {};
  for (const review of reviews.sort((a,b) => a.mtimeMs - b.mtimeMs)) {
    try {
      const saved = JSON.parse(readFileSync(review.path, 'utf8')).statuses || {};
      for (const [path, value] of Object.entries(saved)) if (value === 'pass' || value === 'usable' || value === 'reject') statuses[path] = value;
    } catch { }
  }
  // 仅在旧路径已经不存在、且完整版本名唯一时恢复移动过的审核记录。
  for (const video of videos) {
    if (statuses[video.path]) continue;
    const name = basename(video.path).normalize('NFC');
    const current = videos.filter((v) => basename(v.path).normalize('NFC') === name);
    const old = Object.keys(statuses).filter((p) => !existsSync(p) && basename(p).normalize('NFC') === name);
    if (current.length === 1 && old.length === 1) statuses[video.path] = statuses[old[0]];
  }
  return { videos, statuses };
}
