/**
 * Mini 悬浮栏「浏览器画面」服务。
 *
 * - 每个浏览器进程（pid）最多一条 CDP 连接，多个 mini / 大预览共用；
 * - 画面来自 Page.startScreencast：页面静止时 Chrome 不出帧，几乎零开销；
 * - 通过延迟 screencastFrameAck 控制帧率（Chrome 在未确认前不会编码下一帧）；
 * - 订阅采用“租约”：渲染端每次拉取都会续约，超过 LEASE_MS 未拉取的连接自动关闭；
 * - 没有调试端口的窗口可选用系统截图兜底（需要「屏幕录制」权限）。
 */
import WebSocket from 'ws';
import { request } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { desktopCapturer, powerMonitor, systemPreferences } from 'electron';
import { dismissChromeSigninModals, isChromeSigninModalUrl } from '../flowPool/cdp';

const run = promisify(execFile);

/** 超过这个时间没有任何订阅者拉取，就断开该浏览器的画面连接。 */
const LEASE_MS = 4000;
/** 连接失败后的重试间隔。 */
const RETRY_MS = 3000;
/** 当前标签页检测间隔（用户在浏览器里切换标签页后，画面跟随切换）。 */
const RETARGET_MS = 1500;

export type PreviewParams = { width: number; fps: number; quality: number };
export type PreviewState = 'connecting' | 'live' | 'no-port' | 'error' | 'capture' | 'need-permission' | 'paused';
export type PreviewFrame = {
  seq: number;
  data: string;
  /** 页面视口的 CSS 尺寸，用于把大预览里的点击坐标换算回页面坐标。 */
  deviceWidth: number;
  deviceHeight: number;
  source: 'cdp' | 'capture';
};
/** key：渲染端的窗口行 id。系统 Chrome 的多个窗口共用一个 pid，所以结果按 key 返回。 */
export type PreviewRequest = { key: string; pid: number; windowId?: number; seq?: number } & PreviewParams;
export type PreviewResult = { state: PreviewState; error?: string; seq: number; url?: string; title?: string; frame?: PreviewFrame };
export type PreviewInput =
  | { type: 'mouse'; action: 'mousePressed' | 'mouseReleased' | 'mouseMoved'; x: number; y: number; button?: 'left' | 'right' | 'middle' | 'none'; clickCount?: number; modifiers?: number }
  | { type: 'wheel'; x: number; y: number; deltaX: number; deltaY: number; modifiers?: number }
  | { type: 'key'; action: 'keyDown' | 'rawKeyDown' | 'keyUp'; key: string; code: string; keyCode: number; text?: string; modifiers?: number; commands?: string[] }
  | { type: 'text'; text: string }
  | { type: 'nav'; action: 'back' | 'forward' | 'reload' };

function httpJson(port: number, path: string, timeout = 1500): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', timeout }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
    });
    req.on('timeout', () => req.destroy(new Error('调试端口无响应')));
    req.on('error', reject);
    req.end();
  });
}

/** 从进程命令行读取 --remote-debugging-port，兼容登录启动和「打开选中」启动的浏览器。 */
const portCache = new Map<number, { port: number | null; at: number }>();
async function debugPortOf(pid: number): Promise<number | null> {
  const cached = portCache.get(pid);
  // 没有端口的结果缓存短一些：浏览器刚启动时命令行可能还读不到
  if (cached && Date.now() - cached.at < (cached.port ? 60_000 : 10_000)) return cached.port;
  let port: number | null = null;
  try {
    const { stdout } = await run('ps', ['-o', 'command=', '-p', String(pid)], { timeout: 2000 });
    const match = stdout.match(/--remote-debugging-port=(\d+)/);
    if (match) port = Number(match[1]) || null;
  } catch {}
  portCache.set(pid, { port, at: Date.now() });
  return port;
}

/** 读取当前标签页地址，供重启时恢复；读取失败时由调用方决定是否继续。 */
export async function currentBrowserUrl(pid: number): Promise<string | undefined> {
  const port = await debugPortOf(pid);
  if (!port) return undefined;
  const list = await httpJson(port, '/json/list').catch(() => null);
  if (!Array.isArray(list)) return undefined;
  const page = list.find(item => item.type === 'page' && !/^devtools:\/\//i.test(item.url || ''));
  return typeof page?.url === 'string' && /^(https?:\/\/|chrome:\/\/|about:blank(?:$|[?#]))/i.test(page.url) ? page.url : undefined;
}

class CdpConnection {
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  onEvent: (method: string, params: any, sessionId?: string) => void = () => {};
  onClose: () => void = () => {};
  private constructor(private socket: WebSocket) {
    socket.on('message', data => {
      let message: any;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (typeof message.id === 'number') {
        const waiter = this.pending.get(message.id);
        if (!waiter) return;
        this.pending.delete(message.id);
        clearTimeout(waiter.timer);
        if (message.error) waiter.reject(new Error(message.error.message || 'CDP 调用失败'));
        else waiter.resolve(message.result);
      } else if (message.method) {
        this.onEvent(message.method, message.params, message.sessionId);
      }
    });
    socket.on('close', () => {
      for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error('浏览器连接已断开')); }
      this.pending.clear();
      this.onClose();
    });
    socket.on('error', () => {});
  }
  static open(url: string): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
      const timer = setTimeout(() => { socket.terminate(); reject(new Error('连接浏览器超时')); }, 4000);
      socket.once('open', () => { clearTimeout(timer); resolve(new CdpConnection(socket)); });
      socket.once('error', error => { clearTimeout(timer); reject(error); });
    });
  }
  get open() { return this.socket.readyState === WebSocket.OPEN; }
  send(method: string, params: Record<string, any> = {}, sessionId?: string, timeout = 5000): Promise<any> {
    if (!this.open) return Promise.reject(new Error('浏览器连接已断开'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} 超时`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }
  close() { try { this.socket.close(); } catch {} }
}

type Requester = { params: PreviewParams; at: number; interactive: boolean };

class PreviewSession {
  state: PreviewState = 'connecting';
  error?: string;
  seq = 0;
  frame?: PreviewFrame;
  url?: string;
  title?: string;
  requesters = new Map<string, Requester>();
  private conn?: CdpConnection;
  private sessionId?: string;
  private targetId?: string;
  private applied?: PreviewParams;
  private retargetTimer?: ReturnType<typeof setInterval>;
  private lastFrameAt = 0;
  private focusEmulated = false;
  private queue: Promise<void> = Promise.resolve();
  closed = false;
  retryAt = 0;

  constructor(readonly pid: number, readonly port: number) {}

  /** 多个订阅者时取最大的尺寸、帧率和质量。 */
  effectiveParams(): PreviewParams {
    let width = 0, fps = 0, quality = 0;
    for (const { params } of this.requesters.values()) {
      width = Math.max(width, params.width); fps = Math.max(fps, params.fps); quality = Math.max(quality, params.quality);
    }
    return { width: width || 320, fps: fps || 2, quality: quality || 55 };
  }
  get interactive() { return [...this.requesters.values()].some(item => item.interactive); }

  /** 串行执行连接/切换标签页等操作，避免并发调用把会话状态弄乱。 */
  private enqueue(task: () => Promise<void>) {
    this.queue = this.queue.then(task).catch(error => this.fail(error));
    return this.queue;
  }

  start() {
    return this.enqueue(async () => {
      const version = await httpJson(this.port, '/json/version');
      if (!version?.webSocketDebuggerUrl) throw new Error('浏览器调试端口不可用');
      const conn = await CdpConnection.open(version.webSocketDebuggerUrl);
      if (this.closed) { conn.close(); return; }
      this.conn = conn;
      conn.onEvent = (method, params, sessionId) => this.onEvent(method, params, sessionId);
      conn.onClose = () => { if (!this.closed) this.fail(new Error('浏览器已关闭或连接断开')); };
      await this.retargetNow();
      this.retargetTimer = setInterval(() => { void this.enqueue(() => this.retargetNow()); }, RETARGET_MS);
    });
  }

  private fail(error: any) {
    if (this.closed) return;
    this.state = 'error';
    this.error = error?.message || String(error);
    this.retryAt = Date.now() + RETRY_MS;
    this.teardown();
  }

  private teardown() {
    clearInterval(this.retargetTimer);
    this.retargetTimer = undefined;
    const conn = this.conn;
    this.conn = undefined; this.sessionId = undefined; this.targetId = undefined; this.applied = undefined; this.focusEmulated = false;
    conn?.close();
  }

  close() {
    this.closed = true;
    this.teardown();
  }

  /** 选出当前激活的标签页：/json/list 按最近活动时间排序，第一个普通页面即当前标签页。 */
  private async retargetNow() {
    if (!this.conn?.open) return;
    const list = await httpJson(this.port, '/json/list').catch(() => null);
    if (!Array.isArray(list)) return;
    // 若用户误触「以 XX 的身份继续」弹出了 Chrome 原生云同步模态白框（448×392），自动关闭该内部弹窗并绝不把预览切上去
    const signinModals = list.filter((item) => item?.id && isChromeSigninModalUrl(item.url));
    if (signinModals.length > 0) {
      for (const m of signinModals) {
        this.conn.send('Target.closeTarget', { targetId: m.id }, undefined, 1500).catch(() => {});
      }
      void dismissChromeSigninModals(this.port, 1200).catch(() => {});
    }
    const page = list.find(
      (item) =>
        item.type === 'page' &&
        !/^devtools:\/\//i.test(item.url || '') &&
        !/^chrome-untrusted:\/\//i.test(item.url || '') &&
        !/^chrome:\/\/[a-z0-9-]+\.top-chrome(\/|$|\?)/i.test(item.url || '') &&
        !isChromeSigninModalUrl(item.url),
    );
    if (!page) { this.state = 'error'; this.error = '没有可显示的标签页'; return; }
    this.url = page.url; this.title = page.title;
    const params = this.effectiveParams();
    if (page.id === this.targetId && this.sessionId) {
      if (this.paramsChanged(params)) await this.startScreencast(params);
      return;
    }
    await this.detachCurrent();
    const { sessionId } = await this.conn.send('Target.attachToTarget', { targetId: page.id, flatten: true });
    this.sessionId = sessionId; this.targetId = page.id;
    await this.conn.send('Page.enable', {}, sessionId).catch(() => {});
    await this.startScreencast(params);
    // 页面静止时 Chrome 可能不出帧：补拍一张，保证切换后立刻有画面
    const startedAt = Date.now();
    setTimeout(() => { if (this.lastFrameAt < startedAt && this.sessionId === sessionId) void this.enqueue(() => this.snapshot()); }, 700);
  }

  private paramsChanged(next: PreviewParams) {
    const prev = this.applied;
    if (!prev) return true;
    return Math.abs(next.width - prev.width) / prev.width > 0.15 || next.quality !== prev.quality || next.fps !== prev.fps;
  }

  /** 订阅参数变化后（例如打开了大预览）按新尺寸重新开始。 */
  refresh() {
    if (!this.sessionId || !this.paramsChanged(this.effectiveParams())) return;
    void this.enqueue(async () => { if (this.sessionId) await this.startScreencast(this.effectiveParams()); });
  }

  private async startScreencast(params: PreviewParams) {
    if (!this.conn || !this.sessionId) return;
    if (this.applied) await this.conn.send('Page.stopScreencast', {}, this.sessionId).catch(() => {});
    const width = Math.round(Math.max(80, Math.min(2400, params.width)));
    await this.conn.send('Page.startScreencast', {
      format: 'jpeg',
      quality: Math.round(Math.max(20, Math.min(90, params.quality))),
      maxWidth: width,
      maxHeight: Math.round(width * 1.2),
      everyNthFrame: 1,
    }, this.sessionId);
    this.applied = { ...params, width };
    if (this.state !== 'live') { this.state = 'live'; this.error = undefined; }
  }

  private async detachCurrent() {
    if (!this.conn || !this.sessionId) return;
    const sessionId = this.sessionId;
    this.sessionId = undefined; this.targetId = undefined; this.applied = undefined; this.focusEmulated = false;
    await this.conn.send('Page.stopScreencast', {}, sessionId, 1500).catch(() => {});
    await this.conn.send('Target.detachFromTarget', { sessionId }, undefined, 1500).catch(() => {});
  }

  private async snapshot() {
    if (!this.conn || !this.sessionId) return;
    const sessionId = this.sessionId;
    const params = this.applied || this.effectiveParams();
    const metrics = await this.conn.send('Page.getLayoutMetrics', {}, sessionId, 2000).catch(() => null);
    const viewport = metrics?.cssLayoutViewport || metrics?.layoutViewport;
    if (!viewport?.clientWidth) return;
    const scale = Math.min(1, params.width / viewport.clientWidth);
    const shot = await this.conn.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: Math.round(params.quality),
      clip: { x: viewport.pageX || 0, y: viewport.pageY || 0, width: viewport.clientWidth, height: viewport.clientHeight, scale },
    }, sessionId, 3000).catch(() => null);
    if (!shot?.data || this.sessionId !== sessionId) return;
    this.pushFrame(shot.data, viewport.clientWidth, viewport.clientHeight);
  }

  private pushFrame(data: string, deviceWidth: number, deviceHeight: number) {
    this.seq += 1;
    this.lastFrameAt = Date.now();
    this.frame = { seq: this.seq, data, deviceWidth, deviceHeight, source: 'cdp' };
    if (this.state !== 'live') { this.state = 'live'; this.error = undefined; }
  }

  private onEvent(method: string, params: any, sessionId?: string) {
    if (method === 'Page.screencastFrame' && sessionId && sessionId === this.sessionId) {
      const meta = params.metadata || {};
      this.pushFrame(params.data, meta.deviceWidth || 0, meta.deviceHeight || 0);
      // 延迟确认 = 限制帧率；静止页面不会产生新帧，所以不额外占用资源
      const fps = Math.max(0.5, this.effectiveParams().fps);
      const delay = Math.max(0, Math.round(1000 / fps) - 5);
      const ackSession = sessionId;
      setTimeout(() => {
        if (this.conn?.open && this.sessionId === ackSession) this.conn.send('Page.screencastFrameAck', { sessionId: params.sessionId }, ackSession).catch(() => {});
      }, delay);
    } else if (method === 'Target.detachedFromTarget' && params?.sessionId === this.sessionId) {
      // 标签页被关闭：下一次检测时自动切换到新的当前标签页
      this.sessionId = undefined; this.targetId = undefined; this.applied = undefined; this.focusEmulated = false;
      void this.enqueue(() => this.retargetNow());
    }
  }

  async input(event: PreviewInput) {
    const conn = this.conn, sessionId = this.sessionId;
    if (!conn || !sessionId) throw new Error('画面尚未连接');
    if (!this.focusEmulated) {
      // 让页面认为自己处于焦点状态，否则部分网站在窗口不在前台时不响应输入
      this.focusEmulated = true;
      await conn.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId).catch(() => {});
    }
    switch (event.type) {
      case 'mouse':
        await conn.send('Input.dispatchMouseEvent', { type: event.action, x: event.x, y: event.y, button: event.button || 'none', clickCount: event.clickCount || 0, modifiers: event.modifiers || 0 }, sessionId);
        break;
      case 'wheel':
        await conn.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: event.x, y: event.y, deltaX: event.deltaX, deltaY: event.deltaY, modifiers: event.modifiers || 0 }, sessionId);
        break;
      case 'key':
        await conn.send('Input.dispatchKeyEvent', {
          type: event.action, key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode, nativeVirtualKeyCode: event.keyCode,
          text: event.text, unmodifiedText: event.text, modifiers: event.modifiers || 0, commands: event.commands,
        }, sessionId);
        break;
      case 'text':
        await conn.send('Input.insertText', { text: event.text }, sessionId);
        break;
      case 'nav':
        if (event.action === 'reload') await conn.send('Page.reload', {}, sessionId);
        else await conn.send('Runtime.evaluate', { expression: event.action === 'back' ? 'history.back()' : 'history.forward()' }, sessionId);
        break;
    }
    // 操作后尽快刷新画面
    if (event.type !== 'mouse' || event.action !== 'mouseMoved') setTimeout(() => { if (Date.now() - this.lastFrameAt > 400) void this.enqueue(() => this.snapshot()); }, 450);
  }

  /** 大预览关闭后取消焦点模拟，恢复页面真实的焦点状态。 */
  releaseFocus() {
    if (!this.focusEmulated || !this.conn || !this.sessionId) return;
    this.focusEmulated = false;
    this.conn.send('Emulation.setFocusEmulationEnabled', { enabled: false }, this.sessionId).catch(() => {});
  }
}

// ---------------- 系统截图兜底 ----------------
const captureFrames = new Map<number, PreviewFrame>();
const captureRequests = new Map<number, { width: number; at: number }>();
let captureSeq = 0;
let captureTimer: ReturnType<typeof setTimeout> | undefined;
let captureRunning = false;

export function screenCaptureStatus(): string {
  if (process.platform !== 'darwin') return 'granted';
  try { return systemPreferences.getMediaAccessStatus('screen'); } catch { return 'unknown'; }
}

async function captureLoop() {
  captureTimer = undefined;
  const now = Date.now();
  for (const [id, request] of captureRequests) if (now - request.at > LEASE_MS) { captureRequests.delete(id); captureFrames.delete(id); }
  if (!captureRequests.size || paused) return;
  if (!captureRunning && screenCaptureStatus() === 'granted') {
    captureRunning = true;
    try {
      const width = Math.min(1200, Math.max(...[...captureRequests.values()].map(item => item.width)));
      const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width, height: Math.round(width * 0.75) }, fetchWindowIcons: false });
      for (const source of sources) {
        const match = /^window:(\d+):/.exec(source.id);
        const windowId = match ? Number(match[1]) : NaN;
        if (!captureRequests.has(windowId) || source.thumbnail.isEmpty()) continue;
        const size = source.thumbnail.getSize();
        captureFrames.set(windowId, { seq: ++captureSeq, data: source.thumbnail.toJPEG(60).toString('base64'), deviceWidth: size.width, deviceHeight: size.height, source: 'capture' });
      }
    } catch (error) {
      console.error('[MiniPreview] 系统截图失败', error);
    } finally { captureRunning = false; }
  }
  captureTimer = setTimeout(captureLoop, 2500);
}

/** 主动触发一次屏幕录制授权提示。 */
export async function requestScreenCapturePermission() {
  try { await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1, height: 1 } }); } catch {}
  return screenCaptureStatus();
}

// ---------------- 对外接口 ----------------
const sessions = new Map<number, PreviewSession>();
let paused = false;
let initialized = false;
let sweepTimer: ReturnType<typeof setInterval> | undefined;

function init() {
  if (initialized) return;
  initialized = true;
  // 锁屏时全部断开，解锁后在下一次拉取时自动恢复
  try {
    powerMonitor.on('lock-screen', () => { paused = true; for (const session of sessions.values()) session.close(); sessions.clear(); });
    powerMonitor.on('unlock-screen', () => { paused = false; });
  } catch {}
  sweepTimer = setInterval(sweep, 1000);
  sweepTimer.unref?.();
}

function sweep() {
  const now = Date.now();
  for (const [pid, session] of sessions) {
    const wasInteractive = session.interactive;
    for (const [key, requester] of session.requesters) if (now - requester.at > LEASE_MS) session.requesters.delete(key);
    if (!session.requesters.size) { session.close(); sessions.delete(pid); continue; }
    if (wasInteractive && !session.interactive) session.releaseFocus();
    session.refresh();
  }
}

/**
 * 渲染端定时拉取画面。只返回比 seq 更新的帧，避免重复传输。
 * @param requester 订阅者标识（窗口 + 用途），用于计算租约和最大画面参数
 */
export async function pullPreviews(requester: string, items: PreviewRequest[], options: { systemCapture: boolean; interactive?: boolean }): Promise<Record<string, PreviewResult>> {
  init();
  const out: Record<string, PreviewResult> = {};
  const now = Date.now();
  await Promise.all(items.map(async item => {
    const params: PreviewParams = {
      width: Math.max(80, Math.min(2400, Number(item.width) || 320)),
      fps: Math.max(0.5, Math.min(30, Number(item.fps) || 2)),
      quality: Math.max(20, Math.min(90, Number(item.quality) || 55)),
    };
    const known = Number(item.seq) || 0;
    if (paused) { out[item.key] = { state: 'paused', seq: known }; return; }
    let session = sessions.get(item.pid);
    if (session && session.state === 'error' && now >= session.retryAt) { session.close(); sessions.delete(item.pid); session = undefined; }
    if (!session) {
      const port = await debugPortOf(item.pid);
      if (port) {
        session = sessions.get(item.pid);
        if (!session) {
          session = new PreviewSession(item.pid, port);
          sessions.set(item.pid, session);
          session.requesters.set(requester, { params, at: now, interactive: Boolean(options.interactive) });
          void session.start();
        }
      }
    }
    if (session) {
      const previous = session.requesters.get(requester);
      session.requesters.set(requester, { params, at: now, interactive: Boolean(options.interactive) });
      if (previous && (previous.params.width !== params.width || previous.params.fps !== params.fps || previous.params.quality !== params.quality)) session.refresh();
      const frame = session.frame && session.frame.seq !== known ? session.frame : undefined;
      out[item.key] = { state: session.state, error: session.error, seq: session.seq, url: session.url, title: session.title, frame };
      return;
    }
    // 没有调试端口：系统截图兜底
    if (options.systemCapture && item.windowId) {
      if (screenCaptureStatus() !== 'granted') { out[item.key] = { state: 'need-permission', seq: known }; return; }
      captureRequests.set(item.windowId, { width: params.width, at: now });
      if (!captureTimer && !captureRunning) captureTimer = setTimeout(captureLoop, 0);
      const frame = captureFrames.get(item.windowId);
      out[item.key] = { state: 'capture', seq: frame?.seq ?? known, frame: frame && frame.seq !== known ? frame : undefined };
      return;
    }
    out[item.key] = { state: 'no-port', seq: known };
  }));
  return out;
}

export async function sendPreviewInput(pid: number, event: PreviewInput) {
  const session = sessions.get(pid);
  if (!session) throw new Error('画面尚未连接，请稍候');
  await session.input(event);
}

/** 订阅者窗口关闭时立即释放，不必等租约过期。 */
export function releasePreviewRequester(requester: string) {
  for (const session of sessions.values()) {
    const wasInteractive = session.interactive;
    session.requesters.delete(requester);
    if (wasInteractive && !session.interactive) session.releaseFocus();
  }
}
