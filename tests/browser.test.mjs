// 无依赖浏览器自检：通过 Chrome DevTools Protocol 打开 index.html，
// 用页面内的模拟文件夹句柄验证搜索链接和本机写入控制流。
// 不会向任何真实的 mods 文件夹写入，也不会打开外部网站。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pageUrl = pathToFileURL(path.join(here, '..', 'index.html')).href;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const windowsCandidates = () => {
    const out = [];
    const bases = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
    for (const base of bases) {
      out.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      out.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    return out;
  };
  const candidates = process.platform === 'win32'
    ? [process.env.BROWSER_PATH, ...windowsCandidates()]
    : process.platform === 'darwin'
      ? [
          process.env.BROWSER_PATH,
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium'
        ]
      : [
          process.env.BROWSER_PATH,
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/microsoft-edge'
        ];
  return candidates.find((p) => p && fs.existsSync(p));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

const browser = findBrowser();
if (!browser) {
  console.error('找不到 Chrome / Edge / Chromium。请设置 BROWSER_PATH 指向浏览器可执行文件。');
  process.exit(2);
}

const port = await freePort();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hutao-mc-mod-search-test-'));
const child = spawn(browser, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--window-size=1280,1200', 'about:blank'
], { stdio: 'ignore', windowsHide: true });

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' — ' + detail : ''));
}
let ws;
try {
  let targets;
  for (let i = 0; i < 80; i++) {
    try {
      targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json());
      if (targets.length) break;
    } catch {}
    await sleep(250);
  }
  if (!targets?.length) throw new Error('no CDP targets');

  ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map();
  const exceptions = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.exceptionThrown') {
      exceptions.push(m.params.exceptionDetails.text + ': ' + (m.params.exceptionDetails.exception?.description || ''));
    }
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalVal = async (expression, awaitPromise = false) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error('EVAL: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const waitFor = async (expr, tries = 60, ms = 100) => {
    for (let i = 0; i < tries; i++) {
      if (await evalVal(expr)) return true;
      await sleep(ms);
    }
    return false;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: pageUrl });
  await waitFor('document.readyState === "complete"');
  await sleep(300);

  if (process.env.SCREENSHOT_PATH) {
    try {
      const metrics = await send('Page.getLayoutMetrics');
      const size = metrics.cssContentSize || metrics.contentSize;
      const shot = await send('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 }
      });
      fs.writeFileSync(path.resolve(process.env.SCREENSHOT_PATH), Buffer.from(shot.data, 'base64'));
    } catch (e) {
      console.log('截图跳过：' + (e.message || e));
    }
  }

  check('页面标题', (await evalVal('document.title')).includes('MC 模组搜索器'));
  check('初始未连接', await evalVal('document.getElementById("connPill").textContent === "未连接" && document.getElementById("refreshBtn").disabled === true'));
  check('无横向溢出', await evalVal('document.documentElement.scrollWidth <= window.innerWidth + 1'), 'width ' + await evalVal('document.documentElement.scrollWidth'));
  check('文件夹 API 存在', (await evalVal('typeof window.showDirectoryPicker')) === 'function' && await evalVal('window.isSecureContext === true'));

  // 搜索：默认 1.21.1 + NeoForge
  await evalVal(`(() => {
    window.__opened = [];
    window.open = (u) => { window.__opened.push(u); };
    const q = document.getElementById('q');
    q.value = 'guard villagers';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('button[data-site="modrinth"]').click();
  })()`);
  let opened = await windowOpened(evalVal);
  check('Modrinth 搜索带 1.21.1 + neoforge',
    opened.includes('q=guard%20villagers') && opened.includes('g=1.21.1') && opened.includes('l=neoforge'), opened);

  await evalVal(`(() => {
    const v = document.getElementById('mcver');
    v.value = '1.20.1';
    v.dispatchEvent(new Event('input', { bubbles: true }));
    const l = document.getElementById('loader');
    l.value = 'fabric';
    l.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('button[data-site="curseforge"]').click();
  })()`);
  opened = await windowOpened(evalVal);
  check('CurseForge 改用版本 + loaderType=4',
    opened.includes('version=1.20.1') && opened.includes('gameVersionTypeId=4') && opened.includes('search=guard%20villagers'), opened);

  await evalVal(`document.querySelector('button[data-site="mcmod"]').click()`);
  opened = await windowOpened(evalVal);
  check('MC百科带版本 + Fabric api=2',
    opened.includes('key=guard%20villagers') && opened.includes('mcver=1.20.1') && opened.includes('api=2'), opened);

  await evalVal(`(() => {
    const l = document.getElementById('loader');
    l.value = 'quilt';
    l.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('button[data-site="mcmod"]').click();
  })()`);
  opened = await windowOpened(evalVal);
  check('MC百科 Quilt 只筛版本、不塞未核实参数',
    opened.includes('mcver=1.20.1') && !opened.includes('api='), opened);

  const cardHref = await evalVal('document.querySelector(\'[data-site-link="modrinth"]\').href');
  check('站点的浏览链接随设置更新', cardHref.includes('g=1.20.1') && cardHref.includes('l=quilt'), cardHref);

  await evalVal(`(() => {
    const q = document.getElementById('q');
    q.value = 'sodium';
    q.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  opened = await windowOpened(evalVal);
  check('回车搜 Modrinth', opened.includes('q=sodium') && opened.includes('g=1.20.1') && opened.includes('l=quilt'), opened);

  // 安装：页面内模拟浏览器文件夹句柄；不接触真实文件系统。
  await evalVal(`(() => {
    window.__writes = [];
    window.__confirm = true;
    window.__mockFiles = new Map([
      ['existing-one.jar', new Uint8Array([1, 2, 3])],
      ['existing-two.jar', new Uint8Array(2048)],
      ['notes.txt', new Uint8Array([65])]
    ]);
    function picker(name) {
      if (name !== 'mods') return { name: name };
      return {
        kind: 'directory', name: 'mods',
        queryPermission: async () => 'granted', requestPermission: async () => 'granted',
        entries: async function* () {
          for (const [n, data] of window.__mockFiles) {
            yield [n, { kind: 'file', getFile: async () => new File([data], n) }];
          }
          yield ['sub', { kind: 'directory' }];
        },
        getFileHandle: async function (n, options) {
          options = options || {};
          if (!window.__mockFiles.has(n)) {
            if (!options.create) throw new DOMException('not found', 'NotFoundError');
            window.__mockFiles.set(n, new Uint8Array(0));
          }
          return {
            kind: 'file', name: n,
            getFile: async () => new File([window.__mockFiles.get(n)], n),
            createWritable: async () => {
              let staged = null;
              return {
                write: async (blob) => { staged = new Uint8Array(await blob.arrayBuffer()); },
                close: async () => {
                  window.__mockFiles.set(n, staged || new Uint8Array(0));
                  window.__writes.push({ name: n, bytes: staged ? staged.length : 0 });
                },
                abort: async () => { window.__writes.push({ name: n, aborted: true }); }
              };
            }
          };
        }
      };
    }
    window.showDirectoryPicker = async () => picker('mods');
    window.confirm = () => window.__confirm;
    window.dropBytes = (name, text) => {
      const dt = new DataTransfer();
      dt.items.add(new File([text], name));
      document.getElementById('dropZone').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    };
    window.dropNames = (names) => {
      const dt = new DataTransfer();
      for (const n of names) dt.items.add(new File(['x'], n));
      document.getElementById('dropZone').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    };
  })()`);

  await evalVal(`window.dropNames(['existing-one.jar'])`);
  await sleep(120);
  check('未连接时拖入不写',
    (await evalVal('document.getElementById("connStatus").textContent')).includes('还没有连接') &&
    (await evalVal('window.__writes.length')) === 0);

  await evalVal(`document.getElementById('connectBtn').click()`);
  let ok = await waitFor('document.getElementById("connPill").textContent === "已连接"');
  await sleep(120);
  check('连接 mods 成功',
    ok && (await evalVal('document.getElementById("modsSummary").textContent')).includes('3 个文件') &&
    (await evalVal('document.getElementById("modsSummary").textContent')).includes('2 个 .jar'),
    await evalVal('document.getElementById("modsSummary").textContent'));
  check('列表列出已有文件', (await evalVal('document.getElementById("modsList").children.length')) === 3);

  await evalVal(`window.dropNames(['readme.txt'])`);
  await sleep(150);
  check('拒绝非 jar',
    (await evalVal('document.getElementById("connStatus").textContent')).includes('不是 .jar') &&
    (await evalVal('window.__writes.length')) === 0);

  await evalVal(`window.confirm = () => true; window.dropNames(['newmod.jar', 'readme.txt'])`);
  ok = await waitFor('document.getElementById("connStatus").textContent.includes("新放入 1 个")');
  await sleep(150);
  check('混合拖入只写 jar',
    ok && (await evalVal('window.__mockFiles.get("newmod.jar").length')) === 1 &&
    (await evalVal('document.getElementById("connStatus").textContent')).includes('跳过非 .jar：readme.txt'),
    await evalVal('document.getElementById("connStatus").textContent'));
  check('写完自动刷新列表',
    (await evalVal('document.getElementById("modsSummary").textContent')).includes('4 个文件') &&
    (await evalVal('document.getElementById("modsSummary").textContent')).includes('3 个 .jar'),
    await evalVal('document.getElementById("modsSummary").textContent'));

  await evalVal(`window.confirm = () => false; window.dropBytes('existing-one.jar', '123456789')`);
  ok = await waitFor('document.getElementById("connStatus").textContent.includes("取消覆盖 1 个")');
  await sleep(120);
  check('同名取消不改旧文件',
    ok && (await evalVal('window.__mockFiles.get("existing-one.jar").length')) === 3,
    await evalVal('document.getElementById("connStatus").textContent'));

  await evalVal(`window.confirm = () => true; window.dropBytes('existing-two.jar', '1234')`);
  ok = await waitFor('document.getElementById("connStatus").textContent.includes("覆盖 1 个")');
  await sleep(200);
  check('同名确认后覆盖并报大小',
    ok && (await evalVal('window.__mockFiles.get("existing-two.jar").length')) === 4 &&
    (await evalVal('window.__writes.filter((w) => w.name === "existing-two.jar").slice(-1)[0].bytes')) === 4,
    await evalVal('document.getElementById("connStatus").textContent'));

  await evalVal(`window.showDirectoryPicker = async () => ({ name: 'documents' })`);
  await evalVal(`document.getElementById('connectBtn').click()`);
  await sleep(150);
  check('选错文件夹拒绝',
    (await evalVal('document.getElementById("connStatus").textContent')).includes('不是 mods') &&
    (await evalVal('window.__writes.length')) === 2 &&
    (await evalVal('window.__mockFiles.get("existing-one.jar").length')) === 3,
    await evalVal('document.getElementById("connStatus").textContent'));

  await evalVal(`window.showDirectoryPicker = async () => { throw new DOMException('The user aborted a request.', 'AbortError'); }`);
  await evalVal(`document.getElementById('connectBtn').click()`);
  await sleep(150);
  check('取消选择不报错也不丢旧连接',
    (await evalVal('document.getElementById("connStatus").textContent')).includes('没有选新的文件夹') &&
    (await evalVal('document.getElementById("connPill").textContent')) === '已连接',
    await evalVal('document.getElementById("connStatus").textContent'));

  check('全程无未捕获异常', exceptions.length === 0, exceptions.join(' || '));
} catch (e) {
  check('测试脚本执行', false, e.stack);
} finally {
  try { ws?.close(); } catch {}
  try {
    if (child.pid && process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
      await sleep(300);
    }
  } catch {}
  try { await sleep(300); fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  const failed = checks.filter((c) => !c.ok);
  const result = {
    time: new Date().toISOString(),
    passed: checks.length - failed.length,
    failed: failed.length,
    checks,
    note: 'showDirectoryPicker / 目录为页面内 mock，只验证页面控制流；没有向真实 mods 目录写入测试文件。'
  };
  if (process.env.RESULT_PATH) {
    fs.writeFileSync(path.resolve(process.env.RESULT_PATH), JSON.stringify(result, null, 2));
  }
  console.log(`\nRESULT ${result.passed}/${checks.length} passed; ${result.failed} failed`);
  process.exitCode = failed.length ? 1 : 0;
}

async function windowOpened(evalVal) {
  return await evalVal('window.__opened[window.__opened.length - 1]');
}
