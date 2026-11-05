import { request } from 'node:http';
import { execFile } from 'node:child_process';
import WebSocket from 'ws';

export class ChromeExtensionActionError extends Error {}

export const enableExtensionsDeveloperModeExpression = `(async () => {
  const deadline = Date.now() + 10000;
  let clicked = false;
  while (Date.now() < deadline) {
    const manager = document.querySelector('extensions-manager');
    const toolbar = manager?.shadowRoot?.querySelector('extensions-toolbar');
    const toggle = toolbar?.shadowRoot?.querySelector('#devMode');
    if (toggle) {
      if (toggle.checked === true) return true;
      if (!clicked && !toggle.disabled) { toggle.click(); clicked = true; }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('未能开启扩展程序开发者模式');
})()`;

export function enableExtensionsDeveloperMode(webSocketDebuggerUrl: string): Promise<void> {
  return evaluateExtensionAction(webSocketDebuggerUrl, enableExtensionsDeveloperModeExpression);
}

function evaluateExtensionAction(webSocketDebuggerUrl: string, expression: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketDebuggerUrl);
    const timer = setTimeout(() => finish(new Error('开启扩展开发者模式超时')), 12000);
    let finished = false;
    function finish(error?: Error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.close();
      if (error) reject(error); else resolve();
    }
    socket.on('error', error => finish(error));
    socket.on('close', () => { if (!finished) finish(new Error('Chrome 页面连接已断开')); });
    socket.on('open', () => socket.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    })));
    socket.on('message', data => {
      try {
        const response = JSON.parse(data.toString());
        if (response.id !== 1) return;
        if (response.error || response.result?.exceptionDetails || response.result?.result?.value !== true) {
          finish(new Error('未能开启扩展程序开发者模式，请检查是否被浏览器策略禁用'));
        } else finish();
      } catch (error) { finish(error as Error); }
    });
  });
}

export const clickLoadUnpackedExpression = `(() => {
  const toolbar = document.querySelector('extensions-manager')?.shadowRoot?.querySelector('extensions-toolbar');
  const button = toolbar?.shadowRoot?.querySelector('#loadUnpacked');
  if (!button || button.disabled) throw new Error('加载未打包的扩展按钮不可用');
  button.click();
  return true;
})()`;

export function confirmCurrentExtensionDirectory(pid: number): Promise<void> {
  const script = `tell application "System Events"
    repeat 90 times
      set candidateProcesses to every process whose unix id is ${pid}
      -- Chrome 复用已有进程时，启动命令的 PID 不一定是弹窗所属 PID。
      set candidateProcesses to candidateProcesses & (every process whose name contains "Google Chrome")
      -- macOS 的文件选择器还可能由独立的系统进程承载。
      set candidateProcesses to candidateProcesses & (every process whose name contains "openAndSavePanelService")
      repeat with proc in candidateProcesses
        try
          tell proc
            repeat with w in windows
              set controls to entire contents of w
              set isExtensionPanel to false
              set panelText to ""
              try
                set panelText to name of w as text
              end try
              repeat with c in controls
                try
                  if role of c is "AXStaticText" then set panelText to panelText & " " & (value of c as text)
                end try
              end repeat
              if panelText contains "扩展程序目录" or panelText contains "擴充功能目錄" or panelText contains "Select extension directory" or panelText contains "Select Extension Directory" then set isExtensionPanel to true
              if isExtensionPanel then
                repeat with c in controls
                  try
                    if role of c is "AXButton" and enabled of c is true then
                      set labels to {}
                      try
                        set end of labels to name of c as text
                      end try
                      try
                        set end of labels to description of c as text
                      end try
                      try
                        set end of labels to value of attribute "AXTitle" of c as text
                      end try
                      repeat with labelText in labels
                        if (labelText as text) is in {"选择", "選擇", "Select", "Choose", "打开", "Open"} then
                          perform action "AXPress" of c
                          return "selected"
                        end if
                      end repeat
                    end if
                  end try
                end repeat
              end if
            end repeat
          end tell
        end try
      end repeat
      delay 0.2
    end repeat
    error "未找到扩展目录窗口的选择按钮"
  end tell`;
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 30000 }, (error, stdout) => {
      if (error) reject(new Error(`无法点击目录选择按钮，请检查 Mac 辅助功能权限：${error.message}`));
      else if (stdout.trim() !== 'selected') reject(new Error('目录选择未完成'));
      else resolve();
    });
  });
}

export function openChromeInternalPage(port: number, url: string, chromePid?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, method: 'PUT',
      path: `/json/new?${encodeURIComponent(url)}`,
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', async () => {
        try {
          const target = JSON.parse(body);
          if (res.statusCode !== 200 || target.url !== url) throw new Error('Chrome 未打开指定内部页面');
          if (/^chrome:\/\/extensions\/?(?:[?#].*)?$/.test(url)) {
            try {
              if (!target.webSocketDebuggerUrl) throw new Error('扩展管理页调试连接不可用');
              await enableExtensionsDeveloperMode(target.webSocketDebuggerUrl);
              if (process.platform === 'darwin' && chromePid) {
                await evaluateExtensionAction(target.webSocketDebuggerUrl, clickLoadUnpackedExpression);
                await confirmCurrentExtensionDirectory(chromePid);
              }
            } catch (error) {
              throw new ChromeExtensionActionError(error instanceof Error ? error.message : String(error));
            }
          }
          resolve();
        } catch (error) { reject(error); }
      });
      res.on('error', reject);
    });
    req.setTimeout(1000, () => req.destroy(new Error('Chrome 调试端口未就绪')));
    req.on('error', reject);
    req.end();
  });
}
