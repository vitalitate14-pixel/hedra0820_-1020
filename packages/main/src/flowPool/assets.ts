import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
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
  if (!r.imagePath || !existsSync(r.imagePath)) return false;
  const expectedFlippedName = uploadNameFor(r.imagePath, 'F');
  if (r.flippedPath) {
    if (!existsSync(r.flippedPath) || basename(r.flippedPath) !== expectedFlippedName) {
      r.flippedPath = undefined;
    }
  }
  const nextUpload = r.flippedPath ? basename(r.flippedPath) : uploadNameFor(r.imagePath);
  const changed = r.uploadName !== nextUpload;
  if (changed || forceTimestamp) {
    r.uploadName = nextUpload;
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

export function findAssets(rows: FlowRow[], materialDir?: string) {
  const files = indexImages(materialDir);
  const pool = buildImagePool(files, materialDir);
  let found = 0;
  let missing = 0;
  const stamp = Date.now();
  for (const r of rows) {
    const p = resolveImage(r.imageName, r.groupName, pool);
    if (p) {
      if (r.imagePath !== p) {
        r.flippedPath = undefined;
      }
      r.imagePath = p;
      refreshRowImageMeta(r, true);
      r.updatedAt = stamp;
      found++;
    } else if (r.imagePath && existsSync(r.imagePath)) {
      // 保留之前已经匹配成功的路径，但重新校验磁盘文件变化并强制刷新缩略图版本
      refreshRowImageMeta(r, true);
      r.updatedAt = stamp;
      found++;
    } else {
      r.imagePath = undefined;
      r.flippedPath = undefined;
      missing++;
    }
  }
  return { found, missing, indexed: files.length };
}

/** 输出目录里已存在同名视频（且不是空文件）就视为已生成 */
/** 文件夹名：图片组名字里最后一个「-」之前的文字（如「xxx男-片段1」→「xxx男」），没有「-」就用整个名字 */
export function groupFolderName(groupName: string) {
  const g = String(groupName || '').replace(/\.mp4$/i, '').trim();
  const i = g.lastIndexOf('-');
  const prefix = (i > 0 ? g.slice(0, i) : g).trim();
  return sanitizeFileName(prefix) || 'video';
}

/** 成片保存位置：保存目录/图片组前缀/图片组名字.mp4 */
export function outputPathFor(outputDir: string, groupName: string) {
  return join(outputDir, groupFolderName(groupName), outputFileName(groupName));
}

/** 保存目录里已存在同名视频（且不是空文件）就视为已生成；兼容旧版直接放在保存目录根下的视频（自动挪进子文件夹） */
export function isGenerated(outputDir: string, groupName: string) {
  if (!outputDir || !groupName) return null;
  const p = outputPathFor(outputDir, groupName);
  try {
    if (existsSync(p) && statSync(p).size > 10 * 1024) return p;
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

/** 在所有候选下载目录里找到插件下载完成的视频（兼容浏览器任意自定义下载目录、子目录降级及 (1) 重名） */
export function locateDownloaded(downloadDirOrDirs: string | string[], downloadPath: string): string | null {
  const dirs = Array.isArray(downloadDirOrDirs) ? downloadDirOrDirs : [downloadDirOrDirs];
  const allDirs = [...new Set([...dirs, join(homedir(), 'Downloads')].filter(Boolean))];
  const rel = downloadPath.split('/').filter(Boolean);
  const flat = rel[rel.length - 1];
  const tail = rel.slice(1); // 去掉第一级（插件会自己加 Flow/ 前缀）

  for (const downloadDir of allDirs) {
    const candidates = [
      join(downloadDir, ...rel),
      join(downloadDir, 'Flow', ...rel),
      join(downloadDir, 'Flow', ...tail),
      join(downloadDir, flat),
    ];
    for (const c of candidates) {
      try {
        if (existsSync(c) && statSync(c).size > 0 && !existsSync(`${c}.crdownload`)) return c;
      } catch { }
    }
  }
  // 兜底：在下载目录的 Flow/、HedraFlow/ 子目录里按文件名找（含「名字 (1).mp4」）
  return findDownloadedByName(allDirs, flat);
}

/** 按文件名在下载目录（及 Flow/、HedraFlow/ 下两层子目录）中查找最新的视频 */
export function findDownloadedByName(dirs: string[], fileName: string): string | null {
  const stem = fileName.replace(/\.mp4$/i, '');
  const hits: string[] = [];
  const scan = (dir: string, depth: number) => {
    let ents: import('node:fs').Dirent[] = [];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth > 0) scan(full, depth - 1);
      } else if (e.name === fileName || (e.name.startsWith(`${stem} (`) && e.name.toLowerCase().endsWith('.mp4'))) {
        try {
          if (statSync(full).size > 0 && !existsSync(`${full}.crdownload`)) hits.push(full);
        } catch { }
      }
    }
  };
  for (const d of [...new Set(dirs)]) {
    scan(join(d, 'Flow'), 2);
    scan(join(d, 'HedraFlow'), 2);
    scan(d, 0);
  }
  if (!hits.length) return null;
  hits.sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
  });
  return hits[0];
}

/** 检查下载目录（及 Flow/、HedraFlow/ 下两层子目录）中是否有正在下载的临时文件 (.crdownload) */
export function hasActiveCrdownload(downloadDirOrDirs: string | string[]): boolean {
  const dirs = Array.isArray(downloadDirOrDirs) ? downloadDirOrDirs : [downloadDirOrDirs];
  const allDirs = [...new Set([...dirs, join(homedir(), 'Downloads')].filter(Boolean))];
  const nowMs = Date.now();
  const checkDir = (dir: string, depth: number): boolean => {
    let ents: import('node:fs').Dirent[] = [];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of ents) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth > 0 && checkDir(full, depth - 1)) return true;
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
    if (checkDir(join(d, 'Flow'), 2) || checkDir(join(d, 'HedraFlow'), 2) || checkDir(d, 0)) return true;
  }
  return false;
}

/** 把下载好的视频移动到输出目录，命名为「图片组名字.mp4」（已存在则覆盖旧的） */
export const OLD_VIDEO_TRASH = '_旧视频回收站';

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
export function moveToOutput(src: string, outputDir: string, groupName: string, mode: 'replace' | 'keep' = 'replace') {
  let dst = outputPathFor(outputDir, groupName);
  mkdirSync(dirname(dst), { recursive: true });
  if (existsSync(dst)) {
    if (mode === 'keep') {
      const ext = extname(dst);
      const base = dst.slice(0, -ext.length);
      let n = 1;
      while (existsSync(`${base} (${n})${ext}`)) n++;
      dst = `${base} (${n})${ext}`;
    } else {
      try { trashOldVideo(dst, outputDir); } catch { try { unlinkSync(dst); } catch { } }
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

export function makeUploadCopy(src: string, workDir: string, suffix = ''): string {
  const dir = join(workDir, 'upload');
  mkdirSync(dir, { recursive: true });
  const dst = join(dir, uploadNameFor(src, suffix));
  let needCopy = !existsSync(dst);
  if (!needCopy) {
    try { needCopy = statSync(dst).size <= 0; } catch { needCopy = true; }
  }
  if (needCopy) copyFileSync(src, dst);
  return dst;
}

/** 用 macOS 自带的 sips 生成水平翻转副本（短名字 HFxxxxxxxxF.jpg，与原图名字不同，避免面板里重名） */
export function flipImage(src: string, workDir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'darwin') {
      reject(new Error('图片翻转目前只支持 macOS'));
      return;
    }
    let dst: string;
    try {
      const plain = makeUploadCopy(src, workDir);
      dst = plain.replace(/(\.[^.]+)$/, 'F$1');
      copyFileSync(src, dst);
    } catch (e) {
      reject(e);
      return;
    }
    execFile('/usr/bin/sips', ['-f', 'horizontal', dst], { timeout: 30000 }, (err) => {
      if (err) reject(err);
      else resolve(dst);
    });
  });
}
