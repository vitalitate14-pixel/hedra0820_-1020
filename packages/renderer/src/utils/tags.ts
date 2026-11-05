// Tag/order helper utilities extracted from Accounts view

export const ORD_PREFIX = "\u200Bord:";

export function isHiddenOrdTag(t: any): boolean {
  return typeof t === 'string' && (t.startsWith('__ord_') || /^[\s\u200B]*ord:/i.test(t));
}

export function stripOrdTags(arr?: any[]): any[] {
  return (arr || []).filter((t) => !isHiddenOrdTag(t));
}

export function getOrderFromMeta(meta?: any): number | undefined {
  if (!meta) return undefined;
  if (meta.order != null) return meta.order;
  const tags = meta.tags || [];
  for (const t of tags) {
    if (typeof t === 'string' && t.startsWith(ORD_PREFIX)) {
      const n = parseInt(t.slice(ORD_PREFIX.length), 10);
      if (!Number.isNaN(n)) return n;
    }
  }
  return undefined;
}

export function ensureOrdTag(nextTags: string[], meta?: any): string[] {
  const base = Array.isArray(nextTags) ? nextTags.slice() : [];
  const cleaned = base.filter((t) => !isHiddenOrdTag(t));
  let ordTag = (meta?.tags || []).find(isHiddenOrdTag);
  if (!ordTag && meta?.order != null) ordTag = ORD_PREFIX + String(meta.order);
  return ordTag ? cleaned.concat(ordTag) : cleaned;
}


