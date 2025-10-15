import { lowDb } from '@main/lowdb';

export type AccountMeta = { tags: string[]; note: string };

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
    out[id] = { tags: Array.isArray(v.tags) ? v.tags : [], note: typeof v.note === 'string' ? v.note : '' };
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