import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import './BrowserSwitcher.css';
import { invoke } from '#preload';
type BrowserRow = { id: string; pid?: number; windowId?: number; name: string; title: string; icon?: string; active: boolean; email?: string; tags?: string[]; duplicates?: string[]; taskStatus?: string; ffGrouped?: boolean; ffContainerCount?: number };
type PreviewQuality = 'low' | 'std' | 'high';
type PreviewPrefs = { enabled: boolean; width: number; quality: PreviewQuality; hoverOnly: boolean };
type SplitSettings = { enabled: boolean; groups: string[] };
type PreviewView = { src?: string; seq: number; state: string; error?: string };
const api = {
    showContextMenu: (state: any) => invoke('browsers:context-menu', state),
    addGroup: (ids: string[], group: string, addGroup: boolean) => invoke('browsers:add-group', ids, group, addGroup),
    copyAccountField: (id: string, field: string) => invoke('browsers:copy-account-field', id, field),
    setCopyButtons: (enabled: boolean) => invoke('browsers:set-copy-buttons', enabled),
    setWrapColumns: (enabled: boolean) => invoke('browsers:set-wrap-columns', enabled),
    setMiniDisplay: (patch: { rowsPerColumn?: number; showFirefoxContainers?: boolean }) => invoke('browsers:set-mini-display', patch),
    listBrowserWindows: () => invoke('browsers:list'),
    activateBrowserWindow: (id: string) => invoke('browsers:activate', id),
    closeBrowserWindows: (ids: string[]) => invoke('browsers:close-windows', ids),
    restartBrowserWindow: (id: string) => invoke('browsers:restart-one', id),
    requestBrowserPermission: () => invoke('browsers:permission'),
    closeBrowserSwitcher: () => invoke('browsers:close'),
    getBrowserLayout: () => invoke('browsers:get-layout'),
    showMainWindow: () => invoke('browsers:show-main'),
    setInteractiveBounds: (rectangles: Array<{ x: number; y: number; width: number; height: number }>) => invoke('browsers:interactive-bounds', rectangles),
    dragMove: (delta: { dx: number; dy: number }) => invoke('browsers:drag-move', delta),
    resizeBrowserSwitcher: (layout: { count: number; expanded: boolean; orientation: 'horizontal' | 'vertical'; preview: { mode: 'off' | 'inline' | 'hover'; width: number }; showCopyButtons: boolean; wrapColumns: boolean; rowsPerColumn: number }) => invoke('browsers:resize', layout),
    setPreview: (patch: Partial<PreviewPrefs>) => invoke('browsers:set-preview', patch),
    setSplit: (split: Partial<SplitSettings>) => invoke('browsers:set-split', split),
    setSystemCapture: (enabled: boolean) => invoke('browsers:set-system-capture', enabled),
    requestScreenPermission: () => invoke('browsers:screen-permission'),
    previewFrames: (items: any[]) => invoke('browsers:preview-frames', items),
    openViewer: (id: string) => invoke('browsers:open-viewer', id),
    skipFlow: (payload: { rowId?: string; pid?: number; email?: string; markAbnormal?: boolean }) => invoke('browsers:skip-flow', payload),
};
/** 与主进程 QUALITY_PRESETS 保持一致：帧率 / JPEG 质量 / 相对“格子物理像素”（宽度 × 屏幕倍率）的倍数 */
const QUALITY: Record<PreviewQuality, { fps: number; quality: number; scale: number; label: string }> = {
    low: { fps: 1, quality: 60, scale: 0.75, label: '省流' },
    std: { fps: 4, quality: 80, scale: 1, label: '标准' },
    high: { fps: 8, quality: 88, scale: 1.5, label: '高清' },
};
/** 请求的画面像素宽度：Retina 屏按 2 倍像素取图，否则画面会发虚 */
const frameWidth = (cssWidth: number, quality: PreviewQuality) => Math.round(cssWidth * Math.min(2, window.devicePixelRatio || 1) * QUALITY[quality].scale);
const SIZES: Array<[string, number]> = [['小', 160], ['中', 240], ['大', 320], ['特大', 420]];
const DEFAULT_PREVIEW: PreviewPrefs = { enabled: false, width: 160, quality: 'std', hoverOnly: false };
const TASK_BADGE: Record<string, { text: string; className: string }> = {
    running: { text: '登录中', className: 'running' },
    waiting: { text: '排队中', className: 'waiting' },
    waiting_for_action: { text: '需人工处理', className: 'action' },
    success: { text: '已登录', className: 'success' },
    error: { text: '失败', className: 'error' },
};
function previewStateText(view?: PreviewView) {
    switch (view?.state) {
        case 'no-port': return '此窗口暂无画面\n重新打开浏览器后显示';
        case 'need-permission': return '需要「屏幕录制」权限\n在 ⋯ 面板中授权';
        case 'paused': return '已暂停（锁屏中）';
        case 'error': return view.error ? `画面连接失败：${view.error}\n自动重试中…` : '画面连接失败，自动重试中…';
        case 'capture': return '正在截图…';
        default: return '画面连接中…';
    }
}
export default function BrowserSwitcher() {
    const [windows, setWindows] = useState<BrowserRow[]>([]);
    const [trusted, setTrusted] = useState(true);
    const [needsPermission, setNeedsPermission] = useState(false);
    const [error, setError] = useState('');
    const [marks, setMarks] = useState<Record<string, boolean>>({});
    const [{ selected, previous }, setSelection] = useState<{ selected: string | null; previous: string | null }>({ selected: null, previous: null });
    const [orientation, setOrientation] = useState<'horizontal' | 'vertical'>('horizontal');
    const [layoutReady, setLayoutReady] = useState(false);
    const [showTools, setShowTools] = useState(false);
    const [hovered, setHovered] = useState<BrowserRow | null>(null);
    // 悬浮提示跟随鼠标：记录指针坐标，渲染后按实际尺寸夹取在窗口可见范围内
    const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null);
    const tooltipRef = useRef<HTMLDivElement>(null);
    // 当前 mini 的分组、画面与拆分设置
    const [dockGroup, setDockGroup] = useState<string | undefined>();
    const [dockKey, setDockKey] = useState('main');
    const [preview, setPreviewState] = useState<PreviewPrefs>(DEFAULT_PREVIEW);
    const [split, setSplitState] = useState<SplitSettings>({ enabled: false, groups: [] });
    const [allGroups, setAllGroups] = useState<string[]>([]);
    const [systemCapture, setSystemCaptureState] = useState(false);
    const [showCopyButtons, setShowCopyButtons] = useState(false);
    const [wrapColumns, setWrapColumns] = useState(false);
    const [rowsPerColumn, setRowsPerColumn] = useState(6);
    const [showFirefoxContainers, setShowFirefoxContainers] = useState(false);
    const [copied, setCopied] = useState('');
    const [screenPermission, setScreenPermission] = useState('granted');
    const [frames, setFrames] = useState<Record<string, PreviewView>>({});
    const hoverPreviewRef = useRef<HTMLDivElement>(null);
    const previewMode: 'off' | 'inline' | 'hover' = !preview.enabled ? 'off' : preview.hoverOnly ? 'hover' : 'inline';
    const previewWidth = preview.width;
    const previewHeight = Math.round(preview.width * 0.625);
    useLayoutEffect(() => {
        const tip = tooltipRef.current;
        if (!tip || !hovered) return;
        const gap = 12;
        const { width, height } = tip.getBoundingClientRect();
        const vw = window.innerWidth, vh = window.innerHeight;
        const px = pointer?.x ?? vw / 2, py = pointer?.y ?? 0;
        let left = px + gap;
        if (left + width > vw - 4) left = px - gap - width;
        left = Math.max(4, Math.min(left, vw - width - 4));
        // 优先显示在鼠标上方，空间不够再放下方
        let top = py - gap - height;
        if (top < 4) top = py + gap;
        top = Math.max(4, Math.min(top, vh - height - 4));
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
    }, [hovered, pointer]);
    // 悬停画面：横向显示在图标上方，竖向显示在图标左侧
    useLayoutEffect(() => {
        const box = hoverPreviewRef.current;
        if (!box || !hovered) return;
        const row = document.querySelector(`.switcher-row[data-id="${CSS.escape(hovered.id)}"]`);
        if (!row) return;
        const rect = row.getBoundingClientRect();
        const { width, height } = box.getBoundingClientRect();
        const vw = window.innerWidth, vh = window.innerHeight;
        let left: number, top: number;
        if (orientation === 'horizontal') { left = rect.left + rect.width / 2 - width / 2; top = rect.top - height - 10; }
        else { left = rect.left - width - 12; top = rect.top + rect.height / 2 - height / 2; }
        box.style.left = `${Math.max(4, Math.min(left, vw - width - 4))}px`;
        box.style.top = `${Math.max(4, Math.min(top, vh - height - 4))}px`;
    }, [hovered, orientation, previewMode, previewWidth, frames]);
    const [busy, setBusy] = useState(false);
    const [checked, setChecked] = useState<Record<string, boolean>>({});
    const [closing, setClosing] = useState<BrowserRow[]>([]);
    const [notice, setNotice] = useState('');
    // 防误触：记录当前展开快捷跳过菜单的窗口 id，以及待二次确认的动作 ('skip' | 'abnormal')
    const [skipMenuRowId, setSkipMenuRowId] = useState<string | null>(null);
    const [skipConfirm, setSkipConfirm] = useState<{ rowId: string; mode: 'skip' | 'abnormal' } | null>(null);
    const order = useRef<string[]>([]);
    const lastSeenRows = useRef(new Map<string, { row: BrowserRow; at: number }>());
    const switching = useRef(false);
    const applyLayout = useCallback((layout: any, withOrientation: boolean) => {
        if (!layout) return;
        if (withOrientation) setOrientation(layout.orientation === 'vertical' ? 'vertical' : 'horizontal');
        setDockKey(layout.key || 'main');
        setDockGroup(layout.group);
        if (layout.preview) setPreviewState(layout.preview);
        if (layout.split) setSplitState(layout.split);
        if (Array.isArray(layout.groups)) setAllGroups(layout.groups);
        setSystemCaptureState(Boolean(layout.systemCapture));
        setShowCopyButtons(Boolean(layout.showCopyButtons));
        setWrapColumns(Boolean(layout.wrapColumns));
        setRowsPerColumn(Number(layout.rowsPerColumn) || 6);
        setShowFirefoxContainers(Boolean(layout.showFirefoxContainers));
        if (layout.screenPermission) setScreenPermission(layout.screenPermission);
    }, []);
    const reloadLayout = useCallback(() => api.getBrowserLayout().then(layout => applyLayout(layout, false)).catch(console.error), [applyLayout]);
    useEffect(() => {
        document.body.classList.add('browser-switcher-body');
        let alive = true;
        let timer: ReturnType<typeof setTimeout>;
        api.getBrowserLayout().then(layout => { if (alive) { applyLayout(layout, true); setLayoutReady(true); } }).catch(() => { if (alive) setLayoutReady(true); });
        async function refresh() {
            try {
                if (!switching.current) {
                    const result = await api.listBrowserWindows();
                    if (!alive) return;
                    setTrusted(result.trusted !== false);
                    if (result.trusted !== false) setNeedsPermission(false);
                    if (result.error || !Array.isArray(result.windows)) throw new Error(result.error || '窗口列表暂时不可用');
                    const now = Date.now();
                    const seen = lastSeenRows.current;
                    for (const row of result.windows as BrowserRow[]) seen.set(row.id, { row, at: now });
                    for (const [id, entry] of seen) if (now - entry.at > 3000) seen.delete(id);
                    const rows = [...seen.values()].map(entry => entry.row);
                    // 原生枚举可能暂时漏掉窗口，保留其顺序，重新出现时不移到末尾。
                    rows.forEach(row => { if (!order.current.includes(row.id)) order.current.push(row.id); });
                    rows.sort((a, b) => order.current.indexOf(a.id) - order.current.indexOf(b.id));
                    setWindows(rows);
                    setChecked(current => Object.fromEntries(Object.entries(current).filter(([id]) => rows.some(row => row.id === id))));
                    setMarks(current => Object.fromEntries(Object.entries(current).filter(([id]) => rows.some(row => row.id === id))));
                    setFrames(current => Object.fromEntries(Object.entries(current).filter(([id]) => rows.some(row => row.id === id))));
                    const active = rows.find(row => row.active);
                    setSelection(current => {
                        const exists = (id: string | null) => rows.some(row => row.id === id);
                        const next = active?.id || (exists(current.selected) ? current.selected : null);
                        const previous = next && next !== current.selected ? current.selected : current.previous;
                        return { selected: next, previous: exists(previous) ? previous : null };
                    });
                }
            } catch (e) { if (alive) setError(e.message); }
            if (alive) timer = setTimeout(refresh, 500);
        }
        refresh();
        return () => { alive = false; clearTimeout(timer); document.body.classList.remove('browser-switcher-body'); };
    }, [applyLayout]);
    // ---------- 浏览器画面拉取 ----------
    const windowsRef = useRef(windows); windowsRef.current = windows;
    const hoveredRef = useRef(hovered); hoveredRef.current = hovered;
    const seqRef = useRef<Record<string, number>>({});
    const kickRef = useRef<() => void>(() => {});
    useEffect(() => {
        if (previewMode === 'off') { setFrames({}); seqRef.current = {}; return; }
        let alive = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let running = false;
        const preset = QUALITY[preview.quality];
        const visibleRows = () => {
            if (previewMode === 'hover') return hoveredRef.current ? windowsRef.current.filter(row => row.id === hoveredRef.current!.id) : [];
            // 只拉取悬浮栏可见范围内的画面，滚动出去的自动暂停
            const container = document.querySelector('.switcher-windows')?.getBoundingClientRect();
            if (!container) return [];
            return windowsRef.current.filter(row => {
                const element = document.querySelector(`.switcher-row[data-id="${CSS.escape(row.id)}"]`);
                if (!element) return false;
                const rect = element.getBoundingClientRect();
                return rect.right > container.left && rect.left < container.right && rect.bottom > container.top && rect.top < container.bottom;
            });
        };
        const tick = async () => {
            if (!alive || running) return;
            running = true;
            clearTimeout(timer);
            try {
                const rows = document.visibilityState === 'visible' ? visibleRows().filter(row => row.pid && !row.ffGrouped) : [];
                if (rows.length) {
                    const items = rows.map(row => ({ key: row.id, pid: row.pid, windowId: row.windowId, width: frameWidth(preview.width, preview.quality), fps: preset.fps, quality: preset.quality, seq: seqRef.current[row.id] || 0 }));
                    const result = await api.previewFrames(items);
                    if (!alive) return;
                    setFrames(current => {
                        const next = { ...current };
                        for (const row of rows) {
                            const item = result?.[row.id];
                            if (!item) continue;
                            const previous = current[row.id];
                            if (item.frame?.data) seqRef.current[row.id] = item.frame.seq;
                            next[row.id] = { src: item.frame?.data ? `data:image/jpeg;base64,${item.frame.data}` : previous?.src, seq: item.seq, state: item.state, error: item.error };
                        }
                        return next;
                    });
                }
            } catch (e) { console.error('[MiniPreview]', e); }
            finally {
                running = false;
                if (alive) timer = setTimeout(tick, Math.max(100, Math.round(1000 / preset.fps)));
            }
        };
        kickRef.current = () => { if (!running) void tick(); };
        void tick();
        const onVisible = () => { if (document.visibilityState === 'visible') kickRef.current(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => { alive = false; clearTimeout(timer); kickRef.current = () => {}; document.removeEventListener('visibilitychange', onVisible); };
    }, [previewMode, preview.quality, preview.width]);
    // 悬停模式：鼠标移到图标上立刻拉一帧，不等下一个周期
    useEffect(() => { if (previewMode === 'hover' && hovered) kickRef.current(); }, [hovered, previewMode]);
    const updatePreview = async (patch: Partial<PreviewPrefs>) => {
        setPreviewState(current => ({ ...current, ...patch }));
        try { const saved = await api.setPreview(patch); if (saved) setPreviewState(saved); } catch (e) { setError(e.message); }
    };
    const updateSplit = async (patch: Partial<SplitSettings>) => {
        setSplitState(current => ({ ...current, ...patch }));
        try { const saved = await api.setSplit(patch); if (saved) setSplitState(saved); } catch (e) { setError(e.message); }
    };
    const openViewer = async (row: BrowserRow) => {
        try { const result = await api.openViewer(row.id); if (result?.error) setError(result.error); } catch (e) { setError(e.message); }
    };
    const skipRow = async (row: BrowserRow, markAbnormal: boolean) => {
        if (switching.current) return;
        switching.current = true; setBusy(true); setError(''); setNotice('');
        try {
            const res = await api.skipFlow({ rowId: row.id, pid: row.pid, email: row.email, markAbnormal });
            if (res?.error) setError(res.error);
            else if (res?.ok === false) setError(res.message || '跳过失败');
            else if (res?.message) setNotice(res.message);
        } catch (e: any) {
            setError(e?.message || String(e));
        } finally {
            switching.current = false; setBusy(false);
        }
    };
    const activate = async (row: BrowserRow) => {
        if (switching.current) return;
        switching.current = true; setBusy(true); setError('');
        try {
            const result = await api.activateBrowserWindow(row.id);
            if (result.error) setError(result.error);
            else if (result.trusted === false) { setTrusted(false); setNeedsPermission(true); }
            else if (result.ok) {
                setSelection(current => current.selected === row.id ? current : { selected: row.id, previous: current.selected });
                setNeedsPermission(false);
            }
        } catch (e) { setError(e.message); }
        finally { switching.current = false; setBusy(false); }
    };
    const closeWindows = async (targets: BrowserRow[] = closing) => {
        if (!targets.length || switching.current) return;
        switching.current = true; setBusy(true); setError(''); setNotice('');
        try {
            const result = await api.closeBrowserWindows(targets.map(row => row.id));
            if (result.error) setError(result.error);
            else if (result.trusted === false) { setTrusted(false); setNeedsPermission(true); }
            else {
                setClosing([]);
                if (!result.failed?.length) { setShowTools(false); setNeedsPermission(false); }
                setNotice(`已请求关闭 ${result.requested?.length || 0} 个窗口${result.failed?.length ? `，${result.failed.length} 个未能关闭` : ''}。`);
                setChecked({});
            }
        } catch (e) { setError(e.message); }
        finally { switching.current = false; setBusy(false); }
    };
    useEffect(() => {
        if (!layoutReady) return;
        api.resizeBrowserSwitcher({ orientation, count: windows.length, expanded: showTools || needsPermission || Boolean(error) || closing.length > 0, preview: { mode: previewMode, width: previewWidth }, showCopyButtons, wrapColumns, rowsPerColumn }).catch(console.error);
    }, [windows.length, showTools, needsPermission, trusted, error, closing.length, orientation, layoutReady, previewMode, previewWidth, showCopyButtons, wrapColumns, rowsPerColumn]);
    useEffect(() => {
        const update = () => {
            const rectangles = Array.from(document.querySelectorAll('.dock-rail, .dock-panel')).map(element => {
                const rect = element.getBoundingClientRect();
                return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
            });
            api.setInteractiveBounds(rectangles).catch(console.error);
        };
        const observer = new ResizeObserver(update);
        document.querySelectorAll('.dock-rail, .dock-panel').forEach(element => observer.observe(element));
        const frame = requestAnimationFrame(update);
        window.addEventListener('resize', update);
        // 滚动不会触发 ResizeObserver，也要更新原生窗口的鼠标命中范围。
        document.addEventListener('scroll', update, true);
        return () => { observer.disconnect(); cancelAnimationFrame(frame); window.removeEventListener('resize', update); document.removeEventListener('scroll', update, true); };
    }, [orientation, showTools, needsPermission, error, closing.length, layoutReady, previewMode, previewWidth]);
    const selectedRows = windows.filter(row => !row.ffGrouped && checked[row.id]);
    const selectableRows = windows.filter(row => !row.ffGrouped);
    const hasSelection = selectedRows.length > 0;
    const completedRows = windows.filter(row => !row.ffGrouped && marks[row.id]);
    const openMenu = async (row?: BrowserRow) => {
        setHovered(null);
        try {
            const result = await api.showContextMenu({ rowId: row?.id, checked: row ? Boolean(checked[row.id]) : false, marked: row ? Boolean(marks[row.id]) : false, completedCount: completedRows.length, selectedCount: selectedRows.length });
            if (!result) return;
            const needsIdle = ['restart-one', 'close-one', 'close-completed', 'close-selected', 'group-one', 'group'].includes(result.action);
            if (needsIdle && switching.current) { setError('正在处理窗口操作，请稍后重试。'); return; }
            switch (result.action) {
                case 'skip-abnormal': if (row) await skipRow(row, true); break;
                case 'skip-only': if (row) await skipRow(row, false); break;
                case 'mark': if (row) setMarks(current => ({ ...current, [row.id]: !current[row.id] })); break;
                case 'restart-one': {
                    if (!row) break;
                    switching.current = true; setBusy(true);
                    try {
                        const response = await api.restartBrowserWindow(row.id);
                        if (response.error) setError(response.error);
                        else setNotice('当前账号的浏览器已重新打开。');
                    } finally { switching.current = false; setBusy(false); }
                    break;
                }
                case 'close-one': if (row) await closeWindows([row]); break;
                case 'close-completed': await closeWindows(completedRows); break;
                case 'close-selected': await closeWindows(selectedRows); break;
                case 'select-one': if (row) setChecked(current => ({ ...current, [row.id]: !current[row.id] })); break;
                case 'select-all': setChecked(Object.fromEntries(windows.map(item => [item.id, true]))); break;
                case 'clear-selection': setChecked({}); break;
                case 'clear-marks': setMarks({}); break;
                case 'horizontal': setOrientation('horizontal'); break;
                case 'vertical': setOrientation('vertical'); break;
                case 'close-dock': await api.closeBrowserSwitcher(); break;
                case 'reload-layout': await reloadLayout(); break;
                case 'open-settings': await reloadLayout(); setShowTools(true); break;
                case 'group-one':
                case 'group': {
                    const targets = result.action === 'group-one' ? (row ? [row] : []) : selectedRows;
                    switching.current = true; setBusy(true);
                    try {
                        const response = await api.addGroup(targets.map(item => item.id), result.group, result.addGroup === true);
                        if (response.error) setError(response.error);
                        else { setNotice(`已将 ${response.count} 个账号${result.addGroup ? '添加' : '移动'}到「${result.group}」。`); }
                    } finally { switching.current = false; setBusy(false); }
                    break;
                }
            }
        } catch (error) { setError(error.message); }
    };
    const next = windows.find((row, i) => !marks[row.id] && i > windows.findIndex(item => item.id === selected)) || windows.find(row => !marks[row.id]);
    const dockTitle = dockGroup || (split.enabled && dockKey === 'main' ? '其他窗口' : '');
    const renderPreviewBody = (row: BrowserRow) => {
        if (row.ffGrouped) return <div className="preview-placeholder">🦊 {row.name}<br />{row.ffContainerCount} 个容器已合并<br />开启分开展示后查看各容器</div>;
        const view = frames[row.id];
        const badge = row.taskStatus ? TASK_BADGE[row.taskStatus] : undefined;
        return <>
            {view?.src ? <img src={view.src} alt="" draggable={false} /> : <div className="preview-placeholder">{previewStateText(view)}</div>}
            <div className="preview-caption">
                <span className="preview-email">{row.email || row.name}</span>
                <span className="preview-groups" title={(row.tags || []).join('、')} onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} onWheel={event => { event.stopPropagation(); event.currentTarget.scrollLeft += event.deltaY || event.deltaX; }}>
                    {[...(row.tags || [])].reverse().map(tag => <i key={tag}>{tag}</i>)}
                </span>
                {badge && <b className={`preview-badge ${badge.className}`}>{badge.text}</b>}
            </div>
        </>;
    };
    const hoverRow = previewMode === 'hover' && hovered ? windows.find(row => row.id === hovered.id) : undefined;
    return <section
        className={`browser-switcher dock-mode ${orientation} ${hasSelection ? 'managing' : ''} ${previewMode === 'inline' ? 'with-previews' : ''} ${showCopyButtons ? 'with-copy-buttons' : ''} ${orientation === 'vertical' && wrapColumns ? 'wrap-columns' : ''}`}
        style={{ ['--pw' as any]: `${previewWidth}px`, ['--ph' as any]: `${previewHeight}px`, ['--rows-per-column' as any]: rowsPerColumn }}
        aria-label="浏览器悬浮 Dock" onContextMenu={event => { event.preventDefault(); openMenu(); }}>
        {hovered && previewMode === 'off' && <div ref={tooltipRef} className="dock-tooltip" role="tooltip">
            <strong>{hovered.email || hovered.name}</strong>
            {hovered.duplicates?.length
                ? <em className="dock-tooltip-warn">⚠ {hovered.duplicates.length} 条重复账号</em>
                : hovered.tags && <div className="dock-tooltip-tags">{hovered.tags.length ? hovered.tags.map(tag => <i key={tag}>{tag}</i>) : <i className="empty">无标签</i>}</div>}
            <span>{hovered.title || '未命名窗口'}</span>
        </div>}
        {hoverRow && <div ref={hoverPreviewRef} className="dock-hover-preview" style={{ width: previewWidth }}>
            <div className="switcher-preview" style={{ height: previewHeight }}>{renderPreviewBody(hoverRow)}</div>
            <span className="dock-hover-title">{hoverRow.title || '未命名窗口'}</span>
        </div>}
        {(error || showTools || needsPermission || closing.length > 0) && <div className="dock-panel">
            <button className="dock-panel-dismiss" aria-label="收起管理面板" title="收起，只保留图标栏" onClick={() => { setShowTools(false); setNeedsPermission(false); setError(''); setClosing([]); setChecked({}); }}>×</button>
            {needsPermission && !trusted && <div className="switcher-message"><strong>需要辅助功能权限</strong><p>允许 Hedra（开发时为 Electron）控制电脑；若出现 browser-windows 也请勾选，授权后可切换和关闭 Hedra 浏览器窗口。</p><button onClick={() => api.requestBrowserPermission().catch(e => setError(e.message))}>打开权限设置</button></div>}
            {error && <div className="switcher-error" role="alert">{error}<button onClick={() => setError('')}>×</button></div>}
            {showTools && <>
                <div className="dock-panel-heading"><strong>{dockGroup ? `「${dockGroup}」窗口管理` : 'Hedra 窗口管理'}</strong><span>{windows.length} 个窗口 · {completedRows.length} 已完成 · {selectedRows.length} 已选</span></div>
                <div className="dock-orientation" role="group" aria-label="悬浮栏方向"><button aria-pressed={orientation === 'horizontal'} onClick={() => setOrientation('horizontal')}>横向显示</button><button aria-pressed={orientation === 'vertical'} onClick={() => setOrientation('vertical')}>竖向显示</button></div>
                <label className="dock-setting-check"><input type="checkbox" checked={wrapColumns} onChange={async e => { const enabled = e.target.checked; setWrapColumns(enabled); await api.setWrapColumns(enabled).catch(error => setError(error.message)); }} />竖向放不下时自动向右换列</label>
                {wrapColumns && <label className="dock-setting-check">每列最多 <input aria-label="每列最多窗口数" type="number" min={1} max={30} value={rowsPerColumn} style={{ width: 48, margin: '0 5px' }} onChange={e => { const n = Math.max(1, Math.min(30, Number(e.target.value) || 1)); setRowsPerColumn(n); void api.setMiniDisplay({ rowsPerColumn: n }).catch(error => setError(error.message)); }} /> 个；最多显示 3 列，其余横向滚动</label>}
                <label className="dock-setting-check"><input type="checkbox" checked={showFirefoxContainers} onChange={async e => { const enabled = e.target.checked; setShowFirefoxContainers(enabled); try { await api.setMiniDisplay({ showFirefoxContainers: enabled }); lastSeenRows.current.clear(); order.current = []; setWindows([]); setChecked({}); setMarks({}); } catch (error) { setError(error.message); } }} />分开展示 Firefox 多容器</label>
                <div className="switcher-batch"><label><input type="checkbox" aria-label="全选浏览器窗口" checked={selectableRows.length > 0 && selectedRows.length === selectableRows.length} onChange={e => setChecked(e.target.checked ? Object.fromEntries(selectableRows.map(row => [row.id, true])) : {})} />全选</label><button disabled={!selectedRows.length || busy} onClick={() => setClosing(selectedRows)}>关闭所选 {selectedRows.length || ''}</button><button disabled={!completedRows.length || busy} onClick={() => setClosing(completedRows)}>关闭已完成</button><button disabled={!selectedRows.length} onClick={() => setChecked({})}>清空选择</button><button disabled={!completedRows.length} onClick={() => setMarks({})}>清空标记</button><button disabled={!selectedRows.length || busy} onClick={() => openMenu()}>快速分组</button></div>
                <div className="dock-section" aria-label="浏览器画面设置">
                    <div className="dock-section-title"><strong>浏览器画面</strong><label><input type="checkbox" checked={preview.enabled} onChange={e => updatePreview({ enabled: e.target.checked })} />显示画面</label></div>
                    {preview.enabled && <>
                        <div className="dock-setting-row"><span>大小</span>
                            <div className="dock-chips">{SIZES.map(([label, width]) => <button key={width} aria-pressed={preview.width === width} onClick={() => updatePreview({ width })}>{label}</button>)}</div>
                            <input type="range" min={120} max={560} step={10} value={preview.width} aria-label="画面宽度" onChange={e => setPreviewState(current => ({ ...current, width: Number(e.target.value) }))} onMouseUp={e => updatePreview({ width: Number((e.target as HTMLInputElement).value) })} onKeyUp={e => updatePreview({ width: Number((e.target as HTMLInputElement).value) })} />
                            <em>{preview.width}px</em>
                        </div>
                        <div className="dock-setting-row"><span>清晰度</span>
                            <div className="dock-chips">{(Object.keys(QUALITY) as PreviewQuality[]).map(quality => <button key={quality} aria-pressed={preview.quality === quality} title={`约 ${QUALITY[quality].fps} 帧/秒`} onClick={() => updatePreview({ quality })}>{QUALITY[quality].label}</button>)}</div>
                        </div>
                        <label className="dock-setting-check"><input type="checkbox" checked={preview.hoverOnly} onChange={e => updatePreview({ hoverOnly: e.target.checked })} />仅鼠标悬停在图标上时显示画面</label>
                        <label className="dock-setting-check"><input type="checkbox" checked={systemCapture} onChange={async e => { const enabled = e.target.checked; setSystemCaptureState(enabled); await api.setSystemCapture(enabled).catch(console.error); }} />没有画面的旧窗口用系统截图（约 2.5 秒刷新，需要屏幕录制权限）</label>
                        {systemCapture && screenPermission !== 'granted' && <button className="dock-link" onClick={async () => { const status = await api.requestScreenPermission().catch(() => null); if (status) setScreenPermission(status); }}>授权屏幕录制</button>}
                        <p className="dock-hint">单击画面切到真实浏览器；双击或点 ⤢ 打开大预览，可直接点击、滚动和输入。</p>
                    </>}
                </div>
                <div className="dock-section" aria-label="按分组拆分 mini">
                    <div className="dock-section-title"><strong>按分组拆分 mini</strong><label><input type="checkbox" checked={split.enabled} onChange={e => updateSplit({ enabled: e.target.checked })} />启用</label></div>
                    {split.enabled && <>
                        {allGroups.length ? <div className="dock-group-list">{allGroups.map(group => <label key={group}><input type="checkbox" checked={split.groups.includes(group)} onChange={e => updateSplit({ groups: e.target.checked ? [...split.groups, group] : split.groups.filter(item => item !== group) })} />{group}</label>)}</div> : <p className="dock-hint">请先在主界面添加分组。</p>}
                        <p className="dock-hint">勾选的分组各自显示为一个 mini；同时属于多个勾选分组的账号在每个 mini 中都会出现；其余窗口留在主 mini。</p>
                    </>}
                </div>
                <label className="dock-setting-check"><input type="checkbox" checked={showCopyButtons} onChange={async e => { const enabled = e.target.checked; setShowCopyButtons(enabled); await api.setCopyButtons(enabled).catch(error => setError(error.message)); }} />显示账号信息快捷复制按钮</label>
                <button className="dock-hide" onClick={() => api.closeBrowserSwitcher()}>{dockGroup ? '隐藏这个分组 mini' : '隐藏悬浮栏'}</button>
                {notice && <div className="switcher-notice" role="status">{notice}</div>}
            </>}
            {closing.length > 0 && <div className="switcher-confirm" role="dialog" aria-label="确认关闭浏览器窗口"><strong>关闭这 {closing.length} 个窗口？</strong><ul>{closing.map(row => <li key={row.id}>{row.name} · {row.title || '未命名窗口'}{!windows.some(item => item.id === row.id) && '（已关闭）'}</li>)}</ul><p>独立账号浏览器按主程序方式关闭，包括该账号的其他窗口和标签页；系统浏览器只关闭所选窗口。</p><div><button disabled={busy} onClick={() => setClosing([])}>取消</button><button disabled={busy} onClick={() => closeWindows()}>{busy ? '正在关闭…' : `确认关闭 ${closing.length} 个窗口`}</button></div></div>}
        </div>}
        <div className="dock-rail">
            {dockTitle && <div className="dock-title" title={dockGroup ? `分组：${dockGroup}` : '未拆分到分组 mini 的窗口'}>{dockTitle} · {windows.length}</div>}
            <div className="dock-grip" title="按住拖动悬浮栏" aria-label="拖动悬浮栏" onMouseDown={event => {
                if (event.button !== 0) return;
                let lastX = event.screenX;
                let lastY = event.screenY;
                const onMove = (e: MouseEvent) => {
                    const dx = e.screenX - lastX;
                    const dy = e.screenY - lastY;
                    if (dx === 0 && dy === 0) return;
                    lastX = e.screenX;
                    lastY = e.screenY;
                    void api.dragMove({ dx, dy });
                };
                const onUp = () => {
                    window.removeEventListener('mousemove', onMove, true);
                    window.removeEventListener('mouseup', onUp, true);
                };
                window.addEventListener('mousemove', onMove, true);
                window.addEventListener('mouseup', onUp, true);
            }}>⠿</div>
            <div className="switcher-windows" onScroll={() => kickRef.current()} onWheel={event => { if ((orientation === 'horizontal' || wrapColumns) && Math.abs(event.deltaY) > Math.abs(event.deltaX)) event.currentTarget.scrollLeft += event.deltaY; }}>
                {!windows.length && !error && <div className="dock-empty">{orientation === 'vertical' ? '从 Hedra 打开浏览器' : '请从 Hedra 打开浏览器'}</div>}
                {windows.map((row, index) => <div key={row.id} data-id={row.id} className={`switcher-row ${selected === row.id ? 'selected' : previous === row.id ? 'previous' : ''} ${marks[row.id] ? 'done' : ''} ${checked[row.id] ? 'checked' : ''} ${row.taskStatus === 'waiting_for_action' ? 'needs-action' : ''}`} onMouseEnter={event => { setPointer({ x: event.clientX, y: event.clientY }); setHovered(row); }} onMouseMove={event => setPointer({ x: event.clientX, y: event.clientY })} onMouseLeave={() => { setHovered(null); setPointer(null); if (skipMenuRowId === row.id) setSkipMenuRowId(null); if (skipConfirm?.rowId === row.id) setSkipConfirm(null); }} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); openMenu(row.ffGrouped ? undefined : row); }}>
                    {hasSelection && !row.ffGrouped && <input className="switcher-select" type="checkbox" aria-label={`选择 ${row.name} 窗口 ${index + 1}`} checked={Boolean(checked[row.id])} onChange={event => setChecked(current => ({ ...current, [row.id]: event.target.checked }))} />}
                    <button className="switcher-window" aria-disabled={busy} aria-pressed={selected === row.id} aria-label={`切换到 ${row.name} 窗口 ${index + 1}：${row.title}`} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); openMenu(row.ffGrouped ? undefined : row); }} onFocus={() => setHovered(row)} onBlur={() => setHovered(null)} onClick={event => {
                        if (!row.ffGrouped && (event.metaKey || event.ctrlKey || event.shiftKey)) { setChecked(current => ({ ...current, [row.id]: !current[row.id] })); }
                        else activate(row);
                    }}>
                        <span className="switcher-icon">{row.icon ? <img src={row.icon} alt="" /> : <span className="dock-fallback-icon">{row.ffGrouped ? '🦊' : '🌐'}</span>}<b>{row.ffGrouped ? `${row.ffContainerCount}个` : index + 1}</b></span>
                    </button>
                    {showCopyButtons && row.email && <div className="switcher-copy-actions">{([['email', '账号'], ['password', '密码'], ['totp', '验证码']] as const).map(([field, label]) => <button key={field} title={`复制${label}`} aria-label={`复制 ${row.email || row.name} 的${label}`} onClick={async event => {
                        event.stopPropagation();
                        try {
                            const response = await api.copyAccountField(row.id, field);
                            if (response.error) setError(response.error);
                            else { const key = `${row.id}:${field}`; setCopied(key); setTimeout(() => setCopied(current => current === key ? '' : current), 1500); }
                        } catch (error) { setError(error.message); }
                    }}>{copied === `${row.id}:${field}` ? '已复制' : label}</button>)}</div>}
                    {previewMode === 'inline' && <div className="switcher-preview" role="button" tabIndex={-1} title={`单击切换到浏览器，双击在大预览中操作（右键可跳过/管理）\n${row.title || ''}`}
                        onClick={event => { if (!row.ffGrouped && (event.metaKey || event.ctrlKey || event.shiftKey)) setChecked(current => ({ ...current, [row.id]: !current[row.id] })); else if (event.detail === 1) activate(row); }}
                        onDoubleClick={() => { if (!row.ffGrouped) openViewer(row); }}>
                        {renderPreviewBody(row)}
                        {!row.ffGrouped && <div className="preview-top-right-bar" onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
                            <div className={`preview-quick-actions ${skipMenuRowId === row.id ? 'expanded' : ''}`}>
                                {skipMenuRowId !== row.id ? (
                                    <button
                                        className="preview-skip-trigger"
                                        title="点击展开跳过/异常选项（防误触折叠设计，也可直接右键卡片）"
                                        disabled={busy}
                                        onClick={() => {
                                            setSkipMenuRowId(row.id);
                                            setSkipConfirm(null);
                                        }}
                                    >
                                        ⋯跳过
                                    </button>
                                ) : skipConfirm?.rowId === row.id ? (
                                    <>
                                        <button
                                            className={skipConfirm.mode === 'abnormal' ? 'preview-skip-abn confirm' : 'preview-skip-only confirm'}
                                            title={skipConfirm.mode === 'abnormal' ? '再次点击确认：标为异常账号＋剔除勾选＋跳过换号' : '再次点击确认：仅跳过此账号换下一个号'}
                                            disabled={busy}
                                            onClick={() => {
                                                const isAbn = skipConfirm.mode === 'abnormal';
                                                setSkipConfirm(null);
                                                setSkipMenuRowId(null);
                                                void skipRow(row, isAbn);
                                            }}
                                        >
                                            {skipConfirm.mode === 'abnormal' ? '✓ 确认标异常?' : '✓ 确认跳过?'}
                                        </button>
                                        <button
                                            className="preview-skip-cancel"
                                            title="取消"
                                            onClick={() => {
                                                setSkipConfirm(null);
                                                setSkipMenuRowId(null);
                                            }}
                                        >
                                            ×
                                        </button>
                                    </>
                                ) : (
                                    <>
                                        <button
                                            className="preview-skip-only"
                                            title="仅跳过此账号（需再点一次确认，防误触）"
                                            disabled={busy}
                                            onClick={() => setSkipConfirm({ rowId: row.id, mode: 'skip' })}
                                        >
                                            ⏭仅跳过
                                        </button>
                                        <button
                                            className="preview-skip-abn"
                                            title="标记为异常账号＋从轮换池剔除＋关闭换号（需再点一次确认，防误触）"
                                            disabled={busy}
                                            onClick={() => setSkipConfirm({ rowId: row.id, mode: 'abnormal' })}
                                        >
                                            🚫标异常
                                        </button>
                                        <button
                                            className="preview-skip-cancel"
                                            title="收起"
                                            onClick={() => {
                                                setSkipMenuRowId(null);
                                                setSkipConfirm(null);
                                            }}
                                        >
                                            ×
                                        </button>
                                    </>
                                )}
                            </div>
                        </div>}
                    </div>}
                    {!row.ffGrouped && <button className="switcher-mark" aria-label={`${marks[row.id] ? '取消完成' : '标记完成'}：${row.name} 窗口 ${index + 1}`} aria-pressed={Boolean(marks[row.id])} title={marks[row.id] ? '取消完成标记' : '标记完成'} onClick={() => setMarks(current => ({ ...current, [row.id]: !current[row.id] }))}>{marks[row.id] ? '✓' : '○'}</button>}
                    {hasSelection && !row.ffGrouped && <button className="switcher-close-one" title="关闭这个浏览器窗口" aria-label={`关闭 ${row.name} 窗口 ${index + 1}`} disabled={busy} onClick={() => setClosing([row])}>×</button>}
                    <span className="dock-active-dot" />
                </div>)}
            </div>
            <div className="dock-controls">
                <button className="dock-main" title="打开 Hedra 主程序，悬浮栏继续显示" aria-label="打开 Hedra 主程序" onClick={() => api.showMainWindow().catch(e => setError(e.message))}>⌂</button>
                <button className="dock-close" title={dockGroup ? '关闭此分组 Mini 窗' : '关闭 Mini 悬浮窗'} aria-label="关闭悬浮栏" onClick={() => api.closeBrowserSwitcher()}>×</button>
                <button className="dock-orient-toggle" title={orientation === 'horizontal' ? '切换为竖向显示' : '切换为横向显示'} aria-label={orientation === 'horizontal' ? '切换为竖向显示' : '切换为横向显示'} onClick={() => { setOrientation(orientation === 'horizontal' ? 'vertical' : 'horizontal'); setHovered(null); }}>{orientation === 'horizontal' ? '↕' : '↔'}</button>
                <button className="dock-next" title="下一个未完成窗口" aria-label="下一个未完成窗口" disabled={!next || busy} onClick={() => activate(next)}>→</button>
                <button className="dock-preview-toggle" title={preview.enabled ? '隐藏浏览器画面' : '显示浏览器画面'} aria-label={preview.enabled ? '隐藏浏览器画面' : '显示浏览器画面'} aria-pressed={preview.enabled} onClick={() => updatePreview({ enabled: !preview.enabled })}>▣</button>
                <button className="dock-manage" title="多选、批量关闭、画面与分组设置" aria-label="窗口管理" aria-pressed={showTools} onClick={() => { setShowTools(!showTools); setNeedsPermission(false); setError(''); setHovered(null); if (showTools) setChecked({}); else void reloadLayout(); }}>⋯</button>
            </div>
        </div>
    </section>;
}
