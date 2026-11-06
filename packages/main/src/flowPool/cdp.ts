import { request } from 'node:http';
import WebSocket from 'ws';

/**
 * 通过浏览器远程调试端口（--remote-debugging-port）读取/控制轮换池浏览器的页面。
 * 只用于轮换池自己启动的浏览器，Hedra 原有的打开逻辑不受影响。
 */

export interface CdpPage {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl?: string;
}

export function listPages(port: number, timeoutMs = 3000): Promise<CdpPage[]> {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path: '/json/list', method: 'GET', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          const arr = JSON.parse(body);
          resolve(Array.isArray(arr) ? arr.filter((p: any) => p && p.type === 'page') : []);
        } catch {
          resolve([]);
        }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
    req.end();
  });
}

/** 在指定页面上执行一条 CDP 指令 */
export function cdpSend(wsUrl: string, method: string, params: any = {}, timeoutMs = 15000): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket: any = new WebSocket(wsUrl);
    let done = false;
    const timer = setTimeout(() => finish(new Error(`CDP ${method} 超时`)), timeoutMs);
    function finish(err?: Error, result?: any) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { socket.close(); } catch { }
      if (err) reject(err); else resolve(result);
    }
    socket.on('error', (e: any) => finish(e instanceof Error ? e : new Error(String(e))));
    socket.on('close', () => finish(new Error('CDP 连接已断开')));
    socket.on('open', () => socket.send(JSON.stringify({ id: 1, method, params })));
    socket.on('message', (data: any) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.id !== 1) return;
        if (msg.error) finish(new Error(msg.error.message || 'CDP 错误'));
        else finish(undefined, msg.result);
      } catch (e) {
        finish(e as Error);
      }
    });
  });
}

export async function evaluate(wsUrl: string, expression: string, timeoutMs = 15000): Promise<any> {
  const r = await cdpSend(wsUrl, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails?.exception?.description || r.exceptionDetails.text || '页面脚本出错');
  return r?.result?.value;
}

export function navigate(wsUrl: string, url: string) {
  return cdpSend(wsUrl, 'Page.navigate', { url });
}

const FLOW_HOST_RE = /^https?:\/\/([a-z0-9-]+\.)*(flow\.google\.com|labs\.google)\//i;

export function isFlowUrl(url?: string) {
  return !!url && FLOW_HOST_RE.test(url);
}

export function extractProjectId(url?: string): string | null {
  if (!url || !isFlowUrl(url)) return null;
  const m = url.match(/\/project\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

/**
 * 规范化成「强制简体中文」的 Flow 链接。
 * 实测：labs.google/fx/zh/... 会被重定向到 flow.google.com 并丢掉 zh；
 * 而 flow.google.com 会以 ?hl=zh-CN 为准返回简体中文界面（优先级高于浏览器语言）。
 */
export function toChineseFlowUrl(url?: string): string {
  const pid = extractProjectId(url);
  if (pid) return `https://flow.google.com/project/${pid}?hl=zh-CN`;
  return 'https://flow.google.com/?hl=zh-CN';
}

/** 自动关闭 Flow 页面上的更新宣传/欢迎引导弹窗及图片使用权确认框（如「Introducing Omni 1.2!」的「开始使用 / Get started」或「此图片的使用权」的「我同意 / I agree」按钮） */
export const dismissFlowOnboardingExpression = `(() => {
  const visible = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container, .mat-mdc-dialog-container, .cdk-overlay-pane')).filter(visible);
  for (const dlg of dialogs) {
    const btns = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter(visible);
    const btn = btns.find(b => {
      const t = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      return /^(我同意|同意|我接受|接受|开始使用|開始使用|立即体验|立即體驗|知道了|我明白了|继续|繼續|I\\s*agree|Agree|Accept|Get started|Got it|Try it out|Dismiss)$/i.test(t);
    });
    if (btn) { btn.click(); return 'dismissed'; }
  }
  return 'none';
})()`;

/** 自动点击 Flow 首页的「新建项目」按钮（优先认 add 图标，其次认文字；若有宣传弹窗先顺手关掉） */
export const clickNewProjectExpression = `(async () => {
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  for (let i = 0; i < 40; i++) {
    if (location.pathname.includes('/project/')) return 'already';
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], mat-dialog-container, .cdk-overlay-pane')).filter(visible);
    for (const dlg of dialogs) {
      const dBtns = Array.from(dlg.querySelectorAll('button, [role="button"]')).filter(visible);
      const dBtn = dBtns.find(b => /^(开始使用|開始使用|立即体验|立即體驗|知道了|Get started|Got it|Try it out)$/i.test((b.innerText || b.textContent || '').trim()));
      if (dBtn) { dBtn.click(); await new Promise(r => setTimeout(r, 400)); }
    }
    const cands = Array.from(document.querySelectorAll('button, a, [role="button"]')).filter(visible);
    let btn = cands.find(b => /新建项目|新建專案|新增專案|new project/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
    if (!btn) {
      btn = cands.find(b => {
        const icon = b.querySelector('mat-icon, i, .material-icons, .material-symbols-outlined, .google-symbols');
        const t = (icon && icon.textContent || '').trim();
        return t === 'add' || t === 'add_2';
      });
    }
    if (btn) { btn.click(); return 'clicked'; }
    await new Promise(r => setTimeout(r, 500));
  }
  return 'not_found';
})()`;
