import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { nativeImage } from 'electron';
import type { FlowRow } from './types';

/**
 * 素材查找 / 成片检测 / 图片翻转 / 下载文件归位
 */

export const IMAGE_EXT_RE = /\.(png|jpe?g|webp|bmp)$/i;
const SEGMENT_SUFFIX_RE = /^(.*?)(?:[-_—\s]*片段\s*(\d+))$/;

/** 全盘查找时自动跳过的系统/代码/浏览器缓存目录，保证几万张图在 0.5 秒内扫完 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.pnpm-store', '.Spotlight-V100', '.fseventsd',
  '.Trashes', '.DocumentRevisions-V100', '.TemporaryItems', '.PKInstallSandboxManager',
  '代码', '虚拟机', 'Library', 'Applications', 'System', 'private', 'usr', 'bin', 'sbin', 'opt',
  'hedra0820', 'hedra0820_副本2', 'Cache', 'Code Cache', 'GPUCache', 'Service Worker',
  'ShaderCache', 'GrShaderCache', 'DawnCache', 'blob_storage', '_hedra_flipped',
  'dist', 'dist-electron', 'Recovery', 'Preboot', 'VM', 'Update',
  '$Recycle.Bin', 'System Volume Information', 'Windows', 'ProgramData', 'AppData',
]);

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

/** 仅在用户选定的素材文件夹（及其子文件夹）内搜索图片，不再默认全盘扫描 */
export function getSearchRoots(preferredDir?: string): string[] {
  const roots: string[] = [];
  if (!preferredDir) return roots;
  const trimmed = preferredDir.trim();
  if (trimmed && existsSync(trimmed)) {
    roots.push(trimmed);
  }
  return roots;
}

export function indexImages(preferredDir?: string, limit = 100000): string[] {
  const out: string[] = [];
  const roots = getSearchRoots(preferredDir);
  const visited = new Set<string>();
  // 用倒序入栈保证 preferredDir 和常用目录最先被扫描
  const stack = [...roots].reverse();
  while (stack.length && out.length < limit) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    let entries: import('node:fs').Dirent[] = [];
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (IMAGE_EXT_RE.test(ent.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

interface IndexedImagePool {
  files: string[];
  preferredDir?: string;
  byLowerName: Map<string, string[]>;
  byLowerStem: Map<string, string[]>;
  byZStem: Map<string, string[]>;
}

function buildImagePool(files: string[], preferredDir?: string): IndexedImagePool {
  const byLowerName = new Map<string, string[]>();
  const byLowerStem = new Map<string, string[]>();
  const byZStem = new Map<string, string[]>();
  const push = (map: Map<string, string[]>, k: string, v: string) => {
    if (!k) return;
    const arr = map.get(k);
    if (arr) arr.push(v);
    else map.set(k, [v]);
  };
  for (const f of files) {
    push(byLowerName, basename(f).toLowerCase(), f);
    const st = stemOf(f);
    push(byLowerStem, st.toLowerCase(), f);
    push(byZStem, zKey(st), f);
  }
  return { files, preferredDir: preferredDir?.trim() || undefined, byLowerName, byLowerStem, byZStem };
}

/** 移植自 FlowCue services/ai_toolkit_parser.py → resolve_local_image（支持全盘无文件夹限制快速匹配） */
export function resolveImage(imageName: string, groupName: string, filesOrPool: string[] | IndexedImagePool): string | null {
  const pool = Array.isArray(filesOrPool) ? buildImagePool(filesOrPool) : filesOrPool;
  if (!pool.files.length) return null;
  const clean = basename(String(imageName || '').replace(/\\/g, '/')).trim();
  const { prefix, seg } = parseGroupName(groupName);
  const groupZ = zKey(prefix);
  const prefPrefix = pool.preferredDir ? (pool.preferredDir.endsWith('/') ? pool.preferredDir : `${pool.preferredDir}/`) : '';

  const score = (f: string) => {
    let s = 0;
    if (prefPrefix && (f === pool.preferredDir || f.startsWith(prefPrefix))) s += 200;
    const parentZ = zKey(basename(dirname(f)));
    const stemZ = zKey(stemOf(f));
    if (groupZ) {
      if (parentZ && (groupZ === parentZ || groupZ.startsWith(parentZ) || groupZ.includes(parentZ))) s += 100;
      if (stemZ && (groupZ === stemZ || groupZ.startsWith(stemZ))) s += 50;
    }
    return s;
  };
  const best = (arr: string[]) => {
    if (arr.length === 1) return arr[0];
    return [...arr].sort((a, b) => {
      const diff = score(b) - score(a);
      if (diff !== 0) return diff;
      try {
        const sb = statSync(b);
        const sa = statSync(a);
        return Math.max(sb.mtimeMs, sb.ctimeMs) - Math.max(sa.mtimeMs, sa.ctimeMs);
      } catch {
        return 0;
      }
    })[0];
  };

  if (clean) {
    const lower = clean.toLowerCase();
    const exact = pool.byLowerName.get(lower);
    if (exact && exact.length) return best(exact);
    const cStem = stemOf(clean).toLowerCase();
    const byStem = pool.byLowerStem.get(cStem);
    if (byStem && byStem.length) return best(byStem);
    // 名字必须完全一样（只忽略后缀和大小写），不再做 -/_/空格 的模糊匹配
    return null;
  }

  if (groupZ) {
    const exactZ = pool.byZStem.get(groupZ);
    if (exactZ && exactZ.length) return best(exactZ);
    const byStem = pool.files.find((f) => {
      const sz = zKey(stemOf(f));
      return sz && (groupZ === sz || groupZ.startsWith(sz));
    });
    if (byStem) return byStem;
    if (seg != null) {
      const s1 = String(seg);
      const s2 = s1.padStart(2, '0');
      const candidates = pool.files.filter((f) => {
        const st = stemOf(f);
        return st === s1 || st === s2 || [s1, s2].some((p) => st.startsWith(`${p}_`) || st.startsWith(`${p}-`));
      });
      if (candidates.length) return best(candidates);
    }
  }
  return null;
}

/** 校验单行图片元数据：若原图在磁盘上被同名替换/修改，自动清理过期的翻转缓存并更新 uploadName 与 updatedAt */
export function refreshRowImageMeta(r: FlowRow, forceTimestamp = false): boolean {
  let changed = false;
  if (r.imagePath && existsSync(r.imagePath)) {
    const expectedFlippedName = uploadNameFor(r.imagePath, 'F');
    if (r.flippedPath) {
      if (!existsSync(r.flippedPath) || basename(r.flippedPath) !== expectedFlippedName) {
        r.flippedPath = undefined;
      }
    }
    const nextUpload = r.flippedPath ? basename(r.flippedPath) : uploadNameFor(r.imagePath);
    if (r.uploadName !== nextUpload) {
      r.uploadName = nextUpload;
      changed = true;
    }
  }
  if (r.endImagePath && existsSync(r.endImagePath)) {
    const expectedEndFlippedName = uploadNameFor(r.endImagePath, 'F');
    if (r.endFlippedPath) {
      if (!existsSync(r.endFlippedPath) || basename(r.endFlippedPath) !== expectedEndFlippedName) {
        r.endFlippedPath = undefined;
      }
    }
    const nextEndUpload = r.endFlippedPath ? basename(r.endFlippedPath) : uploadNameFor(r.endImagePath);
    if (r.endUploadName !== nextEndUpload) {
      r.endUploadName = nextEndUpload;
      changed = true;
    }
  } else if (!r.endImageName) {
    if (r.endImagePath || r.endFlippedPath || r.endUploadName) {
      r.endImagePath = undefined;
      r.endFlippedPath = undefined;
      r.endUploadName = undefined;
      changed = true;
    }
  }
  if (changed || (forceTimestamp && ((r.imagePath && existsSync(r.imagePath)) || (r.endImagePath && existsSync(r.endImagePath))))) {
    r.updatedAt = Date.now();
  }
  return changed;
}

/** 批量检查已匹配图片是否在磁盘上被同名替换，若有更新则刷新 uploadName 和 updatedAt */
export function refreshExistingImages(rows: FlowRow[]): number {
  let updated = 0;
  for (const r of rows) {
    if (refreshRowImageMeta(r, false)) updated++;
  }
  return updated;
}

export function findAssets(rows: FlowRow[], materialDir?: string, isImageMode = false) {
  const files = indexImages(materialDir);
  const pool = buildImagePool(files, materialDir);
  let found = 0;
  let missing = 0;
  const stamp = Date.now();
  for (const r of rows) {
    const cleanMainName = String(r.imageName || '').trim();
    const cleanEndName = String(r.endImageName || '').trim();
    const extraNames = Array.isArray(r.extraImageNames)
      ? r.extraImageNames.map((n) => String(n || '').trim()).filter(Boolean)
      : [];
    const noRefImageTask = isImageMode && !cleanMainName && !cleanEndName && extraNames.length === 0;

    let primaryOk = noRefImageTask;
    if (!noRefImageTask) {
      const p = cleanMainName ? resolveImage(cleanMainName, r.groupName, pool) : (isImageMode ? null : resolveImage('', r.groupName, pool));
      if (p) {
        if (r.imagePath !== p) {
          r.flippedPath = undefined;
        }
        r.imagePath = p;
        primaryOk = true;
      } else if (r.imagePath && existsSync(r.imagePath)) {
        primaryOk = true;
      } else {
        r.imagePath = undefined;
        r.flippedPath = undefined;
        r.uploadName = undefined;
      }
    } else {
      r.imagePath = undefined;
      r.flippedPath = undefined;
      r.uploadName = undefined;
    }

    let endOk = true;
    if (cleanEndName) {
      let ep = resolveImage(cleanEndName, r.groupName, pool);
      if (!ep && r.imagePath && existsSync(r.imagePath)) {
        const sibling = join(dirname(r.imagePath), basename(cleanEndName.replace(/\\/g, '/')));
        if (existsSync(sibling)) ep = sibling;
      }
      if (ep) {
        if (r.endImagePath !== ep) {
          r.endFlippedPath = undefined;
        }
        r.endImagePath = ep;
        endOk = true;
      } else if (r.endImagePath && existsSync(r.endImagePath)) {
        endOk = true;
      } else {
        r.endImagePath = undefined;
        r.endFlippedPath = undefined;
        r.endUploadName = undefined;
        endOk = false;
      }
    } else if (r.endImagePath && !existsSync(r.endImagePath)) {
      r.endImagePath = undefined;
      r.endFlippedPath = undefined;
      r.endUploadName = undefined;
    }

    let extrasOk = true;
    if (extraNames.length > 0) {
      const prevPaths = Array.isArray(r.extraImagePaths) ? r.extraImagePaths : [];
      const resolvedExtras: string[] = [];
      for (let idx = 0; idx < extraNames.length; idx++) {
        const ename = extraNames[idx];
        let ep = resolveImage(ename, r.groupName, pool);
        if (!ep && r.imagePath && existsSync(r.imagePath)) {
          const sibling = join(dirname(r.imagePath), basename(ename.replace(/\\/g, '/')));
          if (existsSync(sibling)) ep = sibling;
        }
        if (!ep && prevPaths[idx] && existsSync(prevPaths[idx])) {
          ep = prevPaths[idx];
        }
        if (ep) {
          resolvedExtras.push(ep);
        } else {
          resolvedExtras.push('');
          extrasOk = false;
        }
      }
      r.extraImagePaths = resolvedExtras;
    } else {
      r.extraImagePaths = undefined;
      r.extraUploadNames = undefined;
    }

    if (primaryOk && endOk && extrasOk) {
      if (!noRefImageTask) refreshRowImageMeta(r, true);
      r.updatedAt = stamp;
      found++;
    } else {
      if (primaryOk || (cleanEndName && endOk)) {
        refreshRowImageMeta(r, true);
        r.updatedAt = stamp;
      }
      missing++;
    }
  }
  return { found, missing, indexed: files.length };
}

/** 输出目录里已存在同名视频（且不是空文件）就视为已生成 */
/** 文件夹名使用生成名称中第一个「-」之前的文字（视频与生图完全一致，绝不为同一张图的多版本再建子目录）。 */
export function groupFolderName(groupName: string) {
  const g = String(groupName || '').replace(/\.(mp4|jpe?g|png|webp)$/i, '').trim();
  const i = g.indexOf('-');
  const prefix = (i > 0 ? g.slice(0, i) : g).trim();
  return sanitizeFileName(prefix) || 'video';
}

/** 成片保存位置：保存目录/图片组前缀/图片组名字.mp4 */
export function outputPathFor(outputDir: string, groupName: string) {
  return join(outputDir, groupFolderName(groupName), outputFileName(groupName));
}

/** 生图输出文件名（与视频同一子目录；多张输出平铺在同目录，如 镜01_1.jpg、镜01_2.jpg，不再新建子文件夹） */
export function imageOutputFileName(groupName: string, index1Based = 1, totalCount = 1, ext = '.jpg') {
  const base = sanitizeFileName(String(groupName || '').replace(/\.(mp4|jpe?g|png|webp)$/i, '')) || 'image';
  const cleanExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  return totalCount > 1 || index1Based > 1 ? `${base}_${index1Based}${cleanExt}` : `${base}${cleanExt}`;
}

/** 生图输出完整路径：保存目录/图片组前缀/图片组名字[_N].jpg（与视频分文件夹规则完全一致） */
export function imageOutputPathFor(outputDir: string, groupName: string, index1Based = 1, totalCount = 1, ext = '.jpg') {
  return join(outputDir, groupFolderName(groupName), imageOutputFileName(groupName, index1Based, totalCount, ext));
}

/** 扫描同一子目录下属于该 groupName 的全部已生成图片（兼容单张 组名.jpg 及多张 组名_1.jpg、组名_2.jpg） */
export function findGeneratedImagePaths(outputDir: string, groupName: string): string[] {
  if (!outputDir || !groupName) return [];
  const base = sanitizeFileName(String(groupName || '').replace(/\.(mp4|jpe?g|png|webp)$/i, '')) || 'image';
  const folder = join(outputDir, groupFolderName(groupName));
  if (!existsSync(folder)) return [];
  const lowerBase = base.toLowerCase();
  const found: Array<{ path: string; order: number }> = [];
  try {
    for (const ent of readdirSync(folder, { withFileTypes: true })) {
      if (!ent.isFile() || !IMAGE_EXT_RE.test(ent.name)) continue;
      const e = extname(ent.name);
      const stem = ent.name.slice(0, -e.length);
      const lowerStem = stem.toLowerCase();
      let order = -1;
      if (lowerStem === lowerBase) {
        order = 0;
      } else if (lowerStem.startsWith(`${lowerBase}_`)) {
        const tail = lowerStem.slice(lowerBase.length + 1);
        if (/^\d+$/.test(tail)) order = Number(tail);
      } else if (lowerStem.startsWith(`${lowerBase} (`)) {
        const m = lowerStem.slice(lowerBase.length).match(/^\s*\((\d+)\)$/);
        if (m) order = Number(m[1]);
      }
      if (order >= 0) {
        const full = join(folder, ent.name);
        try {
          if (statSync(full).size > 4 * 1024) {
            found.push({ path: full, order });
          }
        } catch { }
      }
    }
  } catch { }
  found.sort((a, b) => a.order - b.order);
  return found.map((x) => x.path);
}

/** 生图模式：检查该组名是否已有生成的图片 */
export function isGeneratedImage(outputDir: string, groupName: string): string | null {
  const list = findGeneratedImagePaths(outputDir, groupName);
  return list[0] || null;
}

/** 保存目录里已存在同名视频（且不是空文件）就视为已生成；兼容旧版直接放在保存目录根下的视频（自动挪进子文件夹） */
export function isGenerated(outputDir: string, groupName: string) {
  if (!outputDir || !groupName) return null;
  const p = outputPathFor(outputDir, groupName);
  try {
    if (existsSync(p) && statSync(p).size > 10 * 1024) return p;
    // 兼容此前按最后一个连字符生成的文件夹，不移动已有文件。
    const stem = String(groupName).replace(/\.mp4$/i, '').trim();
    const lastDash = stem.lastIndexOf('-');
    const oldFolder = sanitizeFileName((lastDash > 0 ? stem.slice(0, lastDash) : stem).trim()) || 'video';
    const oldPath = join(outputDir, oldFolder, outputFileName(groupName));
    if (existsSync(oldPath) && statSync(oldPath).size > 10 * 1024) return oldPath;
    const legacy = join(outputDir, outputFileName(groupName));
    if (existsSync(legacy) && statSync(legacy).size > 10 * 1024) {
      try {
        mkdirSync(dirname(p), { recursive: true });
        renameSync(legacy, p);
        return p;
      } catch {
        return legacy;
      }
    }
  } catch { }
  return null;
}

/**
 * 启动浏览器前修正 Profile 的下载与权限设置：
 * 1. 关闭「下载前询问每个文件的保存位置」(prompt_for_download = false)，避免弹窗卡住
 * 2. 若原自定义下载目录已不存在，自动清理回退到系统默认下载目录
 * 3. 可选（autoAllowLocalNetwork=true）：预先放行 flow.google.com 的本地网络访问权限，避免弹出「访问此设备上的其他应用和服务」询问框
 */
export function ensureSilentDownloadPrefs(profileRoot: string, autoAllowLocalNetwork = false) {
  try {
    const prefPath = join(profileRoot, 'Default', 'Preferences');
    if (!existsSync(prefPath)) return;
    const pref = JSON.parse(readFileSync(prefPath, 'utf-8'));
    let changed = false;
    if (!pref.download || typeof pref.download !== 'object') {
      pref.download = {};
      changed = true;
    }
    if (pref.download.prompt_for_download !== false) {
      pref.download.prompt_for_download = false;
      changed = true;
    }
    if (pref.download.directory_upgrade !== true) {
      pref.download.directory_upgrade = true;
      changed = true;
    }
    const curDir = pref.download.default_directory;
    if (curDir && typeof curDir === 'string' && !existsSync(curDir)) {
      delete pref.download.default_directory;
      changed = true;
    }
    if (autoAllowLocalNetwork) {
      if (!pref.profile || typeof pref.profile !== 'object') pref.profile = {};
      if (!pref.profile.default_content_setting_values || typeof pref.profile.default_content_setting_values !== 'object') {
        pref.profile.default_content_setting_values = {};
      }
      if (pref.profile.default_content_setting_values.local_network_access !== 1) {
        pref.profile.default_content_setting_values.local_network_access = 1;
        changed = true;
      }
      if (!pref.profile.content_settings || typeof pref.profile.content_settings !== 'object') {
        pref.profile.content_settings = {};
      }
      if (!pref.profile.content_settings.exceptions || typeof pref.profile.content_settings.exceptions !== 'object') {
        pref.profile.content_settings.exceptions = {};
      }
      for (const permKey of ['local_network_access', 'local_network']) {
        if (!pref.profile.content_settings.exceptions[permKey] || typeof pref.profile.content_settings.exceptions[permKey] !== 'object') {
          pref.profile.content_settings.exceptions[permKey] = {};
        }
        const map = pref.profile.content_settings.exceptions[permKey];
        for (const origin of ['https://flow.google.com:443,*', 'https://[*.]google.com:443,*', 'https://labs.google:443,*']) {
          if (!map[origin] || map[origin].setting !== 1) {
            map[origin] = { expiration: '0', last_modified: String(Date.now() * 1000), model: 0, setting: 1 };
            changed = true;
          }
        }
      }
    }
    if (changed) {
      writeFileSync(prefPath, JSON.stringify(pref));
    }
  } catch { }
}

/** 读取浏览器配置的所有可能下载目录（不管浏览器里设置了什么下载位置都能找到） */
export function getProfileDownloadDirs(profileRoot: string, outputDir?: string): string[] {
  const dirs: string[] = [];
  const add = (d?: string) => {
    if (d && typeof d === 'string' && !dirs.includes(d) && existsSync(d)) dirs.push(d);
  };
  try {
    const pref = JSON.parse(readFileSync(join(profileRoot, 'Default', 'Preferences'), 'utf-8'));
    add(pref?.download?.default_directory);
    add(pref?.savefile?.default_directory);
  } catch { }
  try {
    for (const ent of readdirSync(profileRoot, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name.startsWith('Profile ')) {
        try {
          const pref = JSON.parse(readFileSync(join(profileRoot, ent.name, 'Preferences'), 'utf-8'));
          add(pref?.download?.default_directory);
          add(pref?.savefile?.default_directory);
        } catch { }
      }
    }
  } catch { }
  add(join(homedir(), 'Downloads'));
  add(outputDir);
  return dirs.length ? dirs : [join(homedir(), 'Downloads')];
}

/** 读取浏览器配置的默认下载目录 */
export function getProfileDownloadDir(profileRoot: string) {
  return getProfileDownloadDirs(profileRoot)[0];
}

const IGNORED_SCAN_DIRS = new Set(['不合格淘汰', '_旧视频回收站', '_auto_edit', '不合格', 'VK推送批次', '已选素材']);

/** 在所有候选下载目录里找到插件下载完成的视频（兼容浏览器任意自定义下载目录、子目录降级及 (1) 重名） */
export function locateDownloaded(
  downloadDirOrDirs: string | string[],
  downloadPath: string,
  minMtimeMs = 0,
  excludePaths?: ReadonlySet<string>,
): string | null {
  const dirs = Array.isArray(downloadDirOrDirs) ? downloadDirOrDirs : [downloadDirOrDirs];
  const allDirs = [...new Set([...dirs, join(homedir(), 'Downloads')].filter(Boolean))];
  const rel = downloadPath.split('/').filter(Boolean);
  const flat = rel[rel.length - 1];
  const tail = rel.slice(1); // 去掉第一级（HedraFinal/ 或 HedraFlow/）
  const subParts = tail.length >= 2 ? tail.slice(0, -1) : [];

  for (const downloadDir of allDirs) {
    const candidates = [
      ...(tail.length ? [join(downloadDir, ...tail)] : []),
      join(downloadDir, ...rel),
      join(downloadDir, 'Flow', ...rel),
      ...(tail.length ? [join(downloadDir, 'Flow', ...tail)] : []),
      join(downloadDir, flat),
    ];
    for (const c of candidates) {
      if (excludePaths?.has(c)) continue;
      try {
        if (existsSync(c) && !existsSync(`${c}.crdownload`)) {
          const st = statSync(c);
          if (st.size > 0 && (minMtimeMs <= 0 || st.mtimeMs >= minMtimeMs)) return c;
        }
      } catch { }
    }
  }
  // 兜底：在下载目录的对应剧集子目录、Flow/、HedraFlow/ 子目录里按文件名找（含「名字 (1).mp4」）
  return findDownloadedByName(allDirs, flat, subParts, minMtimeMs, excludePaths);
}

/** 按文件名在下载目录（及对应子目录、Flow/、HedraFlow/ 下两层子目录）中查找最新的视频 */
export function findDownloadedByName(
  dirs: string[],
  fileName: string,
  subParts: string[] = [],
  minMtimeMs = 0,
  excludePaths?: ReadonlySet<string>,
): string | null {
  const stem = fileName.replace(/\.mp4$/i, '');
  const baseStem = stem.replace(/\s+\(\d+\)$/, '');
  const hits: string[] = [];
  const defaultDl = join(homedir(), 'Downloads');
  const scan = (dir: string, depth: number) => {
    let ents: import('node:fs').Dirent[] = [];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth > 0 && !IGNORED_SCAN_DIRS.has(e.name)) scan(full, depth - 1);
      } else if (
        e.name === fileName ||
        e.name === `${baseStem}.mp4` ||
        (e.name.startsWith(`${baseStem} (`) && e.name.toLowerCase().endsWith('.mp4'))
      ) {
        if (excludePaths?.has(full)) continue;
        try {
          if (!existsSync(`${full}.crdownload`)) {
            const st = statSync(full);
            if (st.size > 0 && (minMtimeMs <= 0 || st.mtimeMs >= minMtimeMs)) hits.push(full);
          }
        } catch { }
      }
    }
  };
  for (const d of [...new Set(dirs)]) {
    if (subParts.length) scan(join(d, ...subParts), 1);
    scan(join(d, 'Flow'), 2);
    scan(join(d, 'HedraFlow'), 2);
    scan(d, d === defaultDl ? 1 : 2);
  }
  if (!hits.length) return null;
  hits.sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
  });
  return hits[0];
}

/** 检查下载目录（及子目录、Flow/、HedraFlow/ 下两层子目录）中是否有正在下载的临时文件 (.crdownload) */
export function hasActiveCrdownload(downloadDirOrDirs: string | string[]): boolean {
  const dirs = Array.isArray(downloadDirOrDirs) ? downloadDirOrDirs : [downloadDirOrDirs];
  const allDirs = [...new Set([...dirs, join(homedir(), 'Downloads')].filter(Boolean))];
  const defaultDl = join(homedir(), 'Downloads');
  const nowMs = Date.now();
  const checkDir = (dir: string, depth: number): boolean => {
    let ents: import('node:fs').Dirent[] = [];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth > 0 && !IGNORED_SCAN_DIRS.has(e.name) && checkDir(full, depth - 1)) return true;
      } else if (e.name.toLowerCase().endsWith('.crdownload')) {
        try {
          const st = statSync(full);
          if (nowMs - st.mtimeMs < 180_000) return true;
        } catch { }
      }
    }
    return false;
  };
  for (const d of allDirs) {
    if (checkDir(join(d, 'Flow'), 2) || checkDir(join(d, 'HedraFlow'), 2) || checkDir(d, d === defaultDl ? 1 : 2)) return true;
  }
  return false;
}

/** 把下载好的视频移动到输出目录，命名为「图片组名字.mp4」（已存在则覆盖旧的） */
export const OLD_VIDEO_TRASH = '不合格淘汰';

function moveFile(src: string, dst: string) {
  try {
    renameSync(src, dst);
  } catch {
    // 跨磁盘时 rename 会失败，改为复制后删除
    copyFileSync(src, dst);
    try { unlinkSync(src); } catch { }
  }
}


/** 把旧视频挪进「保存目录/_旧视频回收站/」，保持原名；回收站里已有同名的才加 (1)(2)… 避免覆盖，不会彻底删除 */
export function trashOldVideo(file: string, outputDir: string) {
  if (!existsSync(file)) return null;
  const dir = join(outputDir, OLD_VIDEO_TRASH);
  mkdirSync(dir, { recursive: true });
  const ext = extname(file);
  const base = basename(file, ext);
  let dst = join(dir, `${base}${ext}`);
  for (let i = 1; existsSync(dst); i++) dst = join(dir, `${base} (${i})${ext}`);
  moveFile(file, dst);
  return dst;
}

/**
 * 把下载好的视频移动到「保存目录/图片组前缀/图片组名字.mp4」。
 * mode=replace（默认）：已有同名旧视频 → 先挪进回收站，再放新的
 * mode=keep：保留旧视频，新视频依次命名为「名字 (1).mp4」「名字 (2).mp4」…
 */
export function moveToOutput(src: string, outputDir: string, groupName: string, mode: 'replace' | 'keep' = 'replace', targetPath?: string) {
  let dst = targetPath || outputPathFor(outputDir, groupName);
  if (src === dst) return dst;
  if (mode === 'keep' && dirname(src) === dirname(dst) && existsSync(src)) return src;
  mkdirSync(dirname(dst), { recursive: true });
  if (mode === 'replace') {
    // 若此前在快速审核中已将旧视频归档到「已选素材」子目录，重跑覆盖时一并将旧的已选素材移入回收站，避免文件夹内残留新旧两份同名视频
    const selectedCopy = join(dirname(dst), '已选素材', basename(dst));
    if (existsSync(selectedCopy)) {
      trashOldVideo(selectedCopy, outputDir);
    }
  }
  const selectedBaseCopy = join(dirname(dst), '已选素材', basename(dst));
  if (existsSync(dst) || (mode === 'keep' && existsSync(selectedBaseCopy))) {
    if (mode === 'keep') {
      const ext = extname(dst);
      const base = dst.slice(0, -ext.length);
      const baseName = basename(dst, ext);
      let n = 1;
      while (existsSync(`${base} (${n})${ext}`) || existsSync(join(dirname(dst), '已选素材', `${baseName} (${n})${ext}`))) n++;
      dst = `${base} (${n})${ext}`;
    } else if (existsSync(dst)) {
      trashOldVideo(dst, outputDir);
    }
  }
  moveFile(src, dst);
  // 下载目录里留下的空文件夹顺手删掉
  try {
    const srcDir = dirname(src);
    if (/\/(Hedra)?Flow\//.test(srcDir + '/') && !readdirSync(srcDir).filter((n) => !n.startsWith('.')).length) rmSync(srcDir, { recursive: true, force: true });
  } catch { }
  return dst;
}

function stripOuterPairQuotes(input: string): string {
  const s = String(input || '').trim();
  if (s.length < 2) return s;
  const pairs: Array<[string, string]> = [
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
    ['"', '"'],
  ];
  for (const [open, close] of pairs) {
    if (s.startsWith(open) && s.endsWith(close)) {
      const inner = s.slice(open.length, s.length - close.length);
      if (!inner.includes(close)) {
        return inner.trim();
      }
    }
    if (open !== close) {
      if (s.endsWith(close) && !s.includes(open)) return s.slice(0, -close.length).trim();
      if (s.startsWith(open) && !s.includes(close)) return s.slice(open.length).trim();
    }
  }
  return s;
}

/**
 * 从描述词（prompt）中智能提取人物口播/朗读台词（用于与 VideoKit 文案自动剪辑联动配对，与前端 toolkitParser 保持完全一致）：
 * 1. 优先定位末尾真实的台词区块标题（如【唯一英文台词原文】、【口播文案】、【台词原文】），自动剥离内部附带的「英语文案：」等前缀；
 * 2. 其次定位非引号包裹的真实字段标签（如 英语文案：/ 英文文案：/ 口播文案：/ 文案：/ 台词：），自动跳过前文规则说明里引用的“英语文案：”字样，并取最后一处真实台词位；
 * 3. 再次匹配 says/speaks/说道 + 引号台词；
 * 4. 最后对无规则模板的简短描述词做安全兜底。
 */
export function extractSpokenScriptFromPrompt(prompt: string): string {
  const raw = String(prompt || '').trim();
  if (!raw) return '';

  const SUB_LABEL_PREFIX_RE =
    /^\s*(?:(?:唯一)?(?:英文|英语|中文|口播|朗读|视频|本段|当前)?\s*(?:台词原文|文案原文|朗读原文|台词内容|文案内容|朗读内容|英文原文|英语原文|口播文案|口播台词|台词|文案|原文|对白|旁白|口播)|spoken\s*script|english\s*script|dialogue|script)\s*[:：]\s*/i;

  const TRAILING_RULE_BOUNDARY_RE =
    /(?=\r?\n\s*【|【[^】]*(?:镜头|画面|摄影|运镜|场景|动作|人物|面部|情绪|声音|语音|规则|要求|注意|限制|禁止|补充)[^】]*】|\r?\n\s*(?:镜头|画面|摄影|运镜|场景|动作|camera|scene|visuals?)\s*[:：]|$)/i;

  // 1) 优先匹配显式【...台词/文案/原文...】区块标题（排除【台词与口型规则】等说明性标题），取最后一处
  const sectionHeaderRe = /【([^】]{1,28})】/g;
  const validSectionStarts: Array<{ bodyStart: number }> = [];
  let secMatch: RegExpExecArray | null;
  while ((secMatch = sectionHeaderRe.exec(raw)) !== null) {
    const title = secMatch[1].trim();
    const isRuleHeader =
      /(?:规则|要求|规范|说明|注意|限制|控制|优先级|等级|情绪|镜头|画面|同步|发音|声量|语气|禁止|一致)/.test(
        title,
      );
    const isScriptHeader =
      /(?:台词原文|文案原文|朗读原文|英文原文|英语原文|口播文案|口播台词|朗读文案|台词内容|文案内容|唯一[^】]*(?:台词|文案|原文))/.test(
        title,
      ) || /^(?:英文|英语|中文|本段|当前)?(?:台词|文案|口播|旁白|对白|原文)$/.test(title);
    if (isScriptHeader && !isRuleHeader) {
      validSectionStarts.push({ bodyStart: secMatch.index + secMatch[0].length });
    }
  }
  if (validSectionStarts.length > 0) {
    const lastSec = validSectionStarts[validSectionStarts.length - 1];
    const tail = raw.slice(lastSec.bodyStart);
    const segMatch = tail.match(new RegExp(`^[\\s\\S]*?${TRAILING_RULE_BOUNDARY_RE.source}`, 'i'));
    const body = (segMatch ? segMatch[0] : tail).replace(SUB_LABEL_PREFIX_RE, '').trim();
    if (body) return stripOuterPairQuotes(body);
  }

  // 2) 扫描所有「英语文案：/ 英文文案：/ 口播文案：/ 台词：/ 文案：/ Script:」标签，跳过规则说明中加引号引用的“英语文案：”，取最后一处真实标签
  const labelRe =
    /(?:(?:唯一)?(?:英文|英语|中文|口播|朗读|视频|本段|当前)?(?:台词原文|文案原文|朗读原文|台词内容|文案内容|朗读内容|英文原文|英语原文|口播文案|口播台词|台词|文案|对白|旁白|口播)|spoken\s*script|english\s*script|dialogue|script)\s*[:：]/gi;
  const validLabelEnds: number[] = [];
  let lblMatch: RegExpExecArray | null;
  while ((lblMatch = labelRe.exec(raw)) !== null) {
    const idx = lblMatch.index;
    const afterIdx = idx + lblMatch[0].length;
    const beforeSlice = raw.slice(Math.max(0, idx - 6), idx);
    const afterSlice = raw.slice(afterIdx, afterIdx + 24);
    if (/["'“‘「『《（(]\s*$/.test(beforeSlice)) continue;
    if (
      /^\s*(?:[”’」』》）)]|["']\s*(?:后|中|内|里|之后|后面|位置|区域|部分|字段|是|为|即))/.test(
        afterSlice,
      )
    ) {
      continue;
    }
    validLabelEnds.push(afterIdx);
  }
  if (validLabelEnds.length > 0) {
    const lastAfterIdx = validLabelEnds[validLabelEnds.length - 1];
    const tail = raw.slice(lastAfterIdx);
    const segMatch = tail.match(
      /^\s*([^\r\n][\s\S]*?)(?=\r?\n\s*\r?\n|\r?\n\s*(?:镜头|画面|摄影|运镜|场景|动作|camera|scene|visuals?)\s*[:：]|\r?\n\s*【|【[^】]*(?:镜头|画面|摄影|运镜|场景|动作|人物|面部|情绪|声音|语音|规则|要求|注意|限制|禁止|补充)[^】]*】|$)/i,
    );
    const body = (segMatch?.[1] || tail).trim();
    if (body) return stripOuterPairQuotes(body);
  }

  // 3) 英文/中文动词标记 says / speaks / reading / 说道: "..."（取最后一处）
  const verbRe =
    /(?:says?|speaks?|speaking|reads?|reading|utters?|说道|念道|讲道|喊道)\s*(?:aloud|the following|these words)?\s*[:：,]?\s*(?:"([^"\r\n]{3,})"|“([^”]{3,})”|「([^」]{3,})」)/gi;
  let lastVerbQuote = '';
  let vm: RegExpExecArray | null;
  while ((vm = verbRe.exec(raw)) !== null) {
    const q = (vm[1] || vm[2] || vm[3] || '').trim();
    if (q) lastVerbQuote = q;
  }
  if (lastVerbQuote) return lastVerbQuote;

  // 4) 无长篇规则框时的引号台词与纯短句兜底（避免在长篇中文规则提示词里误抓 “Bible Study” 等局部词组）
  const hasLongRuleBlocks = /【[^】]{4,}】/.test(raw) && raw.length > 260;
  if (!hasLongRuleBlocks) {
    const quotes: string[] = [];
    const re = /(?:"([^"\n]{6,}[\s\S]*?)"|“([^”]{6,})”|「([^」]{6,})」)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const candidate = (m[1] || m[2] || m[3] || '').trim();
      if (
        candidate &&
        !/^(?:true|false|16:9|9:16|1080p|720p)$/i.test(candidate) &&
        !/[:：]$/.test(candidate)
      ) {
        quotes.push(candidate);
      }
    }
    if (quotes.length === 1) return quotes[0];
    if (quotes.length > 1) {
      return quotes.sort((a, b) => b.length - a.length)[0];
    }
  }

  if (
    raw.length <= 260 &&
    !/[【】]|(?:镜头|画面|摄影|运镜|机位|景别|参考图|camera|cinematic|4k)/i.test(raw)
  ) {
    return raw;
  }
  return '';
}

/** 用 macOS 自带的 sips 生成水平翻转副本（文件名保持不变，便于插件按图片名匹配） */
/**
 * 生成上传用的「短名字副本」：HF + 8 位哈希 + 原后缀（例如 HF3a9c1e2b.jpg）。
 * Flow 的资源面板会把长名字截断显示，短名字不会被截断，而且同一张图永远是同一个名字、不同图绝不重名。
 * suffix 用来区分翻转图（F）。
 */
/** 内存缓存：按文件 stat 缓存文件内容哈希，既避免重复读盘，又保证同一张图内容不变时上传名永久固定、同名替换新图后必然生成新名字 */
const contentHashCache = new Map<string, string>();

function fileContentHash(src: string): string {
  try {
    const st = statSync(src);
    const statKey = `${src}|${st.size}|${st.mtimeMs}|${st.ctimeMs}|${st.ino}`;
    const cached = contentHashCache.get(statKey);
    if (cached) return cached;
    const buf = readFileSync(src);
    const h = createHash('sha1').update(buf).digest('hex').slice(0, 8);
    if (contentHashCache.size > 5000) contentHashCache.clear();
    contentHashCache.set(statKey, h);
    return h;
  } catch {
    return createHash('sha1').update(src).digest('hex').slice(0, 8);
  }
}

/**
 * 计算某张原图对应的上传短名字（不复制文件）：
 * - 基于图片真实文件内容计算哈希（同一张图无论上传多少次、在哪个文件夹，名字永远固定一致；一旦同名替换了新图，内容变化立即生成新名字）
 * - 自动带上原图末尾编号（如 005.jpg -> HF005_a1b2c3.jpg），方便在浏览器和插件任务列表中直观核对是哪张图
 */
export function uploadNameFor(src: string, suffix = ''): string {
  const hash = fileContentHash(src);
  const stem = stemOf(src);
  const numMatch = stem.match(/(\d{1,4})$/);
  const tag = numMatch ? numMatch[1] : '';
  const ext = (extname(src) || '.jpg').toLowerCase();
  return tag
    ? `HF${tag}_${hash.slice(0, 6)}${suffix}${ext}`
    : `HF${hash}${suffix}${ext}`;
}

export interface MakeUploadCopyOptions {
  /** 是否把大体积 PNG/BMP/WebP 上传副本转为高质量 JPG（仅改临时上传副本，绝不修改原图） */
  compressToJpg?: boolean;
  /** JPG 质量（1~100，默认 92，画质肉眼无损） */
  jpgQuality?: number;
  /** 超过该字节数才压缩（默认 700KB） */
  minBytes?: number;
}

const COMPRESSIBLE_EXT_RE = /^\.(png|bmp|tiff?|webp)$/i;

export function makeUploadCopy(
  src: string,
  workDir: string,
  suffix = '',
  opts?: MakeUploadCopyOptions,
): string {
  const dir = join(workDir, 'upload');
  mkdirSync(dir, { recursive: true });
  const baseName = uploadNameFor(src, suffix);
  const srcExt = (extname(src) || '').toLowerCase();

  if (opts?.compressToJpg && COMPRESSIBLE_EXT_RE.test(srcExt)) {
    const minBytes = opts.minBytes ?? 700 * 1024;
    const quality = Math.max(70, Math.min(98, Math.floor(opts.jpgQuality ?? 92)));
    let origSize = 0;
    try { origSize = statSync(src).size; } catch {}
    if (origSize >= minBytes) {
      const jpgName = baseName.replace(/\.[^.]+$/, '.jpg');
      const dstJpg = join(dir, jpgName);
      let hasCached = existsSync(dstJpg);
      if (hasCached) {
        try {
          const cachedSize = statSync(dstJpg).size;
          hasCached = cachedSize > 0 && cachedSize < origSize * 0.75;
        } catch {
          hasCached = false;
        }
      }
      if (hasCached) return dstJpg;

      // 优先使用 Electron 内置 nativeImage（跨平台、~25ms 极速），兜底 macOS sips
      let converted = false;
      try {
        const img = nativeImage.createFromPath(src);
        if (!img.isEmpty()) {
          const jpgBuf = img.toJPEG(quality);
          if (jpgBuf && jpgBuf.length > 0 && jpgBuf.length < origSize * 0.75) {
            writeFileSync(dstJpg, jpgBuf);
            converted = true;
          }
        }
      } catch {}
      if (!converted && process.platform === 'darwin') {
        try {
          execFileSync(
            '/usr/bin/sips',
            ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), src, '--out', dstJpg],
            { timeout: 15_000, stdio: 'ignore' },
          );
          const jpgSize = existsSync(dstJpg) ? statSync(dstJpg).size : 0;
          if (jpgSize > 0 && jpgSize < origSize * 0.75) {
            converted = true;
          } else if (existsSync(dstJpg)) {
            try { unlinkSync(dstJpg); } catch {}
          }
        } catch {
          if (existsSync(dstJpg)) {
            try { unlinkSync(dstJpg); } catch {}
          }
        }
      }
      if (converted) return dstJpg;
    }
  }

  const dst = join(dir, baseName);
  let needCopy = !existsSync(dst);
  if (!needCopy) {
    try { needCopy = statSync(dst).size <= 0; } catch { needCopy = true; }
  }
  if (needCopy) copyFileSync(src, dst);
  return dst;
}

/**
 * 生成水平翻转副本（短名字 HFxxxxxxxxF.jpg，与原图名字不同，避免面板里重名）。
 * 优先使用 Electron 内置 nativeImage 做跨平台像素水平翻转（Windows / macOS / Linux 通用）；
 * 若遇到 nativeImage 无法解码的格式，macOS 自动回退 /usr/bin/sips。
 */
export function flipImage(src: string, workDir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let dst: string;
    try {
      const plain = makeUploadCopy(src, workDir);
      dst = plain.replace(/(\.[^.]+)$/, 'F$1');
    } catch (e) {
      reject(e);
      return;
    }

    // 1. 跨平台快速路径：Electron nativeImage 原生 BGRA 位图水平翻转
    try {
      const img = nativeImage.createFromPath(src);
      if (!img.isEmpty()) {
        const { width, height } = img.getSize();
        const bitmap = img.toBitmap();
        if (width > 0 && height > 0 && bitmap.length >= width * height * 4) {
          const rowBytes = width * 4;
          const flipped = Buffer.allocUnsafe(width * height * 4);
          for (let y = 0; y < height; y++) {
            const rowStart = y * rowBytes;
            for (let x = 0; x < width; x++) {
              const srcOff = rowStart + x * 4;
              const dstOff = rowStart + (width - 1 - x) * 4;
              flipped[dstOff] = bitmap[srcOff];
              flipped[dstOff + 1] = bitmap[srcOff + 1];
              flipped[dstOff + 2] = bitmap[srcOff + 2];
              flipped[dstOff + 3] = bitmap[srcOff + 3];
            }
          }
          const outImg = nativeImage.createFromBitmap(flipped, { width, height });
          const outExt = extname(dst).toLowerCase();
          const outBuf = outExt === '.png' ? outImg.toPNG() : outImg.toJPEG(95);
          if (outBuf && outBuf.length > 0) {
            writeFileSync(dst, outBuf);
            resolve(dst);
            return;
          }
        }
      }
    } catch {}

    // 2. macOS 兜底（处理 HEIC / AVIF 等 nativeImage 可能不支持的格式）
    if (process.platform === 'darwin') {
      try {
        copyFileSync(src, dst);
      } catch (e) {
        reject(e);
        return;
      }
      execFile('/usr/bin/sips', ['-f', 'horizontal', dst], { timeout: 30000 }, (err) => {
        if (err) reject(err);
        else resolve(dst);
      });
      return;
    }

    reject(new Error('读取或翻转图片失败，不支持该图片格式'));
  });
}
