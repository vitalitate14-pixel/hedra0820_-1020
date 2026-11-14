import type { FlowRow, FlowTaskTab } from './types';

/** Kept in the internal sixth TSV column; the public clipboard table remains four columns. */
export interface VkHedraOrigin {
  sourceId?: string;
  tabId: string;
  rowId: string;
  tabName?: string;
}
export interface VkReturnRow {
  imageName?: string;
  groupName?: string;
  prompt?: string;
  spokenScript?: string;
  suiteName?: string;
  keepExistingPrompt?: boolean;
  hedraOrigin?: VkHedraOrigin;
}
export interface VkReturnMatch {
  requestIndex: number;
  hedraOrigin: VkHedraOrigin;
}
export interface VkReturnIssue { requestIndex: number; reason: string }
export interface VkReturnReceipt {
  matchedCount: number;
  addedCount: number;
  updatedPromptCount: number;
  matches: VkReturnMatch[];
  unresolved: VkReturnIssue[];
  matchedIds?: string[];
  startedCount?: number;
  startErrors?: Array<{tabId: string; error: string}>;
  busyCount?: number;
}
const base = (value: string = '') => value.replace(/\\/g, '/').split('/').pop()!
  .replace(/\.(?:mp4|mov|mkv|webm|avi|m4v|png|jpe?g|webp|gif|bmp|avif|heic)$/i, '')
  .replace(/(?:\s+[(（]\s*\d+\s*[)）]|[_-]v\d+|[_-]副本\d*)+$/gi, '')
  .normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const scriptKey = (s: string = '') => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Plan first: never choose the active tab or the first name collision as a tie breaker. */
export function resolveVkReturnRows(tabs: FlowTaskTab[], sourceId: string, rows: VkReturnRow[]) {
  const matches: VkReturnMatch[] = [];
  const unresolved: VkReturnIssue[] = [];
  const used = new Set<string>();
  const pool = tabs.flatMap(tab => tab.rows.map(row => ({tab, row})));
  rows.forEach((input, requestIndex) => {
    const p = input || {};
    const fail = (reason: string) => unresolved.push({requestIndex, reason});
    let candidates: Array<{tab: FlowTaskTab; row: FlowRow}> = [];
    if (p.hedraOrigin) {
      const origin = p.hedraOrigin;
      if (origin.sourceId && origin.sourceId !== sourceId) { fail('foreign-source'); return; }
      if (!origin.tabId || !origin.rowId) { fail('invalid-origin'); return; }
      const tab = tabs.find(tab => tab.id === origin.tabId);
      if (!tab) { fail('missing-original-tab'); return; }
      candidates = tab.rows.filter(row => row.id === origin.rowId).map(row => ({tab, row}));
      if (!candidates.length) { fail('missing-original-row'); return; }
    } else {
      const group = base(p.groupName);
      const image = base(p.imageName);
      const prompt = String(p.prompt || '').trim();
      if (group && !/^任务\d+$/.test(group)) candidates = pool.filter(x => base(x.row.groupName) === group);
      if (candidates.length > 1 && image) {
        const narrowed = candidates.filter(x => base(x.row.imageName) === image);
        if (narrowed.length) candidates = narrowed;
      }
      if (candidates.length > 1 && prompt) {
        const narrowed = candidates.filter(x => String(x.row.prompt || '').trim() === prompt);
        if (narrowed.length) candidates = narrowed;
      }
      // Only fall back to script evidence if there is no name match at all.
      if (!candidates.length && prompt) {
        candidates = pool.filter(x => String(x.row.prompt || '').trim() === prompt);
        if (candidates.length > 1 && image) {
          const narrowed = candidates.filter(x => base(x.row.imageName) === image);
          if (narrowed.length) candidates = narrowed;
        }
      }
      if (!candidates.length) {
        const spoken = scriptKey(p.spokenScript);
        const suite = base(p.suiteName || String(p.groupName || '').replace(/[-_—\s]*片段\s*\d+.*$/i, ''));
        if (spoken.length >= 6) candidates = pool.filter(x => {
          const rowSuite = base(x.row.groupName.replace(/[-_—\s]*片段\s*\d+.*$/i, ''));
          const rowSpoken = scriptKey(x.row.spokenScript || '');
          return (!suite || rowSuite === suite) && ((rowSpoken && (rowSpoken === spoken || rowSpoken.includes(spoken))) || scriptKey(x.row.prompt).includes(spoken));
        });
      }
    }
    if (!candidates.length) { fail('not-found'); return; }
    if (candidates.length !== 1) { fail('ambiguous'); return; }
    const {tab, row} = candidates[0];
    const key = JSON.stringify([tab.id,row.id]);
    if (used.has(key)) { fail('duplicate'); return; }
    used.add(key);
    matches.push({requestIndex, hedraOrigin: {sourceId, tabId: tab.id, rowId: row.id, tabName: tab.name}});
  });
  return {matches, unresolved};
}
