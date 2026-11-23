import { getActivePresetLinkId, getPresetOpenLinks, parseActivePresetLinkIds, type PresetOpenLink } from './storage';

export type UrlMap = Record<number, string>;

const normalizeSingleUrl = (u: string) =>
  /^(?:https?|chrome|chrome-extension):\/\//i.test(u) ? u : `https://${u}`;

/** 支持多行链接（每行一个 URL），自动补全协议并去重，返回换行拼接字符串以兼容现有 UrlMap 结构 */
export function normalizeMultiUrls(raw?: string): string {
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map(normalizeSingleUrl);
  return Array.from(new Set(lines)).join('\n');
}

/** 按当前已选的 1 个或多个预设链接 ID 合并全部网址（保持勾选顺序并去重）；未选预设时返回空字符串 */
export function resolveActivePresetUrls(presets?: PresetOpenLink[], activeRaw?: string): string {
  const selectedIds = parseActivePresetLinkIds(activeRaw ?? getActivePresetLinkId());
  if (!selectedIds.length) return '';
  const list = presets || getPresetOpenLinks();
  const byId = new Map(list.map((p) => [p.id, p]));
  const combinedLines: string[] = [];
  for (const id of selectedIds) {
    const preset = byId.get(id);
    if (preset?.url) combinedLines.push(preset.url);
  }
  return normalizeMultiUrls(combinedLines.join('\n'));
}

export function buildUrlMapByGroup(ids: number[], currentGroup: string | undefined, groupUrlMap: Record<string, string>): UrlMap {
  const out: UrlMap = {};
  const name = (currentGroup || '').trim();
  if (!name || name === '全部' || name === '未分组' || name === '系统用户') return out;
  const final = normalizeMultiUrls(groupUrlMap[name]);
  if (!final) return out;
  ids.forEach((id) => { out[id] = final; });
  return out;
}

export function resolveOpeningUrls(ids: number[], currentGroup: string | undefined, groupUrlMap: Record<string, string>): UrlMap {
  const final = resolveActivePresetUrls();
  if (final) {
    const out: UrlMap = {};
    ids.forEach((id) => { out[id] = final; });
    return out;
  }
  return buildUrlMapByGroup(ids, currentGroup, groupUrlMap);
}


