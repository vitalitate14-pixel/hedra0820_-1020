import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { app } from 'electron';
import { IPC } from '@main/IPC';

export type MuseConnectorCloudState = 'connected' | 'disconnected' | 'none';
export type GoogleMuseAuthState = 'linked' | 'deleted' | 'none';

export interface MuseCloudLinkRecord {
  email: string;
  museState?: MuseConnectorCloudState;
  museDetail?: string;
  museUpdatedAt?: number;
  googleState?: GoogleMuseAuthState;
  googleDetail?: string;
  googleUpdatedAt?: number;
}

let cache: Record<string, MuseCloudLinkRecord> | null = null;

function storeFilePath(): string {
  return join(app.getPath('userData'), 'muse-cloud-link-status.json');
}

function loadStore(): Record<string, MuseCloudLinkRecord> {
  if (cache) return cache;
  try {
    const p = storeFilePath();
    if (existsSync(p)) {
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        cache = parsed as Record<string, MuseCloudLinkRecord>;
        return cache;
      }
    }
  } catch {
    // ignore corrupted cache
  }
  cache = {};
  return cache;
}

function saveStore(map: Record<string, MuseCloudLinkRecord>): void {
  try {
    const p = storeFilePath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(map, null, 2), 'utf8');
  } catch {
    // ignore write error
  }
}

export function getMuseCloudLinkStatusMap(): Record<string, MuseCloudLinkRecord> {
  return { ...loadStore() };
}

export function recordMuseCloudLinkStatus(
  email: string,
  patch: {
    museState?: MuseConnectorCloudState;
    museDetail?: string;
    googleState?: GoogleMuseAuthState;
    googleDetail?: string;
  },
): MuseCloudLinkRecord | null {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return null;
  const map = loadStore();
  const now = Date.now();
  const prev = map[cleanEmail] || { email: cleanEmail };
  const next: MuseCloudLinkRecord = {
    ...prev,
    email: cleanEmail,
    ...(patch.museState !== undefined
      ? {
          museState: patch.museState,
          museDetail: patch.museDetail ?? prev.museDetail,
          museUpdatedAt: now,
        }
      : {}),
    ...(patch.googleState !== undefined
      ? {
          googleState: patch.googleState,
          googleDetail: patch.googleDetail ?? prev.googleDetail,
          googleUpdatedAt: now,
        }
      : {}),
  };
  map[cleanEmail] = next;
  saveStore(map);
  try {
    IPC.send('museCloudLinkChange');
  } catch {}
  return next;
}
