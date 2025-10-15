// Centralized strategy to compute urlMap for opening accounts.
// Rules:
// - If a current group is provided and has a default URL, use it for the given ids
// - Otherwise, do not fallback to tag-based URL; leave blank to open default tab

export type UrlMap = Record<number, string>;

export function buildUrlMapByGroup(ids: number[], currentGroup: string | undefined, groupUrlMap: Record<string, string>): UrlMap {
  const out: UrlMap = {};
  const name = (currentGroup || '').trim();
  if (!name || name === '全部' || name === '未分组' || name === '系统用户') return out;
  const url = groupUrlMap[name];
  if (!url || !String(url).trim()) return out;
  const norm = (u: string) => (/^https?:\/\//i.test(u) ? u : `https://${u}`);
  const final = norm(String(url).trim());
  ids.forEach((id) => { out[id] = final; });
  return out;
}


