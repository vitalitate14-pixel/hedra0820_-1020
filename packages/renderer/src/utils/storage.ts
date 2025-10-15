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

export function getGroupList(): string[] {
  return safeParse<string[]>(localStorage.getItem(KEYS.GROUP_LIST), []).filter(Boolean).map(String);
}

export function setGroupList(groups: string[]): void {
  localStorage.setItem(KEYS.GROUP_LIST, JSON.stringify(groups || []));
}

// Back-compat: also read legacy per-group key `group_default_url_<name>`
export function getGroupUrlMap(): GroupUrlMap {
  const map = safeParse<GroupUrlMap>(localStorage.getItem(KEYS.GROUP_DETAIL), {});
  // Merge legacy keys if present
  try {
    for (const g of getGroupList()) {
      const legacy = localStorage.getItem(`group_default_url_${g}`);
      if (legacy && !map[g]) map[g] = legacy;
    }
  } catch {}
  return map;
}

export function setGroupUrlMap(map: GroupUrlMap): void {
  const obj: GroupUrlMap = {};
  Object.keys(map || {}).forEach((k) => { const name = String(k || '').trim(); if (name) obj[name] = String(map[k] || '').trim(); });
  localStorage.setItem(KEYS.GROUP_DETAIL, JSON.stringify(obj));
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

export default Storage;
