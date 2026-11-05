import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import type { FlowRow } from './types';

/**
 * 素材查找 / 成片检测 / 图片翻转 / 下载文件归位
 */

export const IMAGE_EXT_RE = /\.(png|jpe?g|webp|bmp)$/i;
const SEGMENT_SUFFIX_RE = /^(.*?)(?:[-_—\s]*片段\s*(\d+))$/;

/** 与插件 background.js 的 handleDownload 文件名清理规则保持一致 */
export function sanitizeFileName(name: string) {
  return String(name || '')
    .replace(/[\\/]/g, '_')
    .replace(/[<>:"|?*\r\n\t]/g, '_')
    .replace(/\.+$/, '')
    .trim();
}

export function outputFileName(groupName: string) {
  const base = sanitizeFileName(groupName.replace(/\.mp4$/i, ''));
  return `${base || 'video'}.mp4`;
}

function zKey(s: string) {
  return String(s || '').trim().replace(/[-_\s]+/g, 'z').toLowerCase();
}

function stemOf(p: string) {
  const b = basename(p);
  const e = extname(b);
  return e ? b.slice(0, -e.length) : b;
}

function parseGroupName(g: string): { prefix: string; seg: number | null } {
  const s = String(g || '').trim();
  const m = s.match(SEGMENT_SUFFIX_RE);
  if (m) return { prefix: (m[1] || '').trim().replace(/[-_—\s]+$/, '') || s, seg: Number(m[2]) };
  return { prefix: s, seg: null };
}

export function indexImages(dir: string, limit = 50000): string[] {
  const out: string[] = [];
  if (!dir || !existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length && out.length < limit) {
    const cur = stack.pop()!;
    let entries: import('node:fs').Dirent[] = [];
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === '_hedra_flipped') continue;
        stack.push(full);
      } else if (IMAGE_EXT_RE.test(ent.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

/** 移植自 FlowCue services/ai_toolkit_parser.py → resolve_local_image */
export function resolveImage(imageName: string, groupName: string, files: string[]): string | null {
  if (!files.length) return null;
  const clean = basename(String(imageName || '').replace(/\\/g, '/')).trim();
  const { prefix, seg } = parseGroupName(groupName);
  const groupZ = zKey(prefix);

  const score = (f: string) => {
    let s = 0;
    const parentZ = zKey(basename(dirname(f)));
    const stemZ = zKey(stemOf(f));
    if (groupZ) {
      if (parentZ && (groupZ === parentZ || groupZ.startsWith(parentZ) || groupZ.includes(parentZ))) s += 100;
      if (stemZ && (groupZ === stemZ || groupZ.startsWith(stemZ))) s += 50;
    }
    return s;
  };
  const best = (arr: string[]) => arr.sort((a, b) => score(b) - score(a))[0];

  if (clean) {
    const lower = clean.toLowerCase();
    const exact = files.filter((f) => basename(f).toLowerCase() === lower);
    if (exact.length) return best(exact);
    const cStem = stemOf(clean).toLowerCase();
    const cStemZ = zKey(stemOf(clean));
    const stemMatches = files.filter((f) => stemOf(f).toLowerCase() === cStem || zKey(stemOf(f)) === cStemZ);
    if (stemMatches.length) return best(stemMatches);
    return null;
  }

  if (groupZ) {
    const byStem = files.find((f) => {
      const sz = zKey(stemOf(f));
      return sz && (groupZ === sz || groupZ.startsWith(sz));
    });
    if (byStem) return byStem;
    if (seg != null) {
      const s1 = String(seg);
      const s2 = s1.padStart(2, '0');
      const m = files.find((f) => {
        if (score(f) < 100) return false;
        const st = stemOf(f);
        return st === s1 || st === s2 || [s1, s2].some((p) => st.startsWith(`${p}_`) || st.startsWith(`${p}-`));
      });
      if (m) return m;
    }
  }
  return null;
}

export function findAssets(rows: FlowRow[], materialDir: string) {
  const files = indexImages(materialDir);
  let found = 0;
  let missing = 0;
  for (const r of rows) {
    const p = resolveImage(r.imageName, r.groupName, files);
    if (p) {
      r.imagePath = p;
      found++;
    } else {
      r.imagePath = undefined;
      missing++;
    }
  }
  return { found, missing, indexed: files.length };
}

/** 输出目录里已存在同名视频（且不是空文件）就视为已生成 */
export function isGenerated(outputDir: string, groupName: string) {
  if (!outputDir || !groupName) return null;
  const p = join(outputDir, outputFileName(groupName));
  try {
    if (existsSync(p) && statSync(p).size > 10 * 1024) return p;
  } catch { }
  return null;
}

/** 读取浏览器配置的默认下载目录 */
export function getProfileDownloadDir(profileRoot: string) {
  try {
    const pref = JSON.parse(readFileSync(join(profileRoot, 'Default', 'Preferences'), 'utf-8'));
    const d = pref?.download?.default_directory;
    if (d && typeof d === 'string' && existsSync(d)) return d;
  } catch { }
  return join(homedir(), 'Downloads');
}

/** 在下载目录里找到插件下载完成的视频（兼容子目录失败降级为单层文件名、以及 (1) 重名） */
export function locateDownloaded(downloadDir: string, downloadPath: string): string | null {
  const rel = downloadPath.split('/').filter(Boolean);
  const flat = rel[rel.length - 1];
  const candidates = [join(downloadDir, ...rel), join(downloadDir, flat)];
  for (const c of candidates) {
    try {
      if (existsSync(c) && statSync(c).size > 0 && !existsSync(`${c}.crdownload`)) return c;
    } catch { }
  }
  // 重名时 Chrome 会改成「名字 (1).mp4」
  const stem = flat.replace(/\.mp4$/i, '');
  for (const dir of [join(downloadDir, ...rel.slice(0, -1)), downloadDir]) {
    try {
      const hit = readdirSync(dir)
        .filter((n) => n.startsWith(`${stem} (`) && n.toLowerCase().endsWith('.mp4'))
        .map((n) => join(dir, n))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
      if (hit) return hit;
    } catch { }
  }
  return null;
}

/** 把下载好的视频移动到输出目录，命名为「图片组名字.mp4」（已存在则覆盖旧的） */
export function moveToOutput(src: string, outputDir: string, groupName: string) {
  mkdirSync(outputDir, { recursive: true });
  const dst = join(outputDir, outputFileName(groupName));
  if (existsSync(dst)) {
    try { unlinkSync(dst); } catch { }
  }
  try {
    renameSync(src, dst);
  } catch {
    // 跨磁盘时 rename 会失败，改为复制后删除
    copyFileSync(src, dst);
    try { unlinkSync(src); } catch { }
  }
  return dst;
}

/** 用 macOS 自带的 sips 生成水平翻转副本（文件名保持不变，便于插件按图片名匹配） */
export function flipImage(src: string, workDir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'darwin') {
      reject(new Error('图片翻转目前只支持 macOS'));
      return;
    }
    const outDir = join(workDir, 'flipped', Date.now().toString(36));
    mkdirSync(outDir, { recursive: true });
    const dst = join(outDir, basename(src));
    copyFileSync(src, dst);
    execFile('/usr/bin/sips', ['-f', 'horizontal', dst], { timeout: 30000 }, (err) => {
      if (err) reject(err);
      else resolve(dst);
    });
  });
}
