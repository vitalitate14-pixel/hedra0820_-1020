import { lowDb } from '@main/lowdb';

export type ThumbnailItem = { id: string; data: string; label?: string };
export type AccountMeta = { tags: string[]; note: string; badges?: string[]; thumbnails?: ThumbnailItem[]; lastOpenTimeByGroup?: Record<string, number>; runningGroups?: string[] };

function ensure() {
  const has = (lowDb as any).has?.('accountMeta')?.value?.() ?? lowDb.get('accountMeta').value?.();
  if (!has) lowDb.set('accountMeta', {}).write();
}

export function getAccountMeta(ids: number[]): Record<number, AccountMeta> {
  ensure();
  const map = (lowDb.get('accountMeta').value() as Record<string, AccountMeta>) || {};
  const out: Record<number, AccountMeta> = {};
  for (const id of ids) {
    const k = String(id);
    const v = map[k] || { tags: [], note: '' };
    out[id] = {
      tags: Array.isArray(v.tags) ? v.tags : [],
      note: typeof v.note === 'string' ? v.note : '',
      badges: Array.isArray(v.badges) ? v.badges : undefined,
      thumbnails: Array.isArray(v.thumbnails) ? v.thumbnails : undefined,
      lastOpenTimeByGroup: v.lastOpenTimeByGroup,
      runningGroups: Array.isArray(v.runningGroups) ? v.runningGroups : undefined
    };
  }
  return out;
}

export function setAccountMeta(id: number, patch: Partial<AccountMeta>): AccountMeta {
  ensure();
  const k = String(id);
  const map = (lowDb.get('accountMeta').value() as Record<string, AccountMeta>) || {};
  const prev = map[k] || { tags: [], note: '' };
  const next: AccountMeta = {
    tags: patch.tags ? [...new Set((patch.tags || []).filter(Boolean))] : prev.tags || [],
    note: typeof patch.note === 'string' ? patch.note : (prev.note || ''),
    badges: patch.badges !== undefined ? patch.badges : prev.badges,
    thumbnails: patch.thumbnails !== undefined ? patch.thumbnails : prev.thumbnails,
    lastOpenTimeByGroup: patch.lastOpenTimeByGroup !== undefined ? patch.lastOpenTimeByGroup : prev.lastOpenTimeByGroup,
    runningGroups: patch.runningGroups !== undefined ? patch.runningGroups : prev.runningGroups,
  };
  lowDb.set(`accountMeta.${k}`, next).write();
  return next;
}

export function removeAccountMeta(ids: number[]) {
  ensure();
  for (const id of ids) {
    lowDb.unset(`accountMeta.${String(id)}`).write();
  }
}