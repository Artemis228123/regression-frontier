import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

async function executable() {
  const names = [
    process.env.CHROMIUM_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const name of names) {
    try { await access(name); return name; } catch { /* Try the next installation. */ }
  }
  throw new Error('Chromium executable missing. Set CHROMIUM_PATH to its absolute path.');
}

export async function until(check, description) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(40);
  }
  throw new Error('Timed out waiting for ' + description);
}

export async function chromium(t, { width, height, mobile = false }) {
  const binary = await executable();
  const profile = await mkdtemp(join(tmpdir(), 'frontier-browser-'));
  const port = await freePort();
  const child = spawn(binary, ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + profile,
    '--disable-background-networking', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []), 'about:blank'],
    { stdio: 'ignore', windowsHide: true });
  let ws;
  let spawnError;
  child.on('error', error => { spawnError = error; });
  t.after(async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
        await Promise.race([exited, delay(1200, undefined, { ref: false })]);
      }
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    ws?.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 12, retryDelay: 125 });
  });
  const endpoint = 'http://127.0.0.1:' + port + '/json/list';
  const target = await until(async () => {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null) throw new Error('Chromium exited with code ' + child.exitCode);
    let response;
    try {
      response = await fetch(endpoint, { signal: AbortSignal.timeout(1000) });
    } catch {
      return;
    }
    if (!response.ok) return;
    return (await response.json()).find(item => item.type === 'page' && item.webSocketDebuggerUrl);
  }, 'Chromium page target');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const handler = pending.get(message.id);
    if (!handler) return;
    pending.delete(message.id);
    if (message.error) handler.reject(new Error(handler.method + ': ' + message.error.message));
    else handler.resolve(message.result);
  });
  ws.addEventListener('close', () => {
    for (const handler of pending.values()) handler.reject(new Error('Chromium disconnected'));
    pending.clear();
  });
  function send(method, params = {}) {
    if (ws.readyState !== WebSocket.OPEN) throw new Error(method + ': Chromium connection is closed');
    const command = ++id;
    let timeout;
    return new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(method + ': Chromium command timed out')), 8000);
      pending.set(command, { method, resolve, reject });
      ws.send(JSON.stringify({ id: command, method, params }));
    }).finally(() => {
      clearTimeout(timeout);
      pending.delete(command);
    });
  }
  async function evaluate(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(result.description ?? exceptionDetails.text);
    return result.value;
  }
  await send('Emulation.setDeviceMetricsOverride', { width, height, mobile, deviceScaleFactor: 1 });
  if (mobile) await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  return {
    send, evaluate,
    async navigate(url) {
      const { errorText } = await send('Page.navigate', { url });
      if (errorText) throw new Error('Page.navigate: ' + errorText);
    },
    wait: (expression, description) => until(() => evaluate(expression), description),
    async key(key, code, number) {
      const event = { key, code, windowsVirtualKeyCode: number };
      // Enter needs a character event for the browser's implicit form submission.
      await send('Input.dispatchKeyEvent', key === 'Enter'
        ? { type: 'keyDown', text: '\r', ...event }
        : { type: 'rawKeyDown', ...event });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    },
    async screenshot() {
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      return Buffer.from(data, 'base64');
    },
  };
}
