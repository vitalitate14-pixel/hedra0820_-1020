/**
 * 解析从「🪄 AI 创作工具包 → 模版拆分和批量编辑 → 图＋词交付表格」复制出来的数据。
 * 移植自 FlowCue services/ai_toolkit_parser.py（只保留 Flow 批量需要的三个字段）。
 *
 * 支持：
 *  - 固定交付复制 4 列：[图片名字, 空白列, 图片组名字, 最终描述词]
 *  - 固定交付+独立文案复制 5 列：[图片名字, 空白列, 图片组名字, 最终描述词, 单独文案列]
 *  - 完整表格复制 8 列：[整篇自动断行文案, 图片, 图片名字, 空白列, 图片组名字, 最终描述词, 拆分文案, 预设]
 *  - 图片组+描述词 6 列 / 复制本行 6 列 / 7 列 / 5 列 / 4 列 / 3 列 / 2 列
 *  - 带表头的任意列顺序（按表头名识别）
 *  - Google Sheets 风格 HTML（data-sheets-value）与带引号的 TSV（单元格内可换行）
 */

export interface ParsedToolkitRow {
  imageName: string;
  /** 第二张图名字（尾帧 / 图2，可选；来自空白列、尾帧列，或图片名格内换行 / | / -> 分隔） */
  endImageName?: string;
  /** 第 3～N 张参考图名字（生图多参考图支持：用换行 / | / ｜ / 逗号分隔多张图名） */
  extraImageNames?: string[];
  groupName: string;
  prompt: string;
  /** 独立口播文案列（描述词列后面紧跟的单独文案列，可选；仅用于审核/核对/搜索/VK剪辑，生成视频仍用 prompt） */
  spokenScript?: string;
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

/** 拆分同一格内的多张图名（支持换行、|、｜、->、→、=>，以及带扩展名时的中英文逗号分隔） */
function splitImageNamesCell(raw: string): { first: string; second: string; extras: string[] } {
  const s = String(raw || '').trim();
  if (!s || IMAGE_FORMULA_RE.test(s)) return { first: '', second: '', extras: [] };
  let parts = s
    .split(/(?:\r?\n|\s*(?:\||｜|->|→|=>)\s*)+/)
    .map((p) => cleanImageName(p))
    .filter(Boolean);
  // 若用户用逗号分隔多张图片名（如 "A1.png, S1.png, P1.png"），且每一段都像文件名（含图片后缀或无长句空格），一并拆开
  if (parts.length === 1 && /[,，]/.test(parts[0])) {
    const commaParts = parts[0]
      .split(/\s*[,，]\s*/)
      .map((p) => cleanImageName(p))
      .filter(Boolean);
    if (commaParts.length >= 2 && commaParts.every((p) => IMAGE_EXT_RE.test(p) || p.length <= 48)) {
      parts = commaParts;
    }
  }
  return {
    first: parts[0] || '',
    second: parts[1] || '',
    extras: parts.slice(2),
  };
}

const HEADER_ALIASES: Record<string, string[]> = {
  image_col: ['图片', '第一列_图', '第一列：图', '图'],
  image_name: ['图片名字', '图片名称', '图片文件名', '首帧', '首帧图片', '首帧名字', '图1', '图片1'],
  end_image_name: ['尾帧', '尾帧图片', '尾帧名字', '尾帧名称', '结束帧', '结束帧图片', '第二张图', '图2', '图二', '图片2', '图片名字2', 'end_image', 'end_image_name', 'end_frame', 'endImageName'],
  group_name: ['图片组名字', '图片组', '交付组名', '分组名字'],
  final_prompt: ['最终描述词', '第六列_最终描述词', '第六列：最终描述词', '描述词', '提示词', '生成的提示词', 'prompt', 'prompts'],
  segment_text: ['拆分文案', '第三列_拆分文案', '第三列：拆分文案', '分段文案', '口播文案', '英文文案', '英语文案', '台词', '口播台词', '单独文案', '独立文案', '文案', '分句文案', 'script', 'spoken_script'],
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
    let endImageName = '';
    let imageCol = '';
    let groupName = '';
    let prompt = '';
    let segment = '';
    const g = (i: number) => (row[i] || '').trim();

    if (header) {
      if (header.image_col != null) imageCol = g(header.image_col);
      if (header.image_name != null) imageName = g(header.image_name);
      if (header.end_image_name != null) endImageName = g(header.end_image_name);
      if (header.group_name != null) groupName = g(header.group_name);
      if (header.final_prompt != null) prompt = g(header.final_prompt);
      if (header.segment_text != null) segment = g(header.segment_text);
      // 若带表头且原「空白列」紧跟图片名字后面并填了图名，也兼容识别为尾帧/图2
      if (!endImageName && header.image_name != null && header.group_name === header.image_name + 2) {
        const mid = g(header.image_name + 1);
        if (mid && !IMAGE_FORMULA_RE.test(mid)) endImageName = mid;
      }
    } else if (maxCols >= 8) {
      format = '图＋词交付表格（完整 8 列：含独立文案列）';
      imageCol = g(1); imageName = g(2); endImageName = g(3); groupName = g(4); prompt = g(5); segment = g(6);
    } else if (maxCols === 7) {
      if ((!g(3) || IMAGE_EXT_RE.test(g(3))) && (SEGMENT_SUFFIX_RE.test(g(4)) || IMAGE_EXT_RE.test(g(2)))) {
        format = '图＋词交付表格（前 7 列：含独立文案列）';
        imageCol = g(1); imageName = g(2); endImageName = g(3); groupName = g(4); prompt = g(5); segment = g(6);
      } else if ((!g(2) || IMAGE_EXT_RE.test(g(2))) && (SEGMENT_SUFFIX_RE.test(g(3)) || IMAGE_EXT_RE.test(g(1)))) {
        format = '图＋词交付表格（后 7 列：含独立文案列）';
        imageCol = g(0); imageName = g(1); endImageName = g(2); groupName = g(3); prompt = g(4); segment = g(5);
      } else {
        format = '模板拆分结果（7 列 TSV）';
        imageCol = g(1); segment = g(3); prompt = g(6);
      }
    } else if (maxCols === 6) {
      if ((!g(2) || IMAGE_EXT_RE.test(g(2)) || SEGMENT_SUFFIX_RE.test(g(3))) && (g(3) || g(4)) && (IMAGE_EXT_RE.test(g(1)) || SEGMENT_SUFFIX_RE.test(g(3)) || !g(2))) {
        format = '图＋词交付表格（图片组+描述词 6 列：含独立文案列）';
        imageName = g(1); endImageName = g(2); groupName = g(3); prompt = g(4); segment = g(5);
      } else if ((!g(1) || IMAGE_EXT_RE.test(g(1)) || SEGMENT_SUFFIX_RE.test(g(2))) && (g(2) || g(3)) && (IMAGE_EXT_RE.test(g(0)) || SEGMENT_SUFFIX_RE.test(g(2)) || !g(1))) {
        format = '图＋词交付表格（复制本行 6 列：含独立文案列）';
        imageName = g(0); endImageName = g(1); groupName = g(2); prompt = g(3); segment = g(4);
      } else {
        format = '模板拆分六列结果';
        imageCol = g(0); segment = g(2); prompt = g(5);
      }
    } else if (maxCols === 5) {
      if (!g(1) || SEGMENT_SUFFIX_RE.test(g(2)) || (IMAGE_EXT_RE.test(g(0)) && IMAGE_EXT_RE.test(g(1)))) {
        format = '图＋词交付表格（5 列：图片名字｜空白/尾帧列｜图片组名字｜最终描述词｜独立文案列）';
        imageName = g(0); endImageName = g(1); groupName = g(2); prompt = g(3); segment = g(4);
      } else {
        format = '图＋词交付表格（5 列：含独立文案列）';
        imageName = g(0); groupName = g(1); prompt = g(2); segment = g(3);
      }
    } else if (maxCols === 4) {
      if (!g(0) && SEGMENT_SUFFIX_RE.test(g(1))) {
        format = '图＋词交付表格（框选 4 列：空白列｜图片组名字｜最终描述词｜独立文案列）';
        groupName = g(1); prompt = g(2); segment = g(3);
      } else if (!g(1) || SEGMENT_SUFFIX_RE.test(g(2)) || (IMAGE_EXT_RE.test(g(0)) && IMAGE_EXT_RE.test(g(1)))) {
        format = '图＋词交付表格（固定交付 4 列：图片名字｜空白/尾帧列｜图片组名字｜最终描述词）';
        imageName = g(0); endImageName = g(1); groupName = g(2); prompt = g(3);
      } else if (SEGMENT_SUFFIX_RE.test(g(1)) && !SEGMENT_SUFFIX_RE.test(g(2))) {
        format = '图＋词交付表格（4 列：图片名字｜图片组名字｜最终描述词｜独立文案列）';
        imageName = g(0); groupName = g(1); prompt = g(2); segment = g(3);
      } else {
        format = '四列结果（图片名+原文+文案+描述词）';
        imageName = g(0); segment = g(2); prompt = g(3);
      }
    } else if (maxCols === 3) {
      if (!g(0)) {
        format = '图＋词交付表格（框选 3 列）';
        groupName = g(1); prompt = g(2);
      } else if (SEGMENT_SUFFIX_RE.test(g(0)) && !IMAGE_EXT_RE.test(g(0)) && !SEGMENT_SUFFIX_RE.test(g(1))) {
        format = '图＋词交付表格（框选 3 列：图片组名字｜最终描述词｜独立文案列）';
        groupName = g(0); prompt = g(1); segment = g(2);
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

    const splitMain = splitImageNamesCell(imageName || imageCol);
    const splitEnd = splitImageNamesCell(endImageName);
    imageName = splitMain.first;
    let extraImageNames: string[] = [];
    if (splitEnd.first) {
      endImageName = splitEnd.first;
      extraImageNames = [...splitMain.extras, ...(splitMain.second ? [splitMain.second] : []), ...(splitEnd.second ? [splitEnd.second] : []), ...splitEnd.extras];
    } else {
      endImageName = splitMain.second;
      extraImageNames = [...splitMain.extras];
    }
    groupName = groupName.replace(/[\r\n]+/g, '').replace(VIDEO_EXT_RE, '').trim();
    const rawHadPrompt = Boolean(prompt);
    if (!prompt && segment) prompt = segment;
    prompt = prompt.replace(/\r\n?/g, '\n').replace(/^[\s\n]+|[\s\n]+$/g, '');
    const spokenScript = rawHadPrompt
      ? segment.replace(/\r\n?/g, '\n').replace(/^[\s\n]+|[\s\n]+$/g, '')
      : '';
    if (!imageName && !endImageName && !extraImageNames.length && !groupName && !prompt) continue;
    out.push({
      imageName,
      ...(endImageName ? { endImageName } : {}),
      ...(extraImageNames.length ? { extraImageNames } : {}),
      groupName,
      prompt,
      ...(spokenScript ? { spokenScript } : {}),
    });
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

function stripOuterPairQuotes(input: string): string {
  const s = String(input || '').trim();
  if (s.length < 2) return s;
  const pairs: Array<[string, string]> = [
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
    ['"', '"'],
  ];
  for (const [open, close] of pairs) {
    if (s.startsWith(open) && s.endsWith(close)) {
      const inner = s.slice(open.length, s.length - close.length);
      if (!inner.includes(close)) {
        return inner.trim();
      }
    }
    if (open !== close) {
      if (s.endsWith(close) && !s.includes(open)) return s.slice(0, -close.length).trim();
      if (s.startsWith(open) && !s.includes(close)) return s.slice(open.length).trim();
    }
  }
  return s;
}

/**
 * 从最终描述词（prompt）中智能提取口播/朗读文案内容：
 * 1. 优先定位末尾真实的台词区块标题（如【唯一英文台词原文】、【口播文案】、【台词原文】），自动剥离内部附带的「英语文案：」等前缀；
 * 2. 其次定位非引号包裹的真实字段标签（如 英语文案：/ 英文文案：/ 口播文案：/ 文案：/ 台词：），自动跳过前文规则说明里引用的“英语文案：”字样，并取最后一处真实台词位；
 * 3. 再次匹配 says/speaks/说道 + 引号台词；
 * 4. 最后对无规则模板的简短描述词做安全兜底。
 */
export function extractSpokenScriptFromPrompt(prompt: string): string {
  const raw = String(prompt || '').trim();
  if (!raw) return '';

  const SUB_LABEL_PREFIX_RE =
    /^\s*(?:(?:唯一)?(?:英文|英语|中文|口播|朗读|视频|本段|当前)?\s*(?:台词原文|文案原文|朗读原文|台词内容|文案内容|朗读内容|英文原文|英语原文|口播文案|口播台词|台词|文案|原文|对白|旁白|口播)|spoken\s*script|english\s*script|dialogue|script)\s*[:：]\s*/i;

  const TRAILING_RULE_BOUNDARY_RE =
    /(?=\r?\n\s*【|【[^】]*(?:镜头|画面|摄影|运镜|场景|动作|人物|面部|情绪|声音|语音|规则|要求|注意|限制|禁止|补充)[^】]*】|\r?\n\s*(?:镜头|画面|摄影|运镜|场景|动作|camera|scene|visuals?)\s*[:：]|$)/i;

  // 1) 优先匹配显式【...台词/文案/原文...】区块标题（排除【台词与口型规则】等说明性标题），取最后一处
  const sectionHeaderRe = /【([^】]{1,28})】/g;
  const validSectionStarts: Array<{ bodyStart: number }> = [];
  let secMatch: RegExpExecArray | null;
  while ((secMatch = sectionHeaderRe.exec(raw)) !== null) {
    const title = secMatch[1].trim();
    const isRuleHeader =
      /(?:规则|要求|规范|说明|注意|限制|控制|优先级|等级|情绪|镜头|画面|同步|发音|声量|语气|禁止|一致)/.test(
        title,
      );
    const isScriptHeader =
      /(?:台词原文|文案原文|朗读原文|英文原文|英语原文|口播文案|口播台词|朗读文案|台词内容|文案内容|唯一[^】]*(?:台词|文案|原文))/.test(
        title,
      ) || /^(?:英文|英语|中文|本段|当前)?(?:台词|文案|口播|旁白|对白|原文)$/.test(title);
    if (isScriptHeader && !isRuleHeader) {
      validSectionStarts.push({ bodyStart: secMatch.index + secMatch[0].length });
    }
  }
  if (validSectionStarts.length > 0) {
    const lastSec = validSectionStarts[validSectionStarts.length - 1];
    const tail = raw.slice(lastSec.bodyStart);
    const segMatch = tail.match(new RegExp(`^[\\s\\S]*?${TRAILING_RULE_BOUNDARY_RE.source}`, 'i'));
    const body = (segMatch ? segMatch[0] : tail).replace(SUB_LABEL_PREFIX_RE, '').trim();
    if (body) return stripOuterPairQuotes(body);
  }

  // 2) 扫描所有「英语文案：/ 英文文案：/ 口播文案：/ 台词：/ 文案：/ Script:」标签，跳过规则说明中加引号引用的“英语文案：”，取最后一处真实标签
  const labelRe =
    /(?:(?:唯一)?(?:英文|英语|中文|口播|朗读|视频|本段|当前)?(?:台词原文|文案原文|朗读原文|台词内容|文案内容|朗读内容|英文原文|英语原文|口播文案|口播台词|台词|文案|对白|旁白|口播)|spoken\s*script|english\s*script|dialogue|script)\s*[:：]/gi;
  const validLabelEnds: number[] = [];
  let lblMatch: RegExpExecArray | null;
  while ((lblMatch = labelRe.exec(raw)) !== null) {
    const idx = lblMatch.index;
    const afterIdx = idx + lblMatch[0].length;
    const beforeSlice = raw.slice(Math.max(0, idx - 6), idx);
    const afterSlice = raw.slice(afterIdx, afterIdx + 24);
    // 若紧邻前置开引号（如 “英语文案：” / 「文案：」），说明是规则文本里的引用说明而非真实台词字段
    if (/["'“‘「『《（(]\s*$/.test(beforeSlice)) continue;
    // 若冒号后紧跟闭引号或中文规则谓语（如 英语文案：”后粘贴的内容...），同样跳过
    if (
      /^\s*(?:[”’」』》）)]|["']\s*(?:后|中|内|里|之后|后面|位置|区域|部分|字段|是|为|即))/.test(
        afterSlice,
      )
    ) {
      continue;
    }
    validLabelEnds.push(afterIdx);
  }
  if (validLabelEnds.length > 0) {
    const lastAfterIdx = validLabelEnds[validLabelEnds.length - 1];
    const tail = raw.slice(lastAfterIdx);
    const segMatch = tail.match(
      /^\s*([^\r\n][\s\S]*?)(?=\r?\n\s*\r?\n|\r?\n\s*(?:镜头|画面|摄影|运镜|场景|动作|camera|scene|visuals?)\s*[:：]|\r?\n\s*【|【[^】]*(?:镜头|画面|摄影|运镜|场景|动作|人物|面部|情绪|声音|语音|规则|要求|注意|限制|禁止|补充)[^】]*】|$)/i,
    );
    const body = (segMatch?.[1] || tail).trim();
    if (body) return stripOuterPairQuotes(body);
  }

  // 3) 英文/中文动词标记 says / speaks / reading / 说道: "..."（取最后一处）
  const verbRe =
    /(?:says?|speaks?|speaking|reads?|reading|utters?|说道|念道|讲道|喊道)\s*(?:aloud|the following|these words)?\s*[:：,]?\s*(?:"([^"\r\n]{3,})"|“([^”]{3,})”|「([^」]{3,})」)/gi;
  let lastVerbQuote = '';
  let vm: RegExpExecArray | null;
  while ((vm = verbRe.exec(raw)) !== null) {
    const q = (vm[1] || vm[2] || vm[3] || '').trim();
    if (q) lastVerbQuote = q;
  }
  if (lastVerbQuote) return lastVerbQuote;

  // 4) 无长篇规则框时的引号台词与纯短句兜底（避免在长篇中文规则提示词里误抓 “Bible Study” 等局部词组）
  const hasLongRuleBlocks = /【[^】]{4,}】/.test(raw) && raw.length > 260;
  if (!hasLongRuleBlocks) {
    const quotes: string[] = [];
    const re = /(?:"([^"\n]{6,}[\s\S]*?)"|“([^”]{6,})”|「([^」]{6,})」)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
      const candidate = (m[1] || m[2] || m[3] || '').trim();
      if (
        candidate &&
        !/^(?:true|false|16:9|9:16|1080p|720p)$/i.test(candidate) &&
        !/[:：]$/.test(candidate)
      ) {
        quotes.push(candidate);
      }
    }
    if (quotes.length === 1) return quotes[0];
    if (quotes.length > 1) {
      return quotes.sort((a, b) => b.length - a.length)[0];
    }
  }

  if (
    raw.length <= 260 &&
    !/[【】]|(?:镜头|画面|摄影|运镜|机位|景别|参考图|camera|cinematic|4k)/i.test(raw)
  ) {
    return raw;
  }
  return '';
}

/**
 * 口播文案对比归一化：去掉所有标点符号与空格/换行，且不区分大小写（仅保留文字与数字字符）
 */
export function normalizeScriptForCompare(script: string): string {
  return String(script || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

export interface SpokenScriptResolution {
  script: string;
  source: 'column' | 'extracted' | 'none';
}

export const SPOKEN_SCRIPT_EVENT = 'flowPoolSpokenScriptsUpdated';
const SPOKEN_SCRIPT_STORAGE_KEY = 'flowPool_explicitSpokenScripts_v1';

interface ExplicitSpokenScriptStore {
  byId: Record<string, string>;
  byTabSeg: Record<string, string>;
  bySeg: Record<string, string>;
}

let cachedScriptStore: ExplicitSpokenScriptStore | null = null;

function loadScriptStore(): ExplicitSpokenScriptStore {
  if (cachedScriptStore) return cachedScriptStore;
  const empty: ExplicitSpokenScriptStore = { byId: {}, byTabSeg: {}, bySeg: {} };
  if (typeof window === 'undefined' || !window.localStorage) {
    cachedScriptStore = empty;
    return cachedScriptStore;
  }
  try {
    const raw = window.localStorage.getItem(SPOKEN_SCRIPT_STORAGE_KEY);
    if (!raw) {
      cachedScriptStore = empty;
      return cachedScriptStore;
    }
    const parsed = JSON.parse(raw);
    cachedScriptStore = {
      byId: parsed?.byId && typeof parsed.byId === 'object' ? parsed.byId : {},
      byTabSeg: parsed?.byTabSeg && typeof parsed.byTabSeg === 'object' ? parsed.byTabSeg : {},
      bySeg: parsed?.bySeg && typeof parsed.bySeg === 'object' ? parsed.bySeg : {},
    };
  } catch {
    cachedScriptStore = empty;
  }
  return cachedScriptStore;
}

function persistScriptStore(store: ExplicitSpokenScriptStore) {
  cachedScriptStore = store;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(SPOKEN_SCRIPT_STORAGE_KEY, JSON.stringify(store));
    } catch {}
    window.dispatchEvent(new CustomEvent(SPOKEN_SCRIPT_EVENT));
  }
}

function getRowLookupSegKey(groupName?: string, imageName?: string): string {
  return (
    normalizeSuiteSegmentKey(groupName || '') ||
    normalizeSegmentKey(groupName || imageName || '')
  );
}

export interface SpokenScriptRowLike {
  id?: string;
  tabId?: string;
  groupName?: string;
  imageName?: string;
  prompt?: string;
  spokenScript?: string;
}

/**
 * 读取任务显式绑定/粘贴的「独立口播文案列」（无独立文案列时返回空字符串）
 */
export function getExplicitSpokenScript(
  row?: SpokenScriptRowLike | null,
  fallbackTabId?: string,
): string {
  if (!row) return '';
  const direct = String((row as any).spokenScript || '').trim();
  if (direct) return direct;
  const store = loadScriptStore();
  if (row.id && Object.prototype.hasOwnProperty.call(store.byId, row.id)) {
    return String(store.byId[row.id] || '').trim();
  }
  const seg = getRowLookupSegKey(row.groupName, row.imageName);
  const tabId = String(row.tabId || fallbackTabId || '').trim();
  if (tabId && seg) {
    const tabKey = `${tabId}::${seg}`;
    if (Object.prototype.hasOwnProperty.call(store.byTabSeg, tabKey)) {
      return String(store.byTabSeg[tabKey] || '').trim();
    }
  }
  if (seg && Object.prototype.hasOwnProperty.call(store.bySeg, seg)) {
    return String(store.bySeg[seg] || '').trim();
  }
  return '';
}

/**
 * 双模式获取口播文案：
 * 1. 若任务带有独立粘贴的文案列（显式 spokenScript），优先直接使用该文案列（source = 'column'）；
 * 2. 若未粘贴独立文案列，则自动从最终描述词（row.prompt）智能提取（source = 'extracted'）。
 */
export function getRowSpokenScriptInfo(
  row?: SpokenScriptRowLike | null,
  fallbackTabId?: string,
): SpokenScriptResolution {
  if (!row) return { script: '', source: 'none' };
  const explicit = getExplicitSpokenScript(row, fallbackTabId);
  if (explicit) return { script: explicit, source: 'column' };
  const extracted = extractSpokenScriptFromPrompt(row.prompt || '');
  if (extracted) return { script: extracted, source: 'extracted' };
  return { script: '', source: 'none' };
}

export function getEffectiveSpokenScript(
  row?: SpokenScriptRowLike | null,
  fallbackTabId?: string,
): string {
  return getRowSpokenScriptInfo(row, fallbackTabId).script;
}

/**
 * 保存或同步粘贴表格中的「独立文案列」：
 * - replace：覆盖当前表格时同步（若本次是 4 列无独立文案列，则自动清理旧独立文案，回退到自动提取）
 * - append：追加到末尾时同步新增行的独立文案列
 * - problem：问题片段标记/重跑时同步（若粘贴了独立文案列则更新；若未带文案列但改了描述词则清理旧覆盖）
 * - sync_only：仅将独立文案列补充/更新到当前已匹配任务（不改动任何任务状态或已有成片）
 */
export function savePastedSpokenScripts<
  T extends { id: string; tabId?: string; imageName: string; groupName: string; prompt: string },
>(
  existingRows: T[],
  pastedRows: ParsedToolkitRow[],
  fallbackTabId?: string,
  mode: 'replace' | 'append' | 'problem' | 'sync_only' = 'sync_only',
): { matchedCount: number; updatedCount: number; unmatchedCount: number } {
  const store = loadScriptStore();
  const next: ExplicitSpokenScriptStore = {
    byId: { ...store.byId },
    byTabSeg: { ...store.byTabSeg },
    bySeg: { ...store.bySeg },
  };
  const tabId = String(fallbackTabId || '').trim();
  let matchedCount = 0;
  let updatedCount = 0;
  let unmatchedCount = 0;

  if (mode === 'replace') {
    for (const r of existingRows) {
      delete next.byId[r.id];
      const seg = getRowLookupSegKey(r.groupName, r.imageName);
      const rTab = String(r.tabId || tabId).trim();
      if (rTab && seg) delete next.byTabSeg[`${rTab}::${seg}`];
    }
    if (tabId) {
      const prefix = `${tabId}::`;
      for (const k of Object.keys(next.byTabSeg)) {
        if (k.startsWith(prefix)) delete next.byTabSeg[k];
      }
    }
    for (const p of pastedRows) {
      const script = String(p.spokenScript || '').trim();
      const seg = getRowLookupSegKey(p.groupName, p.imageName);
      if (!seg) continue;
      if (script) {
        if (tabId) next.byTabSeg[`${tabId}::${seg}`] = script;
        next.bySeg[seg] = script;
        updatedCount++;
      } else {
        delete next.bySeg[seg];
      }
    }
    persistScriptStore(next);
    return { matchedCount: pastedRows.length, updatedCount, unmatchedCount: 0 };
  }

  if (mode === 'append') {
    for (const p of pastedRows) {
      const script = String(p.spokenScript || '').trim();
      const seg = getRowLookupSegKey(p.groupName, p.imageName);
      if (script && seg) {
        if (tabId) next.byTabSeg[`${tabId}::${seg}`] = script;
        next.bySeg[seg] = script;
        updatedCount++;
      }
    }
    persistScriptStore(next);
    return { matchedCount: pastedRows.length, updatedCount, unmatchedCount: 0 };
  }

  const usedIds = new Set<string>();
  for (const p of pastedRows) {
    const matched = matchPastedRowToExisting(p, existingRows, usedIds);
    const script = String(p.spokenScript || '').trim();
    if (matched) {
      usedIds.add(matched.id);
      matchedCount++;
      const rTab = String(matched.tabId || tabId).trim();
      const seg = getRowLookupSegKey(matched.groupName || p.groupName, matched.imageName || p.imageName);
      if (script) {
        next.byId[matched.id] = script;
        if (rTab && seg) next.byTabSeg[`${rTab}::${seg}`] = script;
        if (seg) next.bySeg[seg] = script;
        updatedCount++;
      } else if (mode === 'problem') {
        const nextPrompt = String(p.prompt || '').trim();
        if (nextPrompt && nextPrompt !== String(matched.prompt || '').trim()) {
          delete next.byId[matched.id];
          if (rTab && seg) delete next.byTabSeg[`${rTab}::${seg}`];
          if (seg) delete next.bySeg[seg];
        }
      }
    } else {
      unmatchedCount++;
      if (mode === 'problem' && script) {
        const seg = getRowLookupSegKey(p.groupName, p.imageName);
        if (seg) {
          if (tabId) next.byTabSeg[`${tabId}::${seg}`] = script;
          next.bySeg[seg] = script;
          updatedCount++;
        }
      }
    }
  }
  persistScriptStore(next);
  return { matchedCount, updatedCount, unmatchedCount };
}

/**
 * 单条任务弹窗编辑保存时同步独立口播文案：
 * - 若用户显式编辑了独立口播文案框（explicitInput !== undefined）：非空则保存为独立文案，清空则恢复自动提取
 * - 若用户未改动独立口播文案框但修改了描述词中的台词内容，自动清理过期的旧独立文案覆盖
 */
export function updateRowSpokenScriptOnEdit(
  row: SpokenScriptRowLike | undefined,
  nextPrompt: string,
  explicitInput: string | undefined,
  fallbackTabId?: string,
) {
  if (!row) return;
  const store = loadScriptStore();
  const next: ExplicitSpokenScriptStore = {
    byId: { ...store.byId },
    byTabSeg: { ...store.byTabSeg },
    bySeg: { ...store.bySeg },
  };
  const rTab = String(row.tabId || fallbackTabId || '').trim();
  const seg = getRowLookupSegKey(row.groupName, row.imageName);

  if (explicitInput !== undefined) {
    const trimmed = explicitInput.trim();
    if (trimmed) {
      if (row.id) next.byId[row.id] = trimmed;
      if (rTab && seg) next.byTabSeg[`${rTab}::${seg}`] = trimmed;
      if (seg) next.bySeg[seg] = trimmed;
    } else {
      if (row.id) next.byId[row.id] = '';
      if (rTab && seg) delete next.byTabSeg[`${rTab}::${seg}`];
      if (seg) delete next.bySeg[seg];
    }
    persistScriptStore(next);
    return;
  }

  const oldExtracted = normalizeScriptForCompare(extractSpokenScriptFromPrompt(row.prompt || ''));
  const newExtracted = normalizeScriptForCompare(extractSpokenScriptFromPrompt(nextPrompt || ''));
  if (newExtracted && newExtracted !== oldExtracted) {
    if (row.id) delete next.byId[row.id];
    if (rTab && seg) delete next.byTabSeg[`${rTab}::${seg}`];
    if (seg) delete next.bySeg[seg];
    persistScriptStore(next);
  }
}


