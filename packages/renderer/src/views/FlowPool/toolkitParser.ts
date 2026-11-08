/**
 * 解析从「🪄 AI 创作工具包 → 模版拆分和批量编辑 → 图＋词交付表格」复制出来的数据。
 * 移植自 FlowCue services/ai_toolkit_parser.py（只保留 Flow 批量需要的三个字段）。
 *
 * 支持：
 *  - 固定交付复制 4 列：[图片名字, 空白列, 图片组名字, 最终描述词]
 *  - 完整表格复制 8 列：[整篇自动断行文案, 图片, 图片名字, 空白列, 图片组名字, 最终描述词, 拆分文案, 预设]
 *  - 图片组+描述词 6 列 / 复制本行 6 列 / 5 列 / 3 列 / 2 列
 *  - 带表头的任意列顺序（按表头名识别）
 *  - Google Sheets 风格 HTML（data-sheets-value）与带引号的 TSV（单元格内可换行）
 */

export interface ParsedToolkitRow {
  imageName: string;
  groupName: string;
  prompt: string;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|mkv|webm|avi|m4v)$/i;
const IMAGE_FORMULA_RE = /^=IMAGE\(\s*"([^"]+)"/i;
const SEGMENT_SUFFIX_RE = /^(.*?)(?:[-_—\s]*片段\s*(\d+))(?:\.(?:mp4|mov|mkv|webm|avi))?$/i;

export function parseTsvWithQuotes(text: string): string[][] {
  const cleaned = String(text || '').replace(/^[\r\n]+|[\r\n]+$/g, '');
  if (!cleaned) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '"') {
      if (inQuotes && cleaned[i + 1] === '"') { field += '"'; i++; continue; }
      if (inQuotes || field.length === 0) { inQuotes = !inQuotes; continue; }
      field += ch;
      continue;
    }
    if (!inQuotes && ch === '\t') { row.push(field); field = ''; continue; }
    if (!inQuotes && (ch === '\r' || ch === '\n')) {
      if (ch === '\r' && cleaned[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
      continue;
    }
    field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}

export function parseHtmlTable(html: string): string[][] {
  if (!html || !/<tr/i.test(html)) return [];
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const rows: string[][] = [];
  doc.querySelectorAll('tr').forEach((tr) => {
    const cells: string[] = [];
    tr.querySelectorAll('td, th').forEach((td) => {
      const sv = td.getAttribute('data-sheets-value');
      if (sv) {
        try {
          const parsed = JSON.parse(sv);
          if (parsed && parsed['2'] != null) { cells.push(String(parsed['2']).replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim()); return; }
        } catch { }
      }
      const formula = td.getAttribute('data-sheets-formula');
      if (formula) { cells.push(formula.trim()); return; }
      td.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
      cells.push((td.textContent || '').replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim());
    });
    if (cells.some((c) => c.trim())) rows.push(cells);
  });
  return rows;
}

/** 剪贴板 → 二维表格（与 FlowCue read_clipboard_grid 的优先级一致） */
export function clipboardToGrid(html: string, text: string): string[][] {
  const htmlRows = html && (html.includes('data-sheets-value') || /<table/i.test(html)) ? parseHtmlTable(html) : [];
  const tsvRows = text && text.trim() ? parseTsvWithQuotes(text) : [];
  if (htmlRows.length && html.includes('data-sheets-value')) return htmlRows;
  if (tsvRows.length && (!htmlRows.length || tsvRows.length === htmlRows.length)) return tsvRows;
  if (htmlRows.length) return htmlRows;
  return tsvRows;
}

function cleanImageName(raw: string) {
  const v = String(raw || '').replace(/[\r\n]+/g, '').trim();
  if (!v || IMAGE_FORMULA_RE.test(v)) return '';
  return v.replace(/\\/g, '/').split('/').pop()!.trim();
}

const HEADER_ALIASES: Record<string, string[]> = {
  image_col: ['图片', '第一列_图', '第一列：图', '图'],
  image_name: ['图片名字', '图片名称', '图片文件名'],
  group_name: ['图片组名字', '图片组', '交付组名', '分组名字'],
  final_prompt: ['最终描述词', '第六列_最终描述词', '第六列：最终描述词', '描述词', '提示词', '生成的提示词', 'prompt', 'prompts'],
  segment_text: ['拆分文案', '第三列_拆分文案', '第三列：拆分文案', '分段文案', '文案', '分句文案'],
  other: ['整篇自动断行文案', '原始文案', '原文', '空白列', '断行文案', '预设', '预设（可换）', '#', '序号', '编号'],
};

function detectHeader(first: string[]): Record<string, number> | null {
  const map: Record<string, number> = {};
  let matched = 0;
  first.forEach((cell, idx) => {
    const c = cell.trim().toLowerCase();
    for (const [role, aliases] of Object.entries(HEADER_ALIASES)) {
      if (aliases.some((a) => a.toLowerCase() === c)) {
        if (role !== 'other' && map[role] == null) map[role] = idx;
        matched++;
        break;
      }
    }
  });
  if (matched >= 2 && (map.final_prompt != null || map.group_name != null)) return map;
  return null;
}

export function parseToolkitGrid(grid: string[][]): { rows: ParsedToolkitRow[]; format: string } {
  if (!grid.length) return { rows: [], format: '空数据' };

  // 兼容 VideoKit「当前审核报告」TSV（首行可能为 "当前审核报告..."，表头为 "套/文件夹\t片段组\t审核结果..."）
  let startIdx = 0;
  if (grid[0]?.length === 1 && /^当前审核报告/.test(String(grid[0][0] || '').trim())) {
    startIdx = 1;
  }
  const firstRow = (grid[startIdx] || []).map((c) => String(c || '').trim());
  if (firstRow[0] === '套/文件夹' && firstRow[1] === '片段组') {
    const reportRows: ParsedToolkitRow[] = [];
    for (const raw of grid.slice(startIdx + 1)) {
      const suite = String(raw[0] || '').trim();
      const groupName = String(raw[1] || '').replace(VIDEO_EXT_RE, '').trim();
      const resultText = String(raw[2] || '').trim();
      if (!groupName) continue;
      if (resultText && resultText === '有合格/勉强') continue;
      reportRows.push({
        imageName: suite === '未分套' ? '' : suite,
        groupName,
        prompt: '',
      });
    }
    return { rows: reportRows, format: 'VideoKit 素材快速审核报告（未合格片段）' };
  }

  const header = detectHeader(grid[0]);
  const data = header ? grid.slice(1) : grid;
  const maxCols = Math.max(0, ...data.map((r) => r.length));
  let format = header ? '图＋词交付表格（含表头）' : '图＋词交付表格';
  const out: ParsedToolkitRow[] = [];

  for (const raw of data) {
    const row = [...raw, ...new Array(Math.max(0, maxCols - raw.length)).fill('')].map((c) => String(c ?? ''));
    if (!row.some((c) => c.trim())) continue;
    let imageName = '';
    let imageCol = '';
    let groupName = '';
    let prompt = '';
    let segment = '';
    const g = (i: number) => (row[i] || '').trim();

    if (header) {
      if (header.image_col != null) imageCol = g(header.image_col);
      if (header.image_name != null) imageName = g(header.image_name);
      if (header.group_name != null) groupName = g(header.group_name);
      if (header.final_prompt != null) prompt = g(header.final_prompt);
      if (header.segment_text != null) segment = g(header.segment_text);
    } else if (maxCols >= 8) {
      format = '图＋词交付表格（完整 8 列）';
      imageCol = g(1); imageName = g(2); groupName = g(4); prompt = g(5); segment = g(6);
    } else if (maxCols === 7) {
      format = '模板拆分结果（7 列 TSV）';
      imageCol = g(1); segment = g(3); prompt = g(6);
    } else if (maxCols === 6) {
      if (!g(2) && (g(3) || g(4))) {
        format = '图＋词交付表格（图片组+描述词 6 列）';
        imageName = g(1); groupName = g(3); prompt = g(4); segment = g(5);
      } else if (!g(1) && (g(2) || g(3))) {
        format = '图＋词交付表格（复制本行 6 列）';
        imageName = g(0); groupName = g(2); prompt = g(3); segment = g(4);
      } else {
        format = '模板拆分六列结果';
        imageCol = g(0); segment = g(2); prompt = g(5);
      }
    } else if (maxCols === 5) {
      if (!g(1)) {
        format = '图＋词交付表格（5 列）';
        imageName = g(0); groupName = g(2); prompt = g(3); segment = g(4);
      } else {
        imageName = g(0); groupName = g(1); prompt = g(2); segment = g(3);
      }
    } else if (maxCols === 4) {
      if (!g(1) || SEGMENT_SUFFIX_RE.test(g(2))) {
        format = '图＋词交付表格（固定交付 4 列：图片名字｜空白列｜图片组名字｜最终描述词）';
        imageName = g(0); groupName = g(2); prompt = g(3);
      } else {
        format = '四列结果（图片名+原文+文案+描述词）';
        imageName = g(0); segment = g(2); prompt = g(3);
      }
    } else if (maxCols === 3) {
      if (!g(0)) {
        format = '图＋词交付表格（框选 3 列）';
        groupName = g(1); prompt = g(2);
      } else if (IMAGE_EXT_RE.test(g(0))) {
        format = '图＋词交付表格（3 列）';
        imageName = g(0);
        if (SEGMENT_SUFFIX_RE.test(g(1))) groupName = g(1); else segment = g(1);
        prompt = g(2);
      } else {
        imageName = g(0); groupName = g(1); prompt = g(2);
      }
    } else if (maxCols === 2) {
      if (IMAGE_EXT_RE.test(g(0)) || IMAGE_FORMULA_RE.test(g(0))) {
        format = '双列（图片名字+描述词）';
        imageName = g(0); prompt = g(1);
      } else {
        format = '双列（图片组名字+描述词）';
        groupName = g(0); prompt = g(1);
      }
    } else {
      const single = g(0);
      if (VIDEO_EXT_RE.test(single) || SEGMENT_SUFFIX_RE.test(single)) {
        format = '单列片段名列表';
        groupName = single;
      } else {
        format = '单列描述词';
        prompt = single;
      }
    }

    imageName = cleanImageName(imageName || imageCol);
    groupName = groupName.replace(/[\r\n]+/g, '').replace(VIDEO_EXT_RE, '').trim();
    if (!prompt && segment) prompt = segment;
    prompt = prompt.replace(/\r\n?/g, '\n').replace(/^[\s\n]+|[\s\n]+$/g, '');
    if (!imageName && !groupName && !prompt) continue;
    out.push({ imageName, groupName, prompt });
  }

  // 没有图片组名字时用图片名（去扩展名）兜底，再不行按序号；重名自动加后缀，避免视频互相覆盖
  const used = new Map<string, number>();
  out.forEach((r, i) => {
    let name = r.groupName || r.imageName.replace(/\.[^.]+$/, '') || `任务_${String(i + 1).padStart(3, '0')}`;
    const n = used.get(name) || 0;
    used.set(name, n + 1);
    if (n > 0) name = `${name}_${n + 1}`;
    r.groupName = name;
  });
  return { rows: out, format };
}

export function normalizeSegmentKey(raw: string): string {
  const stem = String(raw || '')
    .split(/[/\\]/)
    .pop()!
    .replace(/\.(mp4|mov|mkv|webm|avi|m4v|png|jpe?g|webp|gif|bmp)$/i, '')
    .replace(/(?:\s+[(（]\s*\d+\s*[)）]|[_-]v\d+|[_-]副本\d*)+$/gi, '')
    .trim();
  return stem.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export function normalizeSuiteSegmentKey(raw: string): string {
  const stem = String(raw || '')
    .split(/[/\\]/)
    .pop()!
    .replace(/\.(mp4|mov|mkv|webm|avi|m4v|png|jpe?g|webp|gif|bmp)$/i, '')
    .replace(/(?:\s+[(（]\s*\d+\s*[)）]|[_-]v\d+|[_-]副本\d*)+$/gi, '')
    .trim();
  const segMatch = stem.match(/^(.*?)(?:[-_—\s]*片段\s*(\d+)(?:[(（](\d+)[)）])?)$/i);
  if (!segMatch || !segMatch[1]?.trim()) return '';
  const suitePrefix = segMatch[1].trim();
  const normSuite = suitePrefix.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const segTag = segMatch[3] ? `${Number(segMatch[2])}(${Number(segMatch[3])})` : `${Number(segMatch[2])}`;
  return normSuite ? `${normSuite}#seg=${segTag}` : '';
}

export function matchPastedRowToExisting<T extends { id: string; imageName: string; groupName: string; prompt: string }>(
  p: ParsedToolkitRow,
  existingRows: T[],
  usedIds?: Set<string>,
): T | null {
  const pool = usedIds ? existingRows.filter((r) => !usedIds.has(r.id)) : existingRows;
  if (!pool.length) return null;

  const pGroupKey = normalizeSegmentKey(p.groupName);
  const pImg = cleanImageName(p.imageName).toLowerCase();

  if (pGroupKey && !/^任务\d+$/.test(pGroupKey)) {
    const exactCandidates = pool.filter((r) => normalizeSegmentKey(r.groupName) === pGroupKey);
    if (exactCandidates.length === 1) return exactCandidates[0];
    if (exactCandidates.length > 1) {
      const byImg = pImg ? exactCandidates.find((r) => cleanImageName(r.imageName).toLowerCase() === pImg) : null;
      return byImg || exactCandidates[0];
    }
  }

  const pSuiteSegKey = normalizeSuiteSegmentKey(p.groupName);
  if (pSuiteSegKey) {
    const suiteCandidates = pool.filter((r) => normalizeSuiteSegmentKey(r.groupName) === pSuiteSegKey);
    if (suiteCandidates.length === 1) return suiteCandidates[0];
    if (suiteCandidates.length > 1) {
      const byImg = pImg ? suiteCandidates.find((r) => cleanImageName(r.imageName).toLowerCase() === pImg) : null;
      return byImg || suiteCandidates[0];
    }
  }

  const pPrompt = String(p.prompt || '').trim();
  if (pPrompt) {
    const promptCandidates = pool.filter((r) => String(r.prompt || '').trim() === pPrompt);
    if (promptCandidates.length === 1) return promptCandidates[0];
    if (promptCandidates.length > 1 && pImg) {
      const byImg = promptCandidates.find((r) => cleanImageName(r.imageName).toLowerCase() === pImg);
      if (byImg) return byImg;
    }
  }

  return null;
}
