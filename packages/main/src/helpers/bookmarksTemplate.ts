import { app, dialog } from 'electron';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  copyFileSync,
  readdirSync,
} from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { lowDb } from '@main/lowdb';
import { merge } from 'lodash';

export type ChromeBookmarks = {
  version: number;
  roots: {
    bookmark_bar: { name: string; type: 'folder'; children: any[] };
    other: { name: string; type: 'folder'; children: any[] };
    synced: { name: string; type: 'folder'; children: any[] };
  };
};

// ---------- 基础路径 ----------
export function ensureBaseDataPath(): string {
  const saved = lowDb.get('baseDataPath').value() as string | undefined;
  const def = join(app.getPath('userData'), 'hedra-data');
  const base = (saved && saved.trim()) || def;
  mkdirSync(base, { recursive: true });
  // 只创建容器目录，不创建账号目录
  for (const sub of ['Profiles', 'UserData', 'ChromeProfiles', 'BookmarksTemplate']) {
    mkdirSync(join(base, sub), { recursive: true });
  }
  if (!saved) lowDb.set('baseDataPath', base).write();
  return base;
}

export function setBaseDataPath(p: string) {
  if (!p) throw new Error('路径为空');
  mkdirSync(p, { recursive: true });
  for (const sub of ['Profiles', 'UserData', 'ChromeProfiles', 'BookmarksTemplate']) {
    mkdirSync(join(p, sub), { recursive: true });
  }
  lowDb.set('baseDataPath', p).write();
  return p;
}

export function pickBaseDataPathDialog(): string | undefined {
  const ret = dialog.showOpenDialogSync({
    title: '选择基础数据存储路径',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (!ret || !ret[0]) return;
  setBaseDataPath(ret[0]);
  return ret[0];
}

export function getProfilesRoot() {
  return join(ensureBaseDataPath(), 'Profiles');
}
export function getTemplateDir() {
  return join(ensureBaseDataPath(), 'BookmarksTemplate');
}
export function getTemplateFile() {
  return join(getTemplateDir(), 'Bookmarks');
}

// ---------- 模板书签 ----------
export function readTemplate(): { where: string; data: ChromeBookmarks } {
  const file = getTemplateFile();
  if (!existsSync(file)) {
    const data: ChromeBookmarks = {
      version: 1,
      roots: {
        bookmark_bar: { name: '书签栏', type: 'folder', children: [] },
        other: { name: '其他书签', type: 'folder', children: [] },
        synced: { name: '移动设备的书签', type: 'folder', children: [] },
      },
    };
    return { where: file, data };
  }
  const raw = readFileSync(file, 'utf-8');
  const data = JSON.parse(raw) as ChromeBookmarks;
  return { where: file, data };
}

export function saveTemplate(entries: Array<{ name: string; url: string }>) {
  const file = getTemplateFile();
  mkdirSync(dirname(file), { recursive: true });
  const children = entries.map((e, i) => ({
    type: 'url',
    name: e.name,
    url: e.url,
    id: String(100 + i),
  }));
  const data: ChromeBookmarks = {
    version: 1,
    roots: {
      bookmark_bar: { name: '书签栏', type: 'folder', children },
      other: { name: '其他书签', type: 'folder', children: [] },
      synced: { name: '移动设备的书签', type: 'folder', children: [] },
    },
  };
  writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
  return { where: file, count: children.length };
}

export function importTemplateInteractive() {
  const ret = dialog.showOpenDialogSync({
    title: '选择浏览器导出的书签文件（HTML 或 Chrome JSON）',
    filters: [
      { name: 'Bookmarks', extensions: ['html', 'htm', 'json'] },
      { name: 'All', extensions: ['*'] },
    ],
    properties: ['openFile'],
  });
  if (!ret || !ret[0]) return { ok: false, error: 'canceled' };

  const file = ret[0];
  const ext = basename(file).split('.').pop()?.toLowerCase();
  const raw = readFileSync(file, 'utf-8');

  let pairs: Array<{ name: string; url: string }> = [];
  try {
    if (ext === 'json') {
      const j = JSON.parse(raw);
      const walk = (node: any) => {
        if (!node) return;
        if (Array.isArray(node)) node.forEach(walk);
        else if (node.type === 'url' && node.url)
          pairs.push({ name: String(node.name || ''), url: String(node.url) });
        else if (node.children) node.children.forEach(walk);
        else if (node.roots) walk(node.roots);
        else Object.values(node).forEach(walk);
      };
      walk(j);
    } else {
      const re = /<a\s+[^>]*href\s*=\s*["']([^"']+)["'][^>]*>(.*?)<\/a>/gi;
      let m: RegExpExecArray | null;
      while ((m = re.exec(raw))) {
        const url = m[1];
        const name = m[2].replace(/<[^>]+>/g, '').trim();
        if (url) pairs.push({ name: name || url, url });
      }
    }
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }

  const uniq = dedupPairs(pairs);
  const { where } = saveTemplate(uniq);
  return { ok: true, where, count: uniq.length };
}

function dedupPairs(arr: Array<{ name: string; url: string }>) {
  const seen = new Set<string>();
  const out: Array<{ name: string; url: string }> = [];
  for (const it of arr) {
    const key = `${(it.name || '').trim()}::${(it.url || '').trim()}`;
    if (it.name && it.url && !seen.has(key)) {
      seen.add(key);
      out.push({ name: it.name.trim(), url: it.url.trim() });
    }
  }
  return out;
}

// ---------- Profile 目录 ----------
export function sanitizeForFolder(email: string) {
  return email.replace(/[^a-zA-Z0-9._-]+/g, '_');
}

/** 根容器集合：仅目录级，绝不创建账号目录 */
function candidateRoots(): string[] {
  const base = ensureBaseDataPath();
  return [
    join(base, 'Profiles'),
    join(base, 'UserData'),
    join(base, 'ChromeProfiles'),
    base, // 有些项目直接把 <email> 放在 base 的下一层
  ];
}

/** 稳定命名（仅此处创建账号目录） */
export function getStableProfilePath(email: string) {
  return join(getProfilesRoot(), sanitizeForFolder(email));
}

const candidateChildrenCache = new Map<string, { expiresAt: number; children: string[] }>();
const candidateProfileCache = new Map<string, { expiresAt: number; profiles: string[] }>();

function getCandidateChildren(root: string): string[] {
  const now = Date.now();
  const cached = candidateChildrenCache.get(root);
  if (cached && cached.expiresAt > now) return cached.children;

  let children: string[] = [];
  try {
    children = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch { }
  candidateChildrenCache.set(root, { expiresAt: now + 5000, children });
  return children;
}

/** 仅返回**已经存在**的账号目录（扫描各容器的一层子目录） */
export function candidateProfileDirs(email: string): string[] {
  const cacheKey = email.trim().toLowerCase();
  const now = Date.now();
  const cached = candidateProfileCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.profiles.slice();

  const roots = candidateRoots();
  const set = new Set<string>();
  const parts = Array.from(new Set(email.split(/[@.]/).filter(Boolean)));

  const maybeAdd = (p: string) => {
    if (existsSync(p)) set.add(p);
  };

  for (const root of roots) {
    // 常见命名变体 —— 只有存在才纳入
    const variants = new Set<string>([
      sanitizeForFolder(email),
      email,
      email.toLowerCase(),
      email.replace(/[@]/g, '_at_'),
      email.replace(/[.@]/g, '_'),
      email.replace(/[^a-zA-Z0-9._-]+/g, ''),
    ]);
    for (const name of variants) maybeAdd(join(root, name));

    // 模糊扫描现有目录
    for (const d of getCandidateChildren(root)) {
      const ok = parts.slice(0, 2).every((p) => d.toLowerCase().includes(p.toLowerCase()));
      if (ok) maybeAdd(join(root, d));
    }
  }
  const profiles = Array.from(set);
  candidateProfileCache.set(cacheKey, { expiresAt: now + 2000, profiles });
  return profiles.slice();
}

export function hasSeededProfileByEmail(email: string) {
  for (const root of candidateProfileDirs(email)) {
    const def = join(root, 'Default');
    if (existsSync(join(def, 'Preferences')) || existsSync(join(def, 'Bookmarks'))) return true;
  }
  return false;
}

/* 把模板书签写到某个 Default 目录；overwrite=true 时备份后覆盖 */
export function writeTemplateBookmarks(defaultDir: string, overwrite = false) {
  const dst = join(defaultDir, 'Bookmarks');
  if (existsSync(dst) && !overwrite) return { wrote: false };
  const tmpl = readTemplate();
  if (existsSync(dst) && overwrite) {
    const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    copyFileSync(dst, dst + `.bak.${ts}`);
  }
  writeFileSync(dst, JSON.stringify(tmpl.data, null, 2), 'utf-8');
  modifyPreferences(defaultDir);
  return { wrote: true };
}

/* 不覆盖写入模板书签 */
export function maybeInjectTemplateBookmarks(defaultDir: string) {
  return writeTemplateBookmarks(defaultDir, false);
}

/** ✅ 仅创建“稳定目录”（Profiles），不在其它容器批量新建 */
export function ensureSeedProfileForEmail(email: string, opts?: { forceBookmarks?: boolean }) {
  const force = !!opts?.forceBookmarks;

  // 1) 优先复用“已存在”的任意候选目录
  const existing = candidateProfileDirs(email);
  for (const root of existing) {
    const def = join(root, 'Default');
    if (existsSync(def)) {
      if (force) writeTemplateBookmarks(def, true);
      return root;
    }
  }

  // 2) 否则只在“稳定目录”创建
  const root = getStableProfilePath(email);
  const def = join(root, 'Default');
  mkdirSync(def, { recursive: true });
  writeTemplateBookmarks(def, true); // 新建时强制写入模板

  if (!existsSync(join(root, 'Local State')))
    writeFileSync(join(root, 'Local State'), JSON.stringify({}), 'utf-8');
  return root;
}

/** ✅ 仅对“已存在的候选目录 + 稳定目录（已存在）”写书签；不创建新账号目录 */
export function forceWriteTemplateToAllCandidates(email: string) {
  const roots = new Set<string>(candidateProfileDirs(email).concat([getStableProfilePath(email)]));
  for (const root of roots) {
    if (!existsSync(root)) continue; // 核心：不创建新账号目录
    const def = join(root, 'Default');
    mkdirSync(def, { recursive: true });
    writeTemplateBookmarks(def, true); // 覆盖写（带备份）
  }
}

export function removeProfileByEmail(email: string) {
  for (const root of candidateProfileDirs(email)) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch { }
  }
}

export function backupIfExists(file: string) {
  if (!existsSync(file)) return;
  const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  copyFileSync(file, file + `.bak.${ts}`);
}

// 修改配置文件，默认显示书签栏
function modifyPreferences(profilePath: string) {
  const prefsPath = join(profilePath, 'Preferences');
  let prefs = {};
  if (existsSync(prefsPath)) {
    // 读取 Preferences
    const data = readFileSync(prefsPath, 'utf-8');
    prefs = JSON.parse(data);
  }

  // 自定义属性
  const customPref = {
    bookmark_bar: {
      show_on_all_tabs: true,
    },
    browser: {
      show_bookmarks_bar: true,
    },
  };

  merge(prefs, customPref);

  // 写回 Preferences
  writeFileSync(prefsPath, JSON.stringify(prefs, null, 2), 'utf-8');
}
