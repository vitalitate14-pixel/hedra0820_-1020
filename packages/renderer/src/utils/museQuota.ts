import type { MuseWorkerCard } from '@main/musePool/types';

export interface MuseQuotaDisplay {
  shortText: string;
  compactText: string;
  tip: string;
  color: 'error' | 'warning' | 'cyan';
}

/** Format a MuseWorkerCard's quota snapshot into concise UI label (extra quota by default), tooltip text, and AntD Tag color. */
export function formatQuotaDisplay(q?: MuseWorkerCard['quota']): MuseQuotaDisplay | null {
  if (!q) return null;
  const extraShort = q.extraRemainingText
    ? q.extraRemainingText
        .replace(/^(?:剩余|剩餘)\s*/, '')
        .replace(/(?:个口令|個權杖|个权杖|\s*tokens?\s*(?:remaining|left)?|\s*(?:remaining|left))/gi, '')
        .replace(/[\s\u00a0]+/g, '')
    : '';
  const hasFree = q.freeUsedPct != null;
  const hasExtraPct = q.extraUsedPct != null;

  let color: 'error' | 'warning' | 'cyan' = 'cyan';
  if (hasExtraPct && q.extraUsedPct! >= 95) color = 'error';
  else if (hasExtraPct && q.extraUsedPct! >= 80) color = 'warning';
  else if (!extraShort && !hasExtraPct && hasFree && q.freeUsedPct! >= 95) color = 'error';
  else if (!extraShort && !hasExtraPct && hasFree && q.freeUsedPct! >= 80) color = 'warning';

  const shortText = extraShort
    ? `额外${extraShort}`
    : hasExtraPct
      ? `额外已用${q.extraUsedPct}%`
      : hasFree
        ? `无额外(免${q.freeUsedPct}%)`
        : '已查额度';

  const compactText = extraShort
    ? extraShort
    : hasExtraPct
      ? `已用${q.extraUsedPct}%`
      : hasFree
        ? `无额外`
        : '已查';

  const tip = [
    hasExtraPct || q.extraRemainingText
      ? `额外额度已用 ${q.extraUsedPct ?? '-'}%${q.extraRemainingText ? `（${q.extraRemainingText}）` : ''}`
      : '无额外额度',
    hasFree ? `免费版已用 ${q.freeUsedPct}%${q.freeResetText ? `（${q.freeResetText}）` : ''}` : '',
    `更新于 ${new Date(q.checkedAt).toLocaleString()}`,
  ]
    .filter(Boolean)
    .join(' ｜ ');

  return { shortText, compactText, tip, color };
}
