import { useEffect, useRef, useState } from 'react';
import './BrowserViewer.css';
import { invoke } from '#preload';

/**
 * 大预览：显示单个浏览器的实时画面，并把鼠标、滚轮、键盘转发给该浏览器的当前标签页。
 * 中文输入法：组字过程留在隐藏输入框里，组字完成后整体发送（Input.insertText）。
 */
const SPECIAL_KEYS = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Delete', 'Home', 'End', 'PageUp', 'PageDown']);
const STATE_TEXT: Record<string, string> = {
    connecting: '正在连接浏览器画面…',
    'no-port': '这个浏览器没有开启画面通道。请关闭后从 Hedra 重新打开，再打开大预览。',
    error: '画面连接失败，正在自动重试…',
    paused: '锁屏中，画面已暂停',
    closed: '浏览器已关闭',
};
const modifiersOf = (event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
    (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
const BUTTONS = ['left', 'middle', 'right'] as const;

export default function BrowserViewer() {
    const [label, setLabel] = useState('');
    const [state, setState] = useState('connecting');
    const [error, setError] = useState('');
    const [page, setPage] = useState<{ url?: string; title?: string }>({});
    const [hasFrame, setHasFrame] = useState(false);
    const imgRef = useRef<HTMLImageElement>(null);
    const stageRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const metaRef = useRef({ deviceWidth: 0, deviceHeight: 0 });
    const seqRef = useRef(0);
    const pressedRef = useRef<'left' | 'middle' | 'right' | 'none'>('none');
    const lastMoveRef = useRef(0);

    useEffect(() => {
        document.body.classList.add('browser-viewer-body');
        invoke('browsers:viewer-info').then(info => { if (info) { setLabel(info.label); document.title = `画面操作 · ${info.label}`; } }).catch(console.error);
        let alive = true;
        let timer: ReturnType<typeof setTimeout>;
        const tick = async () => {
            try {
                if (document.visibilityState === 'visible') {
                    const stage = stageRef.current;
                    const width = Math.round(Math.min(1800, (stage?.clientWidth || 1000) * Math.min(2, window.devicePixelRatio || 1)));
                    const result = await invoke('browsers:viewer-frame', { width, seq: seqRef.current });
                    if (!alive) return;
                    if (result) {
                        setState(result.state);
                        setError(result.error || '');
                        if (result.url || result.title) setPage(current => current.url === result.url && current.title === result.title ? current : { url: result.url, title: result.title });
                        if (result.frame?.data && imgRef.current) {
                            seqRef.current = result.frame.seq;
                            metaRef.current = { deviceWidth: result.frame.deviceWidth, deviceHeight: result.frame.deviceHeight };
                            // 直接写 src，不经过 React 渲染，保证 15 帧/秒也流畅
                            imgRef.current.src = `data:image/jpeg;base64,${result.frame.data}`;
                            setHasFrame(true);
                        }
                    }
                }
            } catch (e) { console.error('[BrowserViewer]', e); }
            if (alive) timer = setTimeout(tick, 66);
        };
        tick();
        inputRef.current?.focus();
        return () => { alive = false; clearTimeout(timer); document.body.classList.remove('browser-viewer-body'); };
    }, []);

    const send = (input: any) => invoke('browsers:viewer-input', input).then(result => { if (result?.error) setError(result.error); }).catch(console.error);

    /** 把画面上的坐标换算成页面视口坐标（图片按 contain 缩放居中显示） */
    const toPage = (event: { clientX: number; clientY: number }) => {
        const img = imgRef.current;
        const { deviceWidth, deviceHeight } = metaRef.current;
        if (!img || !deviceWidth || !deviceHeight) return null;
        const rect = img.getBoundingClientRect();
        const scale = Math.min(rect.width / deviceWidth, rect.height / deviceHeight);
        const offsetX = (rect.width - deviceWidth * scale) / 2;
        const offsetY = (rect.height - deviceHeight * scale) / 2;
        const x = (event.clientX - rect.left - offsetX) / scale;
        const y = (event.clientY - rect.top - offsetY) / scale;
        if (x < 0 || y < 0 || x > deviceWidth || y > deviceHeight) return null;
        return { x: Math.round(x), y: Math.round(y) };
    };
    const onMouseDown = (event: React.MouseEvent) => {
        event.preventDefault();
        inputRef.current?.focus();
        const point = toPage(event);
        if (!point) return;
        const button = BUTTONS[event.button] || 'left';
        pressedRef.current = button;
        send({ type: 'mouse', action: 'mousePressed', ...point, button, clickCount: event.detail || 1, modifiers: modifiersOf(event) });
    };
    const onMouseUp = (event: React.MouseEvent) => {
        const point = toPage(event);
        const button = pressedRef.current === 'none' ? (BUTTONS[event.button] || 'left') : pressedRef.current;
        pressedRef.current = 'none';
        if (!point) return;
        send({ type: 'mouse', action: 'mouseReleased', ...point, button, clickCount: event.detail || 1, modifiers: modifiersOf(event) });
    };
    const onMouseMove = (event: React.MouseEvent) => {
        // 悬停效果只需要低频移动事件；按住拖动时提高频率
        const now = Date.now();
        if (now - lastMoveRef.current < (pressedRef.current === 'none' ? 80 : 30)) return;
        lastMoveRef.current = now;
        const point = toPage(event);
        if (point) send({ type: 'mouse', action: 'mouseMoved', ...point, button: pressedRef.current, modifiers: modifiersOf(event) });
    };
    const onWheel = (event: React.WheelEvent) => {
        const point = toPage(event);
        if (point) send({ type: 'wheel', ...point, deltaX: event.deltaX, deltaY: event.deltaY, modifiers: modifiersOf(event) });
    };
    const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
        // 输入法组字中：交给隐藏输入框，组字完成后统一发送
        if (event.nativeEvent.isComposing || event.key === 'Process' || event.keyCode === 229) return;
        const modifiers = modifiersOf(event);
        const base = { key: event.key, code: event.code, keyCode: event.keyCode, modifiers };
        if (event.metaKey || event.ctrlKey) {
            event.preventDefault();
            const key = event.key.toLowerCase();
            if (event.metaKey && key === 'v') {
                invoke('browsers:viewer-paste').then(text => { if (text) send({ type: 'text', text }); }).catch(console.error);
                return;
            }
            const command = event.metaKey ? ({ a: 'selectAll', c: 'copy', x: 'cut', z: event.shiftKey ? 'redo' : 'undo' } as Record<string, string>)[key] : undefined;
            send({ type: 'key', action: 'rawKeyDown', ...base, commands: command ? [command] : undefined });
            return;
        }
        if (SPECIAL_KEYS.has(event.key)) {
            event.preventDefault();
            send({ type: 'key', action: event.key === 'Enter' ? 'keyDown' : 'rawKeyDown', ...base, text: event.key === 'Enter' ? '\r' : undefined });
            return;
        }
        if (event.key.length === 1) {
            event.preventDefault();
            send({ type: 'key', action: 'keyDown', ...base, text: event.key });
        }
    };
    const onKeyUp = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.nativeEvent.isComposing || event.key === 'Process' || event.keyCode === 229) return;
        if (event.key.length === 1 || SPECIAL_KEYS.has(event.key) || event.metaKey || event.ctrlKey) {
            send({ type: 'key', action: 'keyUp', key: event.key, code: event.code, keyCode: event.keyCode, modifiers: modifiersOf(event) });
        }
    };
    const onCompositionEnd = (event: React.CompositionEvent<HTMLTextAreaElement>) => {
        if (event.data) send({ type: 'text', text: event.data });
        event.currentTarget.value = '';
    };
    const message = state === 'live' || state === 'capture' ? (hasFrame ? '' : '等待画面…') : (STATE_TEXT[state] || STATE_TEXT.connecting);

    return <div className="browser-viewer">
        <header className="viewer-toolbar">
            <button title="后退" onClick={() => send({ type: 'nav', action: 'back' })}>←</button>
            <button title="前进" onClick={() => send({ type: 'nav', action: 'forward' })}>→</button>
            <button title="刷新页面" onClick={() => send({ type: 'nav', action: 'reload' })}>⟳</button>
            <div className="viewer-meta">
                <strong>{label}</strong>
                <span title={page.url}>{page.title || ''}{page.url ? ` · ${page.url}` : ''}</span>
            </div>
            {error && <em className="viewer-error" title={error}>{error}</em>}
            <button
                className="viewer-activate"
                style={{ background: '#334155', marginRight: 4 }}
                title="仅跳过此账号（关闭浏览器换下一个号，未完成任务退回队列，保留勾选）"
                onClick={() => invoke('browsers:viewer-skip-flow', false).then(result => { if (result?.error) setError(result.error); }).catch(console.error)}
            >
                ⏭ 仅跳过换号
            </button>
            <button
                className="viewer-activate"
                style={{ background: '#dc2626', marginRight: 4 }}
                title="标记为【🚨异常账号】+ 从轮换池剔除勾选（重跑不再用）+ 关闭此浏览器换下一个号"
                onClick={() => invoke('browsers:viewer-skip-flow', true).then(result => { if (result?.error) setError(result.error); }).catch(console.error)}
            >
                🚫 异常跳过(不再用)
            </button>
            <button className="viewer-activate" title="把真实的浏览器窗口切到前台" onClick={() => invoke('browsers:viewer-activate').then(result => { if (result?.error) setError(result.error); }).catch(console.error)}>切到真实窗口</button>
        </header>
        <div ref={stageRef} className="viewer-stage" onMouseDown={onMouseDown} onMouseUp={onMouseUp} onMouseMove={onMouseMove} onWheel={onWheel} onContextMenu={event => event.preventDefault()}>
            <img ref={imgRef} alt="" draggable={false} style={{ visibility: hasFrame ? 'visible' : 'hidden' }} />
            {message && <div className="viewer-message">{message}</div>}
        </div>
        <textarea ref={inputRef} className="viewer-input" aria-label="键盘输入" onKeyDown={onKeyDown} onKeyUp={onKeyUp} onCompositionEnd={onCompositionEnd} onBlur={() => setTimeout(() => { if (document.hasFocus()) inputRef.current?.focus(); }, 0)} />
        <footer className="viewer-footer">在画面上可直接点击、滚动和打字（支持中文输入法、⌘C / ⌘V / ⌘A）。复杂操作请点「切到真实窗口」。</footer>
    </div>;
}

