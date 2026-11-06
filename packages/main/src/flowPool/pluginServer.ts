import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import type { IncomingMessage } from 'node:http';

// ws 没有附带类型声明，这里按 any 使用（与项目里其他 ws 用法一致）
const WebSocketServer: any = (WebSocket as any).Server || (WebSocket as any).WebSocketServer;
const WS_OPEN = 1;
type WebSocketServer = any;

/**
 * 与 FlowCue 浏览器插件兼容的本地 WebSocket 服务。
 *
 * 插件（extension/injects/ui.js → initAccountBridge）会自动连接 ws://127.0.0.1:18188，
 * 收到 {type:'server_hello', server:'FlowCue'} 后进入托管模式，之后可以接收：
 *   get_points / upload_images / run_tasks / stop_tasks / ping ...
 * 并推送 hosted_task_status / hosted_batch_finished / alarm_detected 等事件。
 *
 * 这里只实现 Hedra 轮换池需要的部分，插件代码无需任何修改。
 * 注意：FlowCue 桌面软件的「开始识别」也会占用 18188 端口，两者不能同时开启。
 */

export const FLOW_PLUGIN_PORT = 18188;

export interface FlowPluginClient {
  id: string;
  socket: any;
  remotePort: number;
  email: string;
  url: string;
  instanceId: string;
  connectedAt: number;
  lastSeen: number;
  bgOk?: boolean;
}

type Pending = { resolve: (msg: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout };

function isAllowedOrigin(origin?: string) {
  if (!origin) return true;
  if (origin.startsWith('chrome-extension://')) return true;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return (
      host === 'labs.google' || host.endsWith('.labs.google') ||
      host === 'flow.google.com' || host.endsWith('.flow.google.com') ||
      host === 'docs.google.com' || host === 'localhost' || host === '127.0.0.1'
    );
  } catch {
    return false;
  }
}

export class FlowPluginServer extends EventEmitter {
  private servers: WebSocketServer[] = [];
  private counter = 1;
  private pending = new Map<string, Pending>();
  private pingTimer: NodeJS.Timeout | null = null;
  clients = new Map<string, FlowPluginClient>();

  get listening() {
    return this.servers.length > 0;
  }

  async start(): Promise<{ ok: boolean; error?: string }> {
    if (this.servers.length) return { ok: true };
    const errors: string[] = [];
    for (const host of ['127.0.0.1', '::1']) {
      try {
        const wss = await new Promise<WebSocketServer>((resolve, reject) => {
          const s = new WebSocketServer({ host, port: FLOW_PLUGIN_PORT });
          s.once('listening', () => resolve(s));
          s.once("error", (err: any) => {
            try { s.close(); } catch { }
            reject(err);
          });
        });
        wss.on('connection', (socket: any, req: IncomingMessage) => this.onConnection(socket, req));
        wss.on("error", (err: any) => console.error('[FlowPluginServer] error', err));
        this.servers.push(wss);
      } catch (e: any) {
        errors.push(`${host}: ${e?.code || e?.message || e}`);
      }
    }
    if (!this.servers.length) {
      const inUse = errors.some((e) => e.includes('EADDRINUSE'));
      return {
        ok: false,
        error: inUse
          ? `端口 ${FLOW_PLUGIN_PORT} 已被占用：请先在 FlowCue 桌面软件里点击「停止识别」或关闭 FlowCue，再重新开始`
          : `插件通信服务启动失败：${errors.join('；')}`,
      };
    }
    if (!this.pingTimer) {
      this.pingTimer = setInterval(() => this.pingAll(), 20_000);
    }
    return { ok: true };
  }

  stop() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    for (const c of this.clients.values()) {
      try { c.socket.close(); } catch { }
    }
    this.clients.clear();
    for (const s of this.servers) {
      try { s.close(); } catch { }
    }
    this.servers = [];
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('插件通信服务已停止'));
      this.pending.delete(id);
    }
  }

  private pingAll() {
    for (const c of this.clients.values()) {
      this.sendRaw(c, { action: 'ping', request_id: '', params: {} });
    }
  }

  private onConnection(socket: any, req: IncomingMessage) {
    const origin = (req.headers.origin as string) || '';
    if (!isAllowedOrigin(origin)) {
      try { socket.terminate(); } catch { }
      return;
    }
    const id = `W${this.counter++}`;
    const client: FlowPluginClient = {
      id,
      socket,
      remotePort: req.socket.remotePort || 0,
      email: '',
      url: '',
      instanceId: '',
      connectedAt: Date.now(),
      lastSeen: Date.now(),
    };
    this.clients.set(id, client);
    this.sendRaw(client, { type: 'server_hello', server: 'FlowCue', client_id: id });

    socket.on("message", (data: any) => {
      let msg: any;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      client.lastSeen = Date.now();
      this.onMessage(client, msg);
    });
    socket.on('close', () => {
      this.clients.delete(id);
      this.emit('disconnect', client);
    });
    socket.on('error', () => { /* close 会处理 */ });
    this.emit('connect', client);
  }

  private onMessage(client: FlowPluginClient, msg: any) {
    const type = msg?.type || msg?.event || msg?.action;

    // 先处理 RPC 应答
    const reqId = msg?.request_id;
    if (reqId && this.pending.has(reqId)) {
      const p = this.pending.get(reqId)!;
      clearTimeout(p.timer);
      this.pending.delete(reqId);
      p.resolve(msg);
      const em = String(msg?.email || msg?.data?.email || '').trim().toLowerCase();
      if (em && em !== client.email) {
        client.email = em;
        this.emit('update', client);
      }
      return;
    }

    if (type === 'ping') {
      this.sendRaw(client, { type: 'pong', server: 'FlowCue' });
      return;
    }
    if (type === 'pong') return;

    if (type === 'online' || type === 'client_connected') {
      const em = String(msg?.email || msg?.data?.email || '').trim().toLowerCase();
      if (em) client.email = em;
      if (msg?.url) client.url = String(msg.url);
      if (msg?.instance_id) client.instanceId = String(msg.instance_id);
      if (type === 'online') this.sendRaw(client, { type: 'server_hello', server: 'FlowCue', client_id: client.id });
      this.emit('update', client);
      return;
    }

    if (type === 'bg_status') {
      client.bgOk = !!msg.ok && msg.native_drag !== false;
      this.emit('update', client);
      return;
    }

    if (type === 'hosted_task_status' || type === 'hosted_batch_finished') {
      this.emit('hosted', client, type, msg);
      return;
    }

    if (type === 'alarm_detected') {
      this.emit('alarm', client, String(msg?.message || '检测到 Google 安全限制（异常活动）'), msg);
      return;
    }
  }

  private sendRaw(client: FlowPluginClient, obj: any) {
    try {
      if (client.socket.readyState === WS_OPEN) client.socket.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  /** 发送 RPC 指令并等待插件应答 */
  call(clientId: string, action: string, params: any = {}, timeoutMs = 60_000): Promise<any> {
    const client = this.clients.get(clientId);
    if (!client) return Promise.reject(new Error('插件未连接'));
    const requestId = `h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`插件响应超时（${action}）`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      const ok = this.sendRaw(client, { action, request_id: requestId, params });
      if (!ok) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new Error('发送指令失败（插件连接已断开）'));
      }
    });
  }

  /** 只发送不等待（例如 stop_tasks） */
  notify(clientId: string, action: string, params: any = {}) {
    const client = this.clients.get(clientId);
    if (!client) return false;
    return this.sendRaw(client, { action, request_id: '', params });
  }
}
