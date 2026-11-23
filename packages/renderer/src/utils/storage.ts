import { isHiddenOrdTag } from './tags';
import { IPC } from '@renderer/IPC';

// Centralized storage helpers for renderer. Provides a single place to read/write
// localStorage keys with backward compatibility.

type GroupUrlMap = Record<string, string>;

const KEYS = {
  GROUP_LIST: '__GROUP_TAGS__',
  GROUP_DETAIL: '__GROUP_TAGS_DETAIL__',
  SELECTED_GROUP: 'selectedGroup',
  VIEW_MODE: '__VIEW_MODE__',
  GROUP_COLLAPSE: '__GROUP_COLLAPSE__',
} as const;

function safeParse<T>(text: string | null, fallback: T): T {
  try {
    if (!text) return fallback;
    const val = JSON.parse(text);
    return (val ?? fallback) as T;
  } catch {
    return fallback;
  }
}

export const GROUP_LIST_LOCAL_UPDATED_EVENT = 'GROUP_LIST_LOCAL_UPDATED';
export const GROUP_URLS_LOCAL_UPDATED_EVENT = 'GROUP_URLS_LOCAL_UPDATED';

function normalizeGroups(groups: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of groups || []) {
    if (tag == null) continue;
    const clean = String(tag).trim();
    if (!clean || ['全部', '未分组'].includes(clean) || isHiddenOrdTag(clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function getGroupList(): string[] {
  return normalizeGroups(safeParse<string[]>(localStorage.getItem(KEYS.GROUP_LIST), []));
}

export function setGroupList(
  groups: string[],
  options?: { sync?: boolean; allowEmpty?: boolean },
): void {
  const clean = normalizeGroups(groups);
  localStorage.setItem(KEYS.GROUP_LIST, JSON.stringify(clean));
  try {
    window.dispatchEvent(new CustomEvent(GROUP_LIST_LOCAL_UPDATED_EVENT, { detail: { groups: clean } }));
  } catch {}
  if (options?.sync !== false) {
    try {
      (window as any).IPC?.send(
        'syncGroups',
        clean,
        options?.allowEmpty ? { allowEmpty: true } : undefined,
      );
    } catch {}
  }
}

export function removeLegacyGroupUrlKeys(groupName: string): void {
  if (!groupName) return;
  try {
    localStorage.removeItem(`group_default_url_${groupName}`);
    localStorage.removeItem(`group_default_url_${groupName} `);
    const trimmed = groupName.trim();
    if (trimmed && trimmed !== groupName) {
      localStorage.removeItem(`group_default_url_${trimmed}`);
      localStorage.removeItem(`group_default_url_${trimmed} `);
    }
  } catch {}
}

// Back-compat: also read legacy per-group key `group_default_url_<name>`
export function getGroupUrlMap(): GroupUrlMap {
  const rawMap = safeParse<GroupUrlMap>(localStorage.getItem(KEYS.GROUP_DETAIL), {});
  const map: GroupUrlMap = {};

  // Normalize keys/values from the new detail map first.
  Object.keys(rawMap || {}).forEach((k) => {
    const name = String(k || '').trim();
    const url = String(rawMap[k] || '').trim();
    if (name && url) map[name] = url;
  });

  // Merge legacy keys if present:
  // 1) group_default_url_<name>
  // 2) group_default_url_<name><space>  (historical typo kept for compatibility)
  try {
    for (const g of getGroupList()) {
      if (!g || map[g]) continue;
      const legacyNoSpace = localStorage.getItem(`group_default_url_${g}`);
      const legacyWithSpace = localStorage.getItem(`group_default_url_${g} `);
      const legacy = String(legacyNoSpace || legacyWithSpace || '').trim();
      if (legacy) map[g] = legacy;
    }
  } catch {}

  return map;
}

export function setGroupUrlMap(
  map: GroupUrlMap,
  options?: { sync?: boolean; replace?: boolean },
): void {
  const obj: GroupUrlMap = {};
  Object.keys(map || {}).forEach((k) => {
    const name = String(k || '').trim();
    if (name) obj[name] = String(map[k] || '').trim();
  });
  localStorage.setItem(KEYS.GROUP_DETAIL, JSON.stringify(obj));
  try {
    window.dispatchEvent(new CustomEvent(GROUP_URLS_LOCAL_UPDATED_EVENT, { detail: { urls: obj } }));
  } catch {}
  if (options?.sync !== false) {
    try {
      (window as any).IPC?.send(
        'syncGroupUrls',
        obj,
        options?.replace ? { replace: true } : undefined,
      );
    } catch {}
  }
}

export function getSelectedGroup(): string {
  return String(localStorage.getItem(KEYS.SELECTED_GROUP) || '').trim();
}

export function setSelectedGroup(name: string): void {
  localStorage.setItem(KEYS.SELECTED_GROUP, String(name || ''));
}

export function getViewMode(): 'group' | 'list' {
  const v = String(localStorage.getItem(KEYS.VIEW_MODE) || 'group');
  return v === 'list' ? 'list' : 'group';
}

export function setViewMode(mode: 'group' | 'list'): void {
  localStorage.setItem(KEYS.VIEW_MODE, mode);
}

export function getGroupCollapse(): Record<string, boolean> {
  return safeParse<Record<string, boolean>>(localStorage.getItem(KEYS.GROUP_COLLAPSE), {});
}

export function setGroupCollapse(obj: Record<string, boolean>): void {
  const payload: Record<string, boolean> = {};
  Object.keys(obj || {}).forEach((k) => { payload[String(k)] = !!obj[k]; });
  localStorage.setItem(KEYS.GROUP_COLLAPSE, JSON.stringify(payload));
}

interface StoredData<T> {
  value: T;
  expiresIn: number; // 过期时间戳
}

class Storage {
  static setItem<T>(key: string, value: T, expiresInMinutes = 0): void {
    const data: StoredData<T> = {
      value,
      expiresIn: 0, // 默认情况下，永不过期
    };

    if (expiresInMinutes > 0) {
      const expirationDate = new Date().getTime() + expiresInMinutes * 60 * 1000;
      data.expiresIn = expirationDate;
    }

    localStorage.setItem(key, JSON.stringify(data));
  }

  static getItem<T>(key: string, defaultValue: T): T {
    const storedData = localStorage.getItem(key);

    if (!storedData) {
      return defaultValue;
    }

    const data: StoredData<T> = JSON.parse(storedData);

    if (data.expiresIn > 0 && new Date().getTime() > data.expiresIn) {
      // 数据已过期
      localStorage.removeItem(key);
      return defaultValue;
    }

    return data.value;
  }

  static setObject<T>(key: string, value: T, expiresInMinutes = 0): void {
    this.setItem(key, value, expiresInMinutes);
  }

  static getObject<T>(key: string, defaultValue: T = {} as T): T {
    const storedValue = this.getItem<StoredData<T>>(key, undefined as any);

    if (storedValue) {
      try {
        return storedValue.value;
      } catch (error) {
        console.error('Error parsing JSON data:', error);
      }
    }

    return defaultValue;
  }

  static removeItem(key: string): void {
    localStorage.removeItem(key);
  }

  static clear(): void {
    localStorage.clear();
  }
}

export interface PresetOpenLink {
  id: string;
  name: string;
  url: string;
}

const DEFAULT_PRESET_LINKS: PresetOpenLink[] = [
  { id: 'default_elevenlabs', name: 'ElevenLabs', url: 'https://elevenlabs.io/' },
  { id: 'default_googleflow', name: 'Google Flow', url: 'https://labs.google/fx/zh/tools/flow' },
  { id: 'default_chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
  { id: 'default_fluxplayground', name: 'Flux Playground', url: 'https://playground.bfl.ai/image/generate' },
  { id: 'default_hailuo', name: '海螺AI', url: 'https://hailuoai.video/' },
  { id: 'default_vidu', name: 'Vidu', url: 'https://www.vidu.com/zh' },
  { id: 'default_runway', name: 'Runway', url: 'https://app.runwayml.com/login' },
  { id: 'default_chrome_extensions', name: '扩展程序管理', url: 'chrome://extensions/' }
];

export function getPresetOpenLinks(): PresetOpenLink[] {
  const data = localStorage.getItem('__PRESET_OPEN_LINKS__');
  if (!data) {
    localStorage.setItem('__PRESET_OPEN_LINKS__', JSON.stringify(DEFAULT_PRESET_LINKS));
    return DEFAULT_PRESET_LINKS;
  }
  const current = safeParse<PresetOpenLink[]>(data, []);
  let changed = false;
  const next = [...current];
  for (const d of DEFAULT_PRESET_LINKS) {
    if (!current.some(c => c.url === d.url || c.id === d.id)) {
      next.push(d);
      changed = true;
    }
  }
  if (changed) {
    localStorage.setItem('__PRESET_OPEN_LINKS__', JSON.stringify(next));
  }
  return next;
}

export function setPresetOpenLinks(links: PresetOpenLink[]): void {
  localStorage.setItem('__PRESET_OPEN_LINKS__', JSON.stringify(links || []));
  IPC.send('syncPresetOpenLinks', links || []);
}

export function getActivePresetLinkId(): string {
  return localStorage.getItem('__ACTIVE_PRESET_LINK_ID__') || '__FOLLOW_GROUP__';
}

export function setActivePresetLinkId(id: string): void {
  localStorage.setItem('__ACTIVE_PRESET_LINK_ID__', id || '__FOLLOW_GROUP__');
}

/** 将存储的预设链接 ID 串（兼容旧单选 ID / 新逗号分隔多选 ID）解析为 ID 数组；空数组表示「跟随分组（默认）」 */
export function parseActivePresetLinkIds(raw?: string | string[]): string[] {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(',')
        .map((s) => s.trim());
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const clean = String(item || '').trim();
    if (!clean || clean === '__FOLLOW_GROUP__' || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/** 将多选预设 ID 数组序列化回存储字符串；空数组回落为 '__FOLLOW_GROUP__' */
export function serializeActivePresetLinkIds(ids: string[]): string {
  const clean = parseActivePresetLinkIds(ids);
  return clean.length ? clean.join(',') : '__FOLLOW_GROUP__';
}

export default Storage;
