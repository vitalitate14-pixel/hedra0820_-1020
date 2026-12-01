import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import type { FirefoxPoolData, FirefoxPoolSettings } from './types';

export const DEFAULT_FIREFOX_POOL_SETTINGS: FirefoxPoolSettings = {
  enabled: false,
  firefoxExecutablePath: '',
  maxAccountsPerBrowser: 35,
};

export function sanitizeFirefoxPoolSettings(
  raw?: Partial<FirefoxPoolSettings>,
): FirefoxPoolSettings {
  const maxN = Math.round(Number(raw?.maxAccountsPerBrowser) || 35);
  return {
    enabled: Boolean(raw?.enabled),
    firefoxExecutablePath: typeof raw?.firefoxExecutablePath === 'string'
      ? raw.firefoxExecutablePath.trim()
      : '',
    maxAccountsPerBrowser: Math.min(120, Math.max(5, maxN)),
  };
}

export class FirefoxPoolStore {
  private filePath = '';
  private data: FirefoxPoolData = {
    settings: { ...DEFAULT_FIREFOX_POOL_SETTINGS },
    instances: [],
    bindings: {},
  };

  private ensurePath(): string {
    if (!this.filePath) {
      this.filePath = join(app.getPath('userData'), 'muse-firefox-pool.json');
    }
    return this.filePath;
  }

  load(): FirefoxPoolData {
    const p = this.ensurePath();
    if (!existsSync(p)) {
      return this.data;
    }
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8'));
      const settings = sanitizeFirefoxPoolSettings(raw?.settings);
      const instances = Array.isArray(raw?.instances)
        ? raw.instances
            .filter((it: any) => it && typeof it.id === 'string' && typeof it.profileDir === 'string')
            .map((it: any) => ({
              id: String(it.id),
              name: String(it.name || it.id),
              profileDir: String(it.profileDir),
              createdAt: Number(it.createdAt) || Date.now(),
            }))
        : [];
      const bindings: FirefoxPoolData['bindings'] = {};
      if (raw?.bindings && typeof raw.bindings === 'object') {
        for (const [k, v] of Object.entries<any>(raw.bindings)) {
          if (!v || !Number.isFinite(Number(v.accountId)) || !v.ffInstanceId || !v.containerName) continue;
          bindings[k] = {
            accountId: Number(v.accountId),
            email: String(v.email || ''),
            ffInstanceId: String(v.ffInstanceId),
            containerName: String(v.containerName),
            cookieStoreId: v.cookieStoreId ? String(v.cookieStoreId) : undefined,
            assignedAt: Number(v.assignedAt) || Date.now(),
            museSyncedAt: v.museSyncedAt ? Number(v.museSyncedAt) : undefined,
            museLoginStatus: ['logged_in', 'login_required', 'unknown'].includes(v.museLoginStatus) ? v.museLoginStatus : undefined,
            museLoginCheckedAt: v.museLoginCheckedAt ? Number(v.museLoginCheckedAt) : undefined,
            googleLoggedInAt: v.googleLoggedInAt ? Number(v.googleLoggedInAt) : undefined,
            googleLoginStatus: ['logged_in', 'login_required', 'unknown'].includes(v.googleLoginStatus) ? v.googleLoginStatus : undefined,
            googleLoginCheckedAt: v.googleLoginCheckedAt ? Number(v.googleLoginCheckedAt) : undefined,
          };
        }
      }
      this.data = { settings, instances, bindings };
    } catch (e) {
      console.error('[FirefoxPoolStore] failed to load:', e);
    }
    return this.data;
  }

  save(): void {
    const p = this.ensurePath();
    try {
      const dir = join(app.getPath('userData'));
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const tmp = `${p}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      renameSync(tmp, p);
    } catch (e) {
      console.error('[FirefoxPoolStore] failed to save:', e);
    }
  }

  get state(): FirefoxPoolData {
    return this.data;
  }
}
