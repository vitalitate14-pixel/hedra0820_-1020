import { getActivePresetLinkId, getPresetOpenLinks } from './storage';

export type UrlMap = Record<number, string>;

export function buildUrlMapByGroup(ids: number[], currentGroup: string | undefined, groupUrlMap: Record<string, string>): UrlMap {
  const out: UrlMap = {};
  const name = (currentGroup || '').trim();
  if (!name || name === '全部' || name === '未分组' || name === '系统用户') return out;
  const url = groupUrlMap[name];
  if (!url || !String(url).trim()) return out;
  const norm = (u: string) => (/^(?:https?|chrome|chrome-extension):\/\//i.test(u) ? u : `https://${u}`);
  const final = norm(String(url).trim());
  ids.forEach((id) => { out[id] = final; });
  return out;
}

export function resolveOpeningUrls(ids: number[], currentGroup: string | undefined, groupUrlMap: Record<string, string>): UrlMap {
  const activePresetId = getActivePresetLinkId();
  if (activePresetId && activePresetId !== '__FOLLOW_GROUP__') {
    const presets = getPresetOpenLinks();
    const activePreset = presets.find(p => p.id === activePresetId);
    if (activePreset && activePreset.url.trim()) {
      const out: UrlMap = {};
      const norm = (u: string) => (/^(?:https?|chrome|chrome-extension):\/\//i.test(u) ? u : `https://${u}`);
      const final = norm(activePreset.url.trim());
      ids.forEach((id) => { out[id] = final; });
      return out;
    }
  }
  return buildUrlMapByGroup(ids, currentGroup, groupUrlMap);
}


