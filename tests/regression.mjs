import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBridge } from '../ai-bridge.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const screenshots = process.env.GONGJI_SCREENSHOT_DIR && path.resolve(process.env.GONGJI_SCREENSHOT_DIR);
if (screenshots) fs.mkdirSync(screenshots, { recursive: true });
const app = path.join(root, fs.readdirSync(root).find(name => name.endsWith('.html')));
const html = fs.readFileSync(app, 'utf8');
for (const [index, script] of [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].entries()) {
  new vm.Script(script[1], { filename: `inline-${index + 1}.js` });
}
assert.equal(typeof WebSocket, 'function', 'Run with Node.js 22 or newer.');
const browser = [
  process.env.GONGJI_BROWSER_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].find(candidate => candidate && fs.existsSync(candidate));
assert.ok(browser, 'Set GONGJI_BROWSER_PATH to a Chrome or Edge executable.');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gongji-regression-'));
const downloads = path.join(scratch, 'downloads');
fs.mkdirSync(downloads);
const child = spawn(browser, [
  '--headless=new', '--remote-debugging-port=0', '--no-first-run',
  '--no-default-browser-check', '--disable-background-networking',
  '--disable-component-update', '--disable-sync', '--window-size=1440,1000',
  `--user-data-dir=${path.join(scratch, 'profile')}`, 'about:blank'
], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
const exited = new Promise(resolve => child.once('exit', resolve));
const pending = new Map();
const errors = [];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let socket, sessionId, sequence = 0, passed = 0;
let aiBridge, aiUpstream;

function send(method, params = {}, session = sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, 15000);
    pending.set(id, {
      resolve: result => { clearTimeout(timer); resolve(result); },
      reject: error => { clearTimeout(timer); reject(error); }
    });
    socket.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
  });
}

async function evaluate(expression) {
  const response = await send('Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true, userGesture: true
  });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
  }
  return response.result.value;
}

async function waitFor(check, label) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(80);
  }
  throw new Error(`Timeout: ${label}`);
}

async function click(selector) {
  await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Missing control: ' + ${JSON.stringify(selector)});
    el.click();
    return safetyTask;
  })()`);
}

async function fill(values) {
  await evaluate(`(() => {
    for (const [selector, value] of ${JSON.stringify(values)}) {
      const el = document.querySelector(selector);
      if (!el) throw new Error('Missing field: ' + selector);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  })()`);
}

async function navigate(view) {
  if (['data','link','ai','account'].includes(view)) {
    if (!await evaluate(`!!$('.manage-nav')`)) await click('.nav-item[data-view="settings"]');
    await click(`[data-manage-view="${view}"]`);
  } else await click(`.nav-item[data-view="${view}"]`);
}

async function capture(name) {
  if (!screenshots) return;
  await evaluate(`document.querySelector('#toast-root').innerHTML = '';
    new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(screenshots, name + '.png'), Buffer.from(data, 'base64'));
}

async function reload() {
  await send('Page.reload');
  await waitFor(() => evaluate("document.readyState === 'complete' && typeof blob !== 'undefined' && blob !== null"), 'initialization');
}

async function register(user) {
  await fill([
    ['#reg-user', user], ['#reg-display', user],
    ['#reg-pass', 'qa-password'], ['#reg-pass2', 'qa-password']
  ]);
  await evaluate("document.querySelector('#register-form').requestSubmit()");
  await waitFor(() => evaluate(`currentUser === ${JSON.stringify(user)} && !!document.querySelector('#wc-later')`), 'registration');
  await click('#wc-later');
}

async function login(user, password = 'qa-password') {
  await fill([['#login-user', user], ['#login-pass', password]]);
  await evaluate("document.querySelector('#login-form').requestSubmit()");
  await waitFor(() => evaluate(`currentUser === ${JSON.stringify(user)} && !document.querySelector('#app-shell').classList.contains('hidden')`), 'login');
}

async function logout() {
  await click('#logout-btn');
  await waitFor(() => evaluate("currentUser === null && !document.querySelector('#auth-screen').classList.contains('hidden')"), 'logout');
}

async function installFileHandle(data = '') {
  await evaluate(`(() => {
    const state = { name: 'qa-data.json', data: ${JSON.stringify(typeof data === 'string' ? data : JSON.stringify(data))}, fail: false, permission: 'granted', writes: 0 };
    const handle = {
      name: state.name,
      async queryPermission() { return state.permission; },
      async requestPermission() { return state.permission; },
      async getFile() { return new File([state.data], state.name); },
      async createWritable() {
        if (state.fail) throw new Error('Injected write failure');
        return {
          async write(data) { state.data = data; state.writes++; },
          async close() {
            if (state.holdNextClose) {
              state.holdNextClose = false;
              await new Promise(resolve => { state.finishClose = resolve; });
              state.finishClose = null;
            }
          }
        };
      }
    };
    window.qaFile = state;
    window.qaHandle = handle;
    if (!window.qaBindings) window.qaBindings = new Map();
    window.idbSet = async (key, value) => { qaBindings.set(key, value); };
    window.idbGet = async key => qaBindings.get(key);
    window.showSaveFilePicker = async () => handle;
    window.showOpenFilePicker = async () => [handle];
  })()`);
}

async function withFreshDevice(run) {
  const original = sessionId;
  const { browserContextId } = await send('Target.createBrowserContext', {}, null);
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId }, null);
    ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }, null));
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Page.navigate', { url: pathToFileURL(app).href });
    await waitFor(() => evaluate("document.readyState === 'complete' && typeof blob !== 'undefined' && blob !== null"), 'fresh device');
    return await run();
  } finally {
    await send('Target.disposeBrowserContext', { browserContextId }, null);
    sessionId = original;
    await send('Page.bringToFront');
  }
}

async function importData(data) {
  await evaluate(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([${JSON.stringify(JSON.stringify(data))}], 'qa.json', { type: 'application/json' }));
    const input = document.querySelector('#import-file');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(() => evaluate("!!document.querySelector('#imp-merge')"), 'import dialog');
}

async function test(name, run) {
  await run();
  assert.deepEqual(errors, [], `${name}: browser errors`);
  passed++;
  console.log(`PASS ${name}`);
}

try {
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Browser startup timeout')), 20000);
    let output = '';
    child.stderr.on('data', data => {
      output += data;
      const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Browser exited: ${code}`)); });
  });
  socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (request) {
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    }
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      errors.push(message.params.args.map(arg => arg.value || arg.description || '').join(' '));
    }
  });
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads }, null);
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' }, null);
  ({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }, null));
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: pathToFileURL(app).href });
  await waitFor(() => evaluate("document.readyState === 'complete' && typeof blob !== 'undefined' && blob !== null"), 'initialization');

  await test('registration and remembered login persist', async () => {
    await register('qa_alpha');
    await reload();
    assert.equal(await evaluate('currentUser'), 'qa_alpha');
    assert.equal(await evaluate("!!JSON.parse(localStorage.getItem(LS_KEY)).accounts.qa_alpha.hash"), true);
  });

  await test('AI works from a file URL through the local bridge, including models and both protocols', async () => {
    const calls = [];
    aiUpstream = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ url: req.url, body });
      // No CORS headers: this reproduces the actual provider's browser restriction.
      res.setHeader('Content-Type', 'application/json');
      if (req.url.endsWith('/models')) {
        res.end(JSON.stringify({ data: [{ id: 'test-model' }, { id: 'other-model' }, { id: 'test-model' }] }));
      } else if (req.url.includes('/auth/')) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: { message: 'Invalid qa-ai-key' } }));
      } else if (req.url.includes('/root/v1/') || (req.url.includes('/responses/') && req.url.endsWith('/chat/completions'))) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: { message: 'Unsupported endpoint' } }));
      } else if (req.url.endsWith('/responses')) {
        if (req.url.includes('/stream/')) {
          res.setHeader('Content-Type', 'text/event-stream');
          res.end('data: {"type":"response.output_text.delta","delta":"Stream result"}\n\ndata: [DONE]\n\n');
        } else {
          res.end(JSON.stringify({ output: [{ type: 'reasoning', summary: [] },
            { type: 'message', content: [{ type: 'output_text', text: 'Responses result' }] }] }));
        }
      } else {
        res.end(JSON.stringify({ choices: [{ message: { content: 'Chat result' } }] }));
      }
    });
    aiBridge = createBridge();
    aiUpstream.listen(0, '127.0.0.1');
    aiBridge.listen(0, '127.0.0.1');
    await Promise.all([once(aiUpstream, 'listening'), once(aiBridge, 'listening')]);
    const bridgeBase = `http://127.0.0.1:${aiBridge.address().port}`;
    const apiBase = `http://127.0.0.1:${aiUpstream.address().port}`;
    await withFreshDevice(async () => {
      await evaluate(`window.qaRealFetch = fetch; window.fetch = (url, init) => qaRealFetch(
        String(url).replace('http://127.0.0.1:17654', ${JSON.stringify(bridgeBase)}), init);
        window.qaBridgeFetch = window.fetch`);
      await register('qa_ai');
      await navigate('ai');
      await fill([['#ai-base', apiBase + '/responses/v1'], ['#ai-key', 'qa-ai-key'], ['#ai-model', 'test-model']]);
      await click('#btn-ai-models');
      await waitFor(() => evaluate("!document.querySelector('#btn-ai-models').disabled"), 'AI model list');
      assert.equal(await evaluate("document.querySelector('#ai-model-list-field').hidden"), false);
      assert.equal(await evaluate("document.querySelector('#ai-model-list').options.length"), 3);
      for (const width of [1440, 390]) {
        await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 500 });
        await evaluate("document.querySelector('#ai-base').closest('section').scrollIntoView({ block:'start' })");
        await capture(`ai-settings-${width}`);
        assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), true, `AI settings at ${width}px`);
        assert.equal(await evaluate(`['ai-base','ai-key','ai-model','btn-ai-models','ai-model-list','ai-protocol','ai-transport','btn-ai-start'].every(id => {
          const rect = document.getElementById(id).getBoundingClientRect();
          return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth;
        })`), true, `AI controls at ${width}px`);
      }
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
      await fill([['#ai-model-list', 'other-model']]);
      assert.equal(await evaluate("document.querySelector('#ai-model').value"), 'other-model');
      await click('#btn-ai-test');
      await waitFor(() => evaluate("!document.querySelector('#btn-ai-test').disabled"), 'Responses connection test');
      assert.match(await evaluate("document.querySelector('#ai-test-status').textContent"), /Responses result/);
      const attempts = calls.filter(call => !call.url.endsWith('/models'));
      assert.deepEqual(attempts.map(call => call.url), ['/responses/v1/chat/completions', '/responses/v1/responses']);
      assert.equal(attempts[1].body.model, 'other-model');
      assert.equal(attempts[1].body.temperature, undefined);
      assert.equal(attempts[1].body.store, false);
      for (const [base, protocol, expected] of [
        ['/chat/v1/chat/completions', 'auto', 'Chat result'],
        ['/root/v1', 'chat', 'Chat result'],
        ['/stream/v1/responses', 'auto', 'Stream result']
      ]) {
        await fill([['#ai-base', apiBase + base], ['#ai-protocol', protocol]]);
        await click('#btn-ai-test');
        await waitFor(() => evaluate("!document.querySelector('#btn-ai-test').disabled"), 'AI endpoint compatibility');
        assert.match(await evaluate("document.querySelector('#ai-test-status').textContent"), new RegExp(expected));
      }
      const beforeAuth = calls.length;
      await fill([['#ai-base', apiBase + '/auth/v1'], ['#ai-protocol', 'auto']]);
      await click('#btn-ai-test');
      await waitFor(() => evaluate("!document.querySelector('#btn-ai-test').disabled"), 'authentication error');
      const error = await evaluate("document.querySelector('#ai-test-status').textContent");
      assert.match(error, /HTTP 401/);
      assert.equal(error.includes('qa-ai-key'), false);
      assert.equal(calls.length - beforeAuth, 1, 'Do not retry authorization failures');
      await fill([['#ai-base', apiBase + '/responses/v1'], ['#ai-protocol', 'responses'], ['#ai-transport', 'local']]);
      await click('#ai-toggle');
      await click('#btn-ai-save');
      assert.equal(await evaluate('currentSettings().ai.protocol'), 'responses');
      assert.equal(await evaluate('currentSettings().ai.transport'), 'local');
      await navigate('daily');
      await fill([['#f-content', 'AI report source']]);
      await click('#btn-add');
      await navigate('weekly');
      await click('#w-ai');
      await waitFor(() => evaluate("document.querySelector('#w-report').textContent === 'Responses result'"), 'weekly AI report');
      await click('#w-toggle');
      assert.match(await evaluate("document.querySelector('#w-report').textContent"), /AI report source/);
      await navigate('monthly');
      await click('#mm-ai');
      await waitFor(() => evaluate("document.querySelector('#mm-report').textContent === 'Responses result'"), 'monthly AI report');
      await navigate('ai');
      await evaluate(`window.qaAiOnline = false;
        window.qaAiLaunches = 0;
        window.qaAiDropNextRequest = false;
        window.aiOpenLauncher = () => {
          qaAiLaunches++;
          setTimeout(() => { qaAiOnline = true; }, 80);
        };
        window.fetch = (url, init) => {
          if (String(url).startsWith('http://127.0.0.1:17654')) {
            if (qaAiOnline && qaAiDropNextRequest && String(url).endsWith('/request')) {
              qaAiDropNextRequest = false;
              qaAiOnline = false;
            }
            if (!qaAiOnline) return Promise.reject(new TypeError('offline'));
          }
          return qaBridgeFetch(url, init);
        };
        refreshAIServiceStatus()`);
      assert.equal(await evaluate("document.querySelector('#btn-ai-start').disabled"), false);
      await click('#btn-ai-start');
      await waitFor(() => evaluate("document.querySelector('#ai-service-status').textContent.includes('\\u5df2\\u5c31\\u7eea')"), 'web AI service launch');
      assert.equal(await evaluate('qaAiLaunches'), 1);
      await evaluate('qaAiOnline = false');
      await click('#btn-ai-test');
      await waitFor(() => evaluate("!document.querySelector('#btn-ai-test').disabled"), 'missing bridge error');
      assert.equal(await evaluate("!!document.querySelector('#ai-launch-confirm')"), true);
      await click('#ai-launch-cancel');
      assert.equal(await evaluate('qaAiLaunches'), 1, 'Cancel must not launch a native application');
      await click('#btn-ai-test');
      await waitFor(() => evaluate("!!document.querySelector('#ai-launch-confirm')"), 'start and resume dialog');
      await click('#ai-launch-confirm');
      await waitFor(() => evaluate("document.querySelector('#ai-test-status').textContent.includes('Responses result')"), 'automatic connection retry');
      assert.equal(await evaluate('qaAiLaunches'), 2);
      await evaluate('qaAiOnline = false');
      await click('#btn-ai-models');
      await waitFor(() => evaluate("!!document.querySelector('#ai-launch-confirm')"), 'model list startup dialog');
      await click('#ai-launch-confirm');
      await waitFor(() => evaluate("!document.querySelector('#ai-model-list-field').hidden"), 'automatic model list retry');
      assert.equal(await evaluate('qaAiLaunches'), 3);
      await navigate('weekly');
      await evaluate('qaAiOnline = false');
      await click('#w-ai');
      await waitFor(() => evaluate("!!document.querySelector('#ai-launch-confirm')"), 'report startup dialog');
      await click('#ai-launch-confirm');
      await waitFor(() => evaluate("!document.querySelector('#ai-launch-confirm') && !document.querySelector('#w-ai').disabled"), 'automatic report retry');
      assert.equal(await evaluate("document.querySelector('#w-report').textContent"), 'Responses result');
      assert.equal(await evaluate('qaAiLaunches'), 4);
      await navigate('ai');
      await evaluate('qaAiDropNextRequest = true');
      await click('#btn-ai-test');
      await waitFor(() => evaluate("!document.querySelector('#btn-ai-test').disabled"), 'bridge stops after health check');
      assert.equal(await evaluate("!!document.querySelector('#ai-launch-confirm')"), true,
        'A bridge that stops after health succeeds must offer to restart');
      await click('#ai-launch-confirm');
      await waitFor(() => evaluate("!document.querySelector('#ai-launch-confirm') && !document.querySelector('#btn-ai-test').disabled"), 'restart interrupted bridge and retry');
      assert.match(await evaluate("document.querySelector('#ai-test-status').textContent"), /Responses result/);
      assert.equal(await evaluate('qaAiLaunches'), 5);
      const launchError = await evaluate(`(async () => {
        qaAiOnline = false;
        window.aiOpenLauncher = () => { qaAiLaunches++; };
        try { await aiStartBridge(350); return ''; } catch(error) { return error.message; }
      })()`);
      assert.match(launchError, /首次使用/);
      assert.equal(await evaluate('aiBridgeStartTask'), null, 'Failed startup must allow another attempt');
      await navigate('ai');
      await fill([['#ai-transport', 'direct']]);
      await evaluate("window.fetch = () => Promise.reject(new TypeError('offline'))");
      await click('#btn-ai-test');
      await waitFor(() => evaluate("!document.querySelector('#btn-ai-test').disabled"), 'direct connection error');
      assert.equal(await evaluate("!!document.querySelector('#ai-launch-confirm')"), false, 'Direct mode must not start native software');
    });
    await Promise.all([new Promise(resolve => aiBridge.close(resolve)), new Promise(resolve => aiUpstream.close(resolve))]);
    aiBridge = aiUpstream = null;
  });

  await test('old browser drafts migrate into the unified personal JSON', async () => {
    await evaluate(`(() => {
      const settings = currentSettings();
      delete settings.draft; delete settings.draftUpdatedAt;
      saveLS();
      localStorage.setItem(dailyDraftKey(), JSON.stringify({
        date:todayStr(), category:CATEGORIES[0], content:'Old browser-only draft'
      }));
    })()`);
    await reload();
    assert.equal(await evaluate('personalBlob().settings.users.qa_alpha.draft.content'), 'Old browser-only draft');
    await evaluate("clearDailyDraft(); persistUserState(); buildDaily()");
  });

  await test('empty weekly reports support navigation and custom dates', async () => {
    await navigate('weekly');
    for (const action of ['w-prev', 'w-next', 'w-now']) await click(`[data-nav="${action}"]`);
    await fill([['#wr-start', '2025-01-01'], ['#wr-end', '2025-01-07']]);
    await click('[data-nav="wr-apply"]');
    await click('[data-nav="w-prev"]');
    await click('[data-nav="w-next"]');
    assert.equal(await evaluate("!!document.querySelector('#view-root .empty')"), true);
    assert.equal(await evaluate("document.querySelector('#wr-start').value"), '2025-01-01');
  });

  await test('empty monthly reports support month and year boundaries', async () => {
    await navigate('monthly');
    await fill([['#m-month', '2025-01']]);
    await click('[data-nav="m-prev"]');
    assert.equal(await evaluate("document.querySelector('#m-month').value"), '2024-12');
    await click('[data-nav="m-next"]');
    await click('[data-nav="m-now"]');
    assert.equal(await evaluate("!!document.querySelector('#view-root .empty')"), true);
  });

  await test('draft fields survive navigation and reload', async () => {
    await navigate('daily');
    const today = await evaluate('todayStr()');
    const expected = [today, 'QA project', '\u6d4b\u8bd5', '2.5', 'Draft survives'];
    await fill(['f-date', 'f-project', 'f-category', 'f-hours', 'f-content'].map((id, index) => [`#${id}`, expected[index]]));
    await click('#f-status button:nth-child(2)');
    await waitFor(() => evaluate("JSON.parse(localStorage.getItem(dailyDraftKey())).status === segVal('f-status')"), 'draft status');
    for (const view of ['weekly', 'monthly', 'settings']) {
      await navigate(view);
      await navigate('daily');
      assert.deepEqual(await evaluate("['f-date','f-project','f-category','f-hours','f-content'].map(id => document.getElementById(id).value)"), expected);
    }
    await reload();
    assert.equal(await evaluate("document.querySelector('#f-content').value"), 'Draft survives');
    assert.equal(await evaluate("document.querySelector('#f-status button:nth-child(2)').classList.contains('active')"), true);
  });

  await test('accounts keep separate drafts and records', async () => {
    await logout();
    await click('#auth-tabs button[data-tab="register"]');
    await register('qa_beta');
    assert.equal(await evaluate("document.querySelector('#f-content').value"), '');
    await fill([['#f-content', 'Beta draft']]);
    await logout();
    await login('qa_alpha');
    assert.equal(await evaluate("document.querySelector('#f-content').value"), 'Draft survives');
    await click('#btn-add');
    assert.equal(await evaluate('localStorage.getItem(dailyDraftKey())'), null);
    await reload();
    assert.equal(await evaluate('myRecords().length'), 1);
    assert.equal(await evaluate("document.querySelector('#f-content').value"), '');
  });

  await test('weekly editing and deleting the last record render correctly', async () => {
    await navigate('weekly');
    assert.match(await evaluate("document.querySelector('#w-report').textContent"), /Draft survives/);
    await click('[data-act="edit"]');
    await fill([['#m-content', 'Edited report record']]);
    await click('#m-save');
    assert.match(await evaluate("document.querySelector('#w-report').textContent"), /Edited report record/);
    await click('[data-act="del"]');
    await click('#confirm-ok');
    assert.equal(await evaluate("!!document.querySelector('#view-root .empty')"), true);
  });

  await test('monthly report modes and deleting the last record work', async () => {
    await navigate('daily');
    await fill([['#f-content', 'Monthly report record']]);
    await click('#btn-add');
    await navigate('monthly');
    await click('#m-mode button:nth-child(2)');
    assert.match(await evaluate("document.querySelector('#mm-report').textContent"), /Monthly report record/);
    await click('#m-mode button:first-child');
    await click('[data-act="del"]');
    await click('#confirm-ok');
    assert.equal(await evaluate("!!document.querySelector('#view-root .empty')"), true);
    await navigate('daily');
    await fill([['#f-content', 'Persistent backup record']]);
    await click('#btn-add');
  });

  await test('custom categories can be temporary or saved to the current account', async () => {
    assert.equal(await evaluate("Array.from(document.querySelector('#f-category').options).some(option => option.value === 'BUG \\u4fee\\u590d')"), true);
    for (const [name, remember] of [['One-off category', false], ['My category', true]]) {
      await fill([['#f-category', '\u5176\u4ed6'], ['#f-category-name', name], ['#f-content', `Record for ${name}`]]);
      if (remember) await click('#f-category-remember');
      await click('#btn-add');
      assert.equal(await evaluate('myRecords().at(-1).category'), name);
      assert.equal(await evaluate(`currentSettings().categories.includes(${JSON.stringify(name)})`), remember);
      assert.equal(await evaluate(`Array.from(document.querySelector('#filter-category').options).some(option => option.value === ${JSON.stringify(name)})`), true);
      const id = await evaluate('myRecords().at(-1).id');
      await click(`[data-id="${id}"] [data-act="del"]`);
      await click('#confirm-ok');
    }
    await navigate('settings');
    assert.match(await evaluate("document.querySelector('#my-categories-list').textContent"), /My category/);
    await navigate('daily');
    assert.equal(await evaluate("Array.from(document.querySelector('#f-category').options).some(option => option.value === 'My category')"), true);
    assert.equal(await evaluate("Array.from(document.querySelector('#f-category').options).some(option => option.value === 'One-off category')"), false);
    assert.equal(await evaluate('myRecords().length'), 1);
  });

  await test('saved categories do not appear in another account', async () => {
    await logout();
    await login('qa_beta');
    assert.equal(await evaluate("currentSettings().categories.includes('My category')"), false);
    assert.equal(await evaluate("Array.from(document.querySelector('#f-category').options).some(option => option.value === 'My category')"), false);
    assert.deepEqual(await evaluate('Object.keys(personalBlob().accounts)'), ['qa_beta']);
    await logout();
    await login('qa_alpha');
    assert.equal(await evaluate("currentSettings().categories.includes('My category')"), true);
  });

  await test('editing supports custom categories and preserves historical filtering', async () => {
    await click('[data-act="edit"]');
    await fill([['#m-category', '\u5176\u4ed6'], ['#m-category-name', 'Edited category']]);
    await click('#m-save');
    assert.equal(await evaluate('myRecords()[0].category'), 'Edited category');
    await click('[data-act="edit"]');
    assert.equal(await evaluate("document.querySelector('#m-category').value"), 'Edited category');
    await click('#m-cancel');
    assert.equal(await evaluate("Array.from(document.querySelector('#filter-category').options).some(option => option.value === 'Edited category')"), true);
  });

  await test('removing a saved category preserves existing records and their filter', async () => {
    await click('[data-act="edit"]');
    await fill([['#m-category', '\u5176\u4ed6'], ['#m-category-name', 'Removable personal category']]);
    await click('#m-category-remember');
    await click('#m-save');
    await navigate('settings');
    await click('[data-remove-category="Removable personal category"]');
    assert.equal(await evaluate("currentSettings().categories.includes('Removable personal category')"), false);
    await navigate('daily');
    assert.equal(await evaluate('myRecords()[0].category'), 'Removable personal category');
    assert.equal(await evaluate("Array.from(document.querySelector('#f-category').options).some(option => option.value === 'Removable personal category')"), false);
    assert.equal(await evaluate("Array.from(document.querySelector('#filter-category').options).some(option => option.value === 'Removable personal category')"), true);
  });

  await test('JSON binding and automatic writes preserve accounts and records', async () => {
    await navigate('data');
    await installFileHandle();
    await click('#btn-file-new');
    await waitFor(() => evaluate("!!document.querySelector('#btn-file-unbind')"), 'binding');
    assert.equal(await evaluate('JSON.parse(qaFile.data).records.qa_alpha.length'), 1);
    assert.deepEqual(await evaluate('Object.keys(JSON.parse(qaFile.data).accounts)'), ['qa_alpha']);
    assert.deepEqual(await evaluate('Object.keys(JSON.parse(qaFile.data).settings.users)'), ['qa_alpha']);
    assert.equal(await evaluate("!!document.querySelector('#ds-status .green')"), true);
    await navigate('daily');
    await fill([['#f-content', 'Automatically saved record']]);
    await click('#btn-add');
    await waitFor(() => evaluate('JSON.parse(qaFile.data).records.qa_alpha.length === 2'), 'automatic write');
  });

  await test('typing during an automatic file write keeps the same editor, focus and caret', async () => {
    await withFreshDevice(async () => {
      await register('qa_typing');
      await navigate('data');
      await installFileHandle();
      await click('#btn-file-new');
      await waitFor(() => evaluate('fileConnected && qaFile.writes > 0'), 'typing test binding');
      await navigate('daily');
      await evaluate(`window.qaEditor = document.querySelector('#f-content');
        qaEditor.focus(); qaFile.holdNextClose = true`);
      await send('Input.insertText', { text: 'Before autosave' });
      await waitFor(() => evaluate('!!qaFile.finishClose'), 'automatic write awaiting close');
      await send('Input.insertText', { text: ' and while writing' });
      const caret = await evaluate('qaEditor.selectionStart');
      await evaluate(`(async () => { qaFile.finishClose(); await fileTask; })()`);
      assert.equal(await evaluate('qaEditor.isConnected && document.activeElement === qaEditor'), true,
        'Completing autosave must not replace or blur the editor');
      assert.equal(await evaluate('qaEditor.selectionStart'), caret);
      await send('Input.insertText', { text: ' and still typing' });
      assert.equal(await evaluate("document.querySelector('#f-content').value"),
        'Before autosave and while writing and still typing');
      assert.equal(await evaluate('writeToFileNow()'), true);
      assert.equal(await evaluate('JSON.parse(qaFile.data).settings.users.qa_typing.draft.content'),
        'Before autosave and while writing and still typing');
    });
  });

  await test('background record and category updates preserve focused fields and selections', async () => {
    await withFreshDevice(async () => {
      await register('qa_focus');
      await navigate('data');
      await installFileHandle();
      await click('#btn-file-new');
      await waitFor(() => evaluate('fileConnected && qaFile.writes > 0'), 'focus test binding');
      await navigate('daily');
      await fill([['#f-content', 'Record available for editing']]);
      await click('#btn-add');
      await fill([['#f-category', '\u5176\u4ed6'], ['#f-project', 'Project draft'],
        ['#f-category-name', 'Category draft'], ['#f-content', 'Content draft']]);
      for (const selector of ['#f-project', '#f-category-name', '#f-content', '#filter-q', '#m-content']) {
        if (selector === '#m-content') {
          await fill([['#filter-q', '']]);
          await click('[data-act="edit"]');
        }
        const before = await evaluate(`(() => {
          const editor = document.querySelector(${JSON.stringify(selector)});
          window.qaFocused = editor;
          editor.focus();
          editor.setSelectionRange(1, Math.min(5, editor.value.length), 'backward');
          return [editor.value, editor.selectionStart, editor.selectionEnd, editor.selectionDirection];
        })()`);
        assert.equal(await evaluate(`(async () => {
          clearTimeout(fwTimer);
          const data = personalBlob(), settings = data.settings.users.qa_focus;
          settings.categories.push(${JSON.stringify('Synced category ' + selector)});
          settings.updatedAt = Math.max(Date.now(), (settings.updatedAt || 0) + 1);
          data.records.qa_focus[0].project = ${JSON.stringify('Synced project ' + selector)};
          data.records.qa_focus[0].updatedAt = Math.max(Date.now(), data.records.qa_focus[0].updatedAt + 1);
          qaFile.data = JSON.stringify(data);
          return syncFromFile();
        })()`), true);
        assert.equal(await evaluate('qaFocused.isConnected && document.activeElement === qaFocused'), true, selector);
        assert.deepEqual(await evaluate('[qaFocused.value, qaFocused.selectionStart, qaFocused.selectionEnd, qaFocused.selectionDirection]'),
          before, selector + ' selection');
        assert.equal(await evaluate(`currentSettings().categories.includes(${JSON.stringify('Synced category ' + selector)})`), true);
        const expected = before[0].slice(0, before[1]) + '_continued' + before[0].slice(before[2]);
        await send('Input.insertText', { text: '_continued' });
        assert.equal(await evaluate('qaFocused.value'), expected, selector + ' continued input');
        if (selector === '#m-content') await click('#m-cancel');
      }
    });
  });

  await test('idle remote drafts update and clear in place without stealing focus', async () => {
    await withFreshDevice(async () => {
      await register('qa_idle_draft');
      await navigate('data');
      await installFileHandle();
      await click('#btn-file-new');
      await waitFor(() => evaluate('fileConnected && qaFile.writes > 0'), 'idle draft binding');
      await navigate('daily');
      await evaluate(`window.qaEditor = document.querySelector('#f-content');
        document.querySelector('#filter-q').focus()`);
      assert.equal(await evaluate(`(async () => {
        const data = personalBlob(), settings = data.settings.users.qa_idle_draft;
        settings.draft = { date:todayStr(), project:'Remote project', category:'\\u5176\\u4ed6',
          customCategory:'Remote category', rememberCategory:true, hours:'3', status:'\\u8fdb\\u884c\\u4e2d',
          content:'Remote unfinished draft' };
        settings.draftUpdatedAt = Math.max(Date.now(), (settings.draftUpdatedAt || 0) + 1);
        qaFile.data = JSON.stringify(data);
        return syncFromFile();
      })()`), true);
      assert.equal(await evaluate("qaEditor.isConnected && document.activeElement.id === 'filter-q'"), true);
      assert.deepEqual(await evaluate(`['f-project','f-category-name','f-hours','f-content'].map(id => document.getElementById(id).value)`),
        ['Remote project', 'Remote category', '3', 'Remote unfinished draft']);
      assert.equal(await evaluate("document.querySelector('#f-category-custom').hidden"), false);
      assert.equal(await evaluate("document.querySelector('#f-category-remember').checked"), true);
      assert.equal(await evaluate("segVal('f-status')"), '\u8fdb\u884c\u4e2d');
      assert.equal(await evaluate(`(async () => {
        const data = personalBlob(), settings = data.settings.users.qa_idle_draft;
        settings.draft = null;
        settings.draftUpdatedAt = Math.max(Date.now(), settings.draftUpdatedAt + 1);
        qaFile.data = JSON.stringify(data);
        return syncFromFile();
      })()`), true);
      assert.equal(await evaluate("qaEditor.isConnected && document.activeElement.id === 'filter-q'"), true);
      assert.deepEqual(await evaluate(`['f-project','f-category-name','f-hours','f-content'].map(id => document.getElementById(id).value)`),
        ['', '', '', '']);
      assert.equal(await evaluate("document.querySelector('#f-category-custom').hidden"), true);
      assert.equal(await evaluate("document.querySelector('#f-category-remember').checked"), false);
      assert.equal(await evaluate("segVal('f-status')"), '\u5df2\u5b8c\u6210');
    });
  });

  await test('a newer remote draft cannot interrupt active IME composition', async () => {
    await withFreshDevice(async () => {
      await register('qa_ime');
      await navigate('data');
      await installFileHandle();
      await click('#btn-file-new');
      await waitFor(() => evaluate('fileConnected && qaFile.writes > 0'), 'IME test binding');
      await navigate('daily');
      await evaluate(`window.qaEditor = document.querySelector('#f-content');
        window.qaCompositionEnds = 0;
        qaEditor.addEventListener('compositionend', () => { qaCompositionEnds++; });
        qaEditor.focus()`);
      await send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
      assert.equal(await evaluate('qaEditor.value'), 'zhong');
      assert.equal(await evaluate(`(async () => {
        clearTimeout(fwTimer);
        const data = personalBlob(), settings = data.settings.users.qa_ime;
        settings.draft.content = 'Draft from another device';
        settings.draftUpdatedAt = Math.max(Date.now(), settings.draftUpdatedAt + 1);
        qaFile.data = JSON.stringify(data);
        return syncFromFile();
      })()`), true);
      assert.equal(await evaluate('qaEditor.isConnected && document.activeElement === qaEditor'), true);
      assert.equal(await evaluate('qaEditor.value'), 'zhong');
      assert.equal(await evaluate('qaCompositionEnds'), 0, 'Background sync must not end composition');
      assert.equal(await evaluate('JSON.parse(qaFile.data).settings.users.qa_ime.draft.content'), 'zhong');
      await send('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 });
      assert.equal(await evaluate('qaEditor.value'), 'zhongwen');
      await send('Input.insertText', { text: '\u4e2d\u6587' });
      assert.equal(await evaluate('qaEditor.value'), '\u4e2d\u6587');
      assert.equal(await evaluate('qaCompositionEnds'), 1);
      assert.equal(await evaluate('writeToFileNow()'), true);
      assert.equal(await evaluate('JSON.parse(qaFile.data).settings.users.qa_ime.draft.content'), '\u4e2d\u6587');
    });
  });

  await test('typing after a remote draft merge survives delayed file completion', async () => {
    await withFreshDevice(async () => {
      await register('qa_merge_typing');
      await navigate('data');
      await installFileHandle();
      await click('#btn-file-new');
      await waitFor(() => evaluate('fileConnected && qaFile.writes > 0'), 'merge typing binding');
      await navigate('daily');
      const remote = await evaluate('personalBlob()');
      await fill([['#f-content', 'Local record absent from the remote snapshot']]);
      await click('#btn-add');
      await evaluate(`(() => {
        clearTimeout(fwTimer);
        const data = ${JSON.stringify(remote)}, settings = data.settings.users.qa_merge_typing;
        settings.draft = { content:'Remote draft' };
        settings.draftUpdatedAt = Math.max(Date.now(), currentSettings().draftUpdatedAt + 1);
        qaFile.data = JSON.stringify(data);
        qaFile.holdNextClose = true;
        window.qaEditor = document.querySelector('#f-content');
        qaEditor.blur();
        window.qaSync = syncFromFile();
      })()`);
      await waitFor(() => evaluate('!!qaFile.finishClose'), 'merged file awaiting close');
      assert.equal(await evaluate('qaEditor.value'), 'Remote draft');
      await evaluate('qaEditor.focus(); qaEditor.setSelectionRange(qaEditor.value.length, qaEditor.value.length)');
      await send('Input.insertText', { text: ' with local continuation' });
      await evaluate(`(async () => { qaFile.finishClose(); await qaSync; })()`);
      assert.equal(await evaluate('qaEditor.isConnected && document.activeElement === qaEditor'), true);
      assert.equal(await evaluate('qaEditor.value'), 'Remote draft with local continuation');
      assert.equal(await evaluate('writeToFileNow()'), true);
      assert.equal(await evaluate('JSON.parse(qaFile.data).settings.users.qa_merge_typing.draft.content'),
        'Remote draft with local continuation');
      assert.equal(await evaluate('JSON.parse(qaFile.data).records.qa_merge_typing.length'), 1);
    });
  });

  await test('switching accounts restores separate JSON bindings without leaking data', async () => {
    await evaluate('window.qaAlphaFile = qaFile; window.qaAlphaHandle = qaHandle');
    await logout();
    await login('qa_beta');
    assert.equal(await evaluate('fileHandle'), null);
    await installFileHandle();
    await navigate('data');
    await click('#btn-file-new');
    await waitFor(() => evaluate('fileConnected'), 'beta file binding');
    assert.deepEqual(await evaluate('Object.keys(JSON.parse(qaFile.data).accounts)'), ['qa_beta']);
    await logout();
    await login('qa_alpha');
    assert.equal(await evaluate('fileHandle === qaAlphaHandle && fileOwner === "qa_alpha" && fileConnected'), true);
    assert.deepEqual(await evaluate('Object.keys(JSON.parse(qaAlphaFile.data).accounts)'), ['qa_alpha']);
    await evaluate(`window.qaFile = qaAlphaFile; window.qaHandle = qaAlphaHandle;
      window.showSaveFilePicker = async () => qaHandle; window.showOpenFilePicker = async () => [qaHandle]`);
  });

  await test('password change and manual login restore the file without a stale unbound warning', () => withFreshDevice(async () => {
    await register('qa_relogin');
    await fill([['#f-content','Retained record']]);
    await click('#btn-add');
    await installFileHandle();
    await evaluate('bindNewFile()');
    await navigate('account');
    await fill([['#pwd-old','qa-password'],['#pwd-new','qa-new-password'],['#pwd-confirm','wrong-password']]);
    await click('#btn-pwd');
    assert.match(await evaluate(`$('#toast-root').innerText`), /两次输入的新密码不一致/);
    await fill([['#pwd-confirm','qa-new-password']]);
    await click('#btn-pwd');
    await waitFor(() => evaluate(`$('#pwd-new').value === ''`),'password update');
    await logout();
    assert.equal(await evaluate('JSON.parse(qaFile.data).accounts.qa_relogin.hash === blob.accounts.qa_relogin.hash'),true);
    await evaluate(`qaHandle.queryPermission = () => new Promise(resolve => { window.finishPermission = resolve; }); void 0`);
    await login('qa_relogin','qa-new-password');
    await waitFor(() => evaluate('!!window.finishPermission'), 'delayed permission');
    assert.equal(await evaluate(`$('#banner-root').childElementCount`),0);
    assert.match(await evaluate(`$('#storage-location').textContent`),/正在恢复/);
    await navigate('data');
    assert.equal(await evaluate(`$('#btn-file-new').disabled && !$('#ds-reconnect')`),true);
    await evaluate(`finishPermission('granted')`);
    await waitFor(() => evaluate('!fileRestoring && fileConnected'), 'restored binding');
    assert.deepEqual(await evaluate(`[fileHandle === qaHandle, diskStatus()[0], $('#banner-root').childElementCount,
      !!$('#btn-file-unbind'),myRecords()[0].content]`),[true,'saved',0,true,'Retained record']);
    await logout();
    await evaluate(`qaHandle.queryPermission = async () => 'prompt'; void 0`);
    await login('qa_relogin','qa-new-password');
    await waitFor(() => evaluate(`!!$('#bn-reconnect')`),'permission warning');
    assert.equal(await evaluate(`!!$('#bn-bind')`),false);
    await click('#bn-reconnect');
    await waitFor(() => evaluate(`fileConnected && !$('#banner-root').childElementCount`),'reconnect clears warning');
  }));

  await test('unbound banner opens existing JSON separately from creating a file', () => withFreshDevice(async () => {
    await register('qa_picker');
    const backup = await evaluate(`personalBlob()`);
    await logout();
    await installFileHandle(backup);
    await evaluate(`window.picks = [];
      window.showOpenFilePicker = async () => { picks.push('open'); return [qaHandle]; };
      window.showSaveFilePicker = async () => { picks.push('save'); throw new DOMException('cancel','AbortError'); }; void 0`);
    await login('qa_picker');
    await waitFor(() => evaluate(`!!$('#bn-bind')`),'unbound banner');
    await click('#bn-bind');
    await waitFor(() => evaluate(`fileConnected && !$('#banner-root').childElementCount`),'open existing JSON');
    assert.deepEqual(await evaluate('picks'),['open']);
    await evaluate('unbindFile()');
    await click('#bn-new');
    assert.deepEqual(await evaluate('picks'),['open','save']);
    assert.equal(await evaluate(`!!$('#bn-bind') && !fileHandle`),true);
  }));

  await test('unbind and existing-file binding update the status controls', async () => {
    await navigate('data');
    await click('#btn-file-unbind');
    await waitFor(() => evaluate('fileHandle === null'), 'unbind');
    assert.equal(await evaluate("!!document.querySelector('#btn-file-unbind')"), false);
    await click('#btn-file-open');
    await waitFor(() => evaluate('fileConnected && !!document.querySelector("#btn-file-unbind")'), 'existing-file binding');
    assert.equal(await evaluate("!!document.querySelector('#ds-status .green')"), true);
  });

  await test('failed writes keep the reconnect warning and never claim success', async () => {
    await evaluate("qaFile.fail = true; qaFile.data = ''; clearTimeout(fwTimer); document.querySelector('#toast-root').innerHTML = ''");
    await click('#btn-file-new');
    await waitFor(() => evaluate('!fileConnected && !!document.querySelector("#ds-reconnect")'), 'failed binding');
    assert.equal(await evaluate("document.querySelector('#toast-root').textContent.includes('Injected write failure')"), true);
    assert.equal(await evaluate("document.querySelector('#toast-root').textContent.includes('\\u5df2\\u7ed1\\u5b9a')"), false);
    assert.equal(await evaluate("!!document.querySelector('#bn-reconnect')"), true);
    await click('#ds-reconnect');
    await waitFor(() => evaluate('!fileConnected && !!document.querySelector("#ds-reconnect")'), 'failed reconnection');
    assert.equal(await evaluate("document.querySelector('#toast-root').textContent.includes('\\u5df2\\u91cd\\u65b0\\u8fde\\u63a5')"), false);
    await evaluate("qaFile.fail = false; qaFile.data = ''");
    await click('#ds-reconnect');
    await waitFor(() => evaluate('fileConnected && !!document.querySelector("#ds-status .green")'), 'reconnection');
    assert.equal(await evaluate('JSON.parse(qaFile.data).records.qa_alpha.length'), 2);
    await evaluate("qaFile.fail = true; currentAccount().displayName = 'Changed while file unavailable'; currentAccount().updatedAt = Date.now(); commit()");
    await waitFor(() => evaluate('!fileConnected'), 'automatic write failure');
    assert.equal(await evaluate("!!document.querySelector('#ds-reconnect')"), true);
    await click('#btn-file-unbind');
    await waitFor(() => evaluate('fileHandle === null'), 'unbind failed file');
  });

  await test('export downloads valid JSON and preserves unsaved settings', async () => {
    await navigate('ai');
    await fill([['#ai-base', 'https://pending.example/v1'], ['#ai-model', 'unsaved-model']]);
    await navigate('data');
    await click('#btn-export');
    await waitFor(async () => fs.readdirSync(downloads).some(name => name.endsWith('.json')), 'backup download');
    const filename = fs.readdirSync(downloads).find(name => name.endsWith('.json'));
    const backup = JSON.parse(fs.readFileSync(path.join(downloads, filename), 'utf8'));
    assert.equal(backup.records.qa_alpha.length, 2);
    assert.ok(backup.accounts.qa_alpha.hash);
    assert.deepEqual(Object.keys(backup.accounts), ['qa_alpha']);
    assert.deepEqual(Object.keys(backup.settings.users), ['qa_alpha']);
    assert.ok(backup.settings.users.qa_alpha.categories.includes('My category'));
    assert.equal(backup.settings.session, null);
    assert.notEqual(backup.settings.users.qa_alpha.ai.model, 'unsaved-model');
    assert.equal(await evaluate("document.querySelector('#last-export').textContent === lastExportText()"), true);
    assert.ok(await evaluate('JSON.parse(localStorage.getItem(LS_KEY)).settings.lastExportAt'));
    await navigate('ai');
    assert.equal(await evaluate("document.querySelector('#ai-model').value"), 'unsaved-model');
  });

  let portableSnapshot;
  await test('personal JSON includes account, preferences, categories and unsaved drafts', async () => {
    await fill([['#ai-base', 'https://example.invalid/v1'], ['#ai-model', 'portable-model'], ['#ai-key', 'qa-fake-key']]);
    await click('#btn-ai-save');
    await navigate('settings');
    await click('#s-theme button[data-v="dark"]');
    await navigate('daily');
    await fill([['#f-category', '\u5176\u4ed6'], ['#f-category-name', 'Portable draft category'], ['#f-content', 'Draft for another computer']]);
    await click('#f-category-remember');
    portableSnapshot = await evaluate('personalBlob()');
    assert.ok(portableSnapshot.accounts.qa_alpha.hash);
    assert.ok(portableSnapshot.accounts.qa_alpha.salt);
    assert.equal(portableSnapshot.accounts.qa_alpha.password, undefined);
    assert.equal(portableSnapshot.settings.users.qa_alpha.draft.content, 'Draft for another computer');
    assert.equal(portableSnapshot.settings.users.qa_alpha.draft.customCategory, 'Portable draft category');
    assert.equal(portableSnapshot.settings.users.qa_alpha.ai.model, 'portable-model');
    assert.equal(portableSnapshot.settings.users.qa_alpha.theme, 'dark');
    assert.equal(portableSnapshot.records.qa_alpha.length, 2);
  });

  await test('a fresh computer imports before login and requires the original password', async () => {
    await withFreshDevice(async () => {
      assert.equal(await evaluate('Object.keys(blob.accounts).length'), 0);
      await capture('login-import');
      assert.equal(await evaluate("document.querySelector('#auth-import').hidden"), false);
      await importData(portableSnapshot);
      await click('#imp-merge');
      assert.equal(await evaluate('currentUser'), null);
      assert.equal(await evaluate("document.querySelector('#login-user').value"), 'qa_alpha');
      await fill([['#login-pass', 'wrong-password']]);
      await evaluate("document.querySelector('#login-form').requestSubmit()");
      await waitFor(() => evaluate("document.querySelector('#toast-root').textContent.includes('\\u5bc6\\u7801\\u9519\\u8bef')"), 'password rejection');
      assert.equal(await evaluate('currentUser'), null);
      await login('qa_alpha');
      assert.equal(await evaluate('myRecords().length'), 2);
      assert.equal(await evaluate("currentSettings().categories.includes('My category')"), true);
      assert.equal(await evaluate("document.querySelector('#f-content').value"), 'Draft for another computer');
      assert.equal(await evaluate("document.querySelector('#f-category-name').value"), 'Portable draft category');
      assert.equal(await evaluate("document.querySelector('#f-category-remember').checked"), true);
      assert.equal(await evaluate('currentSettings().ai.model'), 'portable-model');
      assert.equal(await evaluate("document.documentElement.classList.contains('dark')"), true);
    });
  });

  await test('a fresh computer can bind its existing JSON directly from the login screen', async () => {
    await withFreshDevice(async () => {
      await installFileHandle(portableSnapshot);
      await click('#auth-open');
      await waitFor(() => evaluate('!!blob.accounts.qa_alpha'), 'account restore');
      assert.equal(await evaluate('currentUser'), null);
      await login('qa_alpha');
      assert.equal(await evaluate('fileConnected && fileOwner === "qa_alpha"'), true);
      assert.deepEqual(await evaluate('Object.keys(JSON.parse(qaFile.data).accounts)'), ['qa_alpha']);
    });
    await navigate('data');
  });

  await test('legacy JSON import normalizes accounts, deduplicates and updates', async () => {
    const data = await evaluate(`({
      backup: {
        accounts: { ' LegacyUser ': { ...blob.accounts.qa_alpha, userId:uid(), name: 'LegacyUser' } },
        records: { ' LegacyUser ': [{
          date: todayStr(), content: 'Legacy record', project: 'Imported',
          category: CATEGORIES[0], status: '\\u5df2\\u5b8c\\u6210', createdAt: 123
        }] },
        settings: { users: { ' LegacyUser ': { marker: 'kept' } } }
      }
    })`);
    for (let index = 0; index < 2; index++) {
      await importData(data);
      await click('#imp-merge');
    }
    assert.equal(await evaluate('blob.records.legacyuser.length'), 1);
    assert.equal(await evaluate('blob.settings.users.legacyuser.marker'), 'kept');
    const update = await evaluate("({ accounts: {}, records: { legacyuser: [{ ...blob.records.legacyuser[0], content: 'Updated legacy record', updatedAt: 999 }] } })");
    await importData(update);
    await click('#imp-merge');
    assert.equal(await evaluate('blob.records.legacyuser.length'), 1);
    assert.equal(await evaluate('blob.records.legacyuser[0].content'), 'Updated legacy record');
    assert.equal(await evaluate(`[null, [], {}, {accounts: []}, {accounts: {}, records: []}].every(data => {
      try { normalizeImportData(data); return false; } catch { return true; }
    })`), true);
  });

  await test('replacement import refreshes the active account', async () => {
    const data = await evaluate("({ accounts: { qa_alpha: blob.accounts.qa_alpha }, records: { qa_alpha: myRecords() }, settings: { theme: 'dark', lastUser: 'qa_alpha', users: {} } })");
    await importData(data);
    await click('#imp-replace');
    await click('#confirm-ok');
    assert.equal(await evaluate('currentUser'), 'qa_alpha');
    assert.equal(await evaluate('view'), 'daily');
    assert.equal(await evaluate('myRecords().length'), 2);
    assert.equal(await evaluate("document.documentElement.classList.contains('dark')"), true);
  });

  await test('startup restores browser data before initializing an empty bound file', async () => {
    const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      document.addEventListener('DOMContentLoaded', () => {
        window.qaStartupWrites = [];
        window.idbGet = async () => ({
          name: 'empty-data.json',
          async queryPermission() { return 'granted'; },
          async getFile() { return new File([''], 'empty-data.json'); },
          async createWritable() {
            return {
              async write(data) { qaStartupWrites.push(JSON.parse(data)); },
              async close() {}
            };
          }
        });
      }, { once: true });
    ` });
    await reload();
    await waitFor(() => evaluate('window.qaStartupWrites?.length > 0'), 'startup file write');
    assert.equal(await evaluate('qaStartupWrites[0].records.qa_alpha.length'), 2);
    assert.equal(await evaluate('qaStartupWrites[0].accounts.qa_alpha.name'), 'qa_alpha');
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    await evaluate('clearTimeout(fwTimer); fileHandle = null; fileConnected = false');
  });

  await test('two devices retain independent new records when the shared JSON changes', async () => {
    const snapshot = await evaluate('personalBlob()');
    await installFileHandle(snapshot);
    await navigate('data');
    await click('#btn-file-open');
    await waitFor(() => evaluate('fileConnected'), 'sync file binding');
    const remote = await withFreshDevice(async () => {
      await installFileHandle(snapshot);
      await click('#auth-open');
      await waitFor(() => evaluate('!!blob.accounts.qa_alpha'), 'remote account');
      await login('qa_alpha');
      await fill([['#f-content', 'Record added on the other computer']]);
      await click('#btn-add');
      assert.equal(await evaluate('writeToFileNow()'), true);
      return evaluate('JSON.parse(qaFile.data)');
    });
    await navigate('daily');
    await fill([['#f-content', 'Record added on this computer']]);
    await click('#btn-add');
    assert.equal(await evaluate(`(async () => {
      clearTimeout(fwTimer);
      qaFile.data = ${JSON.stringify(JSON.stringify(remote))};
      return syncFromFile();
    })()`), true);
    assert.equal(await evaluate("myRecords().some(record => record.content === 'Record added on the other computer')"), true);
    assert.equal(await evaluate("myRecords().some(record => record.content === 'Record added on this computer')"), true);
    assert.equal(await evaluate('JSON.parse(qaFile.data).records.qa_alpha.length'), 4);
  });

  await test('changed preferences, custom categories and drafts synchronize between devices', async () => {
    const snapshot = await evaluate('personalBlob()');
    const remote = await withFreshDevice(async () => {
      await installFileHandle(snapshot);
      await click('#auth-open');
      await waitFor(() => evaluate('!!blob.accounts.qa_alpha'), 'remote account');
      await login('qa_alpha');
      await click('[data-act="edit"]');
      await fill([['#m-category', '\u5176\u4ed6'], ['#m-category-name', 'Category from another device']]);
      await click('#m-category-remember');
      await click('#m-save');
      await navigate('ai');
      await fill([['#ai-model', 'model-from-another-device']]);
      await click('#btn-ai-save');
      await navigate('settings');
      await click('#s-theme button[data-v="light"]');
      await navigate('daily');
      await fill([['#f-content', 'Unfinished draft from another device']]);
      assert.equal(await evaluate('writeToFileNow()'), true);
      return evaluate('JSON.parse(qaFile.data)');
    });
    assert.equal(await evaluate(`(async () => {
      qaFile.data = ${JSON.stringify(JSON.stringify(remote))};
      return syncFromFile();
    })()`), true);
    assert.equal(await evaluate("currentSettings().categories.includes('Category from another device')"), true);
    assert.equal(await evaluate('currentSettings().ai.model'), 'model-from-another-device');
    assert.equal(await evaluate('currentTheme()'), 'light');
    assert.equal(await evaluate("document.querySelector('#f-content').value"), 'Unfinished draft from another device');
  });

  await test('remote deletions propagate and stale files cannot resurrect deleted records', async () => {
    const snapshot = await evaluate('personalBlob()');
    const removed = snapshot.records.qa_alpha[0].id;
    const remote = await withFreshDevice(async () => {
      await installFileHandle(snapshot);
      await click('#auth-open');
      await waitFor(() => evaluate('!!blob.accounts.qa_alpha'), 'remote account');
      await login('qa_alpha');
      await click(`[data-id="${removed}"] [data-act="del"]`);
      await click('#confirm-ok');
      assert.equal(await evaluate('writeToFileNow()'), true);
      return evaluate('JSON.parse(qaFile.data)');
    });
    for (const data of [remote, snapshot]) {
      assert.equal(await evaluate(`(async () => {
        qaFile.data = ${JSON.stringify(JSON.stringify(data))};
        return syncFromFile();
      })()`), true);
      assert.equal(await evaluate(`myRecords().some(record => record.id === ${JSON.stringify(removed)})`), false);
      assert.equal(await evaluate(`JSON.parse(qaFile.data).records.qa_alpha.some(record => record.id === ${JSON.stringify(removed)})`), false);
    }
  });

  await test('returning to the window automatically loads external file updates', async () => {
    await evaluate(`(() => {
      const data = personalBlob();
      data.records.qa_alpha.push({
        id:'focus-arrival', date:todayStr(), content:'Arrived through file synchronization',
        project:'Synced', category:CATEGORIES[0], status:'\\u5df2\\u5b8c\\u6210',
        createdAt:Date.now(), updatedAt:Date.now()
      });
      qaFile.data = JSON.stringify(data);
      window.dispatchEvent(new Event('focus'));
    })()`);
    await waitFor(() => evaluate("myRecords().some(record => record.id === 'focus-arrival')"), 'focus synchronization');
  });

  await test('malformed and foreign-account files are never overwritten', async () => {
    const valid = await evaluate('qaFile.data');
    const foreign = await evaluate(`({
      accounts:{ someone_else:{ ...currentAccount(), name:'someone_else' } },
      records:{ someone_else:[] }, settings:{ users:{} }
    })`);
    for (const data of ['{ broken JSON', JSON.stringify(foreign)]) {
      const result = await evaluate(`(async () => {
        qaFile.data = ${JSON.stringify(data)};
        fileConnected = true;
        return syncFromFile();
      })()`);
      assert.equal(result, false);
      assert.equal(await evaluate('qaFile.data'), data);
      assert.equal(await evaluate('fileConnected'), false);
      assert.ok(await evaluate('myRecords().length > 0'));
    }
    await evaluate(`qaFile.data = ${JSON.stringify(valid)}`);
    await evaluate('reconnectFile()');
    assert.equal(await evaluate('fileConnected'), true);
  });

  await test('read-only files require write permission before binding', async () => {
    await navigate('data');
    await click('#btn-file-unbind');
    await waitFor(() => evaluate('fileHandle === null'), 'unbind before permission test');
    await evaluate("qaFile.permission = 'denied'");
    await click('#btn-file-open');
    await waitFor(() => evaluate("document.querySelector('#toast-root').textContent.includes('\\u672a\\u83b7\\u5f97\\u6587\\u4ef6\\u8bfb\\u5199\\u6743\\u9650')"), 'permission denial');
    assert.equal(await evaluate('fileHandle'), null);
    await evaluate("qaFile.permission = 'granted'");
  });

  await test('legacy multi-account JSON retains other accounts while personal export stays isolated', async () => {
    const legacy = await evaluate(`(() => {
      const data = personalBlob();
      data.accounts.legacy_peer = { ...currentAccount(), userId:uid(), name:'legacy_peer' };
      data.records.legacy_peer = [{
        id:'peer-record', date:todayStr(), content:'Keep this other account',
        category:CATEGORIES[0], createdAt:123, updatedAt:123
      }];
      data.settings.users.legacy_peer = { categories:['Private peer category'] };
      return data;
    })()`);
    await installFileHandle(legacy);
    await navigate('data');
    await click('#btn-file-open');
    await waitFor(() => evaluate('fileConnected && fileLegacy'), 'legacy binding');
    const saved = await evaluate('JSON.parse(qaFile.data)');
    assert.deepEqual(saved.accounts.legacy_peer, legacy.accounts.legacy_peer);
    assert.deepEqual(saved.records.legacy_peer, legacy.records.legacy_peer);
    assert.deepEqual(await evaluate('Object.keys(personalBlob().accounts)'), ['qa_alpha']);
  });

  await test('replacement import stays replaced when an older bound file is merged', async () => {
    const data = await evaluate(`(() => {
      const data = personalBlob();
      data.records.qa_alpha = data.records.qa_alpha.slice(0, 1);
      data.settings.users.qa_alpha.categories = ['Replacement-only category'];
      data.settings.users.qa_alpha.updatedAt = 0;
      data.settings.users.qa_alpha.draft = null;
      return data;
    })()`);
    await importData(data);
    await click('#imp-replace');
    await click('#confirm-ok');
    assert.equal(await evaluate('writeToFileNow()'), true);
    assert.equal(await evaluate('myRecords().length'), 1);
    assert.deepEqual(await evaluate('currentSettings().categories'), ['Replacement-only category']);
    assert.equal(await evaluate('JSON.parse(qaFile.data).records.qa_alpha.length'), 1);
  });

  await test('logout clears registration passwords', () => withFreshDevice(async () => {
    await register('qa_reset');
    await logout();
    assert.deepEqual(await evaluate(`[$('#reg-pass').value, $('#reg-pass2').value]`), ['', '']);
  }));

  await test('two tabs keep both records after reload and stale tabs cannot undo replacement', () => withFreshDevice(async () => {
    await register('qa_tabs');
    const first = sessionId;
    const { browserContextId } = (await send('Target.getTargetInfo')).targetInfo;
    const { targetId } = await send('Target.createTarget', { url:'about:blank', browserContextId }, null);
    const second = (await send('Target.attachToTarget', { targetId, flatten:true }, null)).sessionId;
    sessionId = second;
    await send('Runtime.enable');
    await send('Page.navigate', { url:pathToFileURL(app).href });
    await waitFor(() => evaluate(`!!document.querySelector('#btn-add')`), 'second tab');
    const empty = await evaluate('personalBlob()');
    for (const [tab, text] of [[first, 'first'], [second, 'second']]) {
      sessionId = tab;
      await fill([['#f-content', text]]);
      await click('#btn-add');
    }
    sessionId = first;
    await reload();
    assert.deepEqual(await evaluate('myRecords().map(row => row.content).sort()'), ['first', 'second']);
    await importData(empty);
    await click('#imp-replace');
    await click('#confirm-ok');
    sessionId = second;
    await fill([['#f-content', 'keep input']]);
    await click('#btn-add');
    assert.equal(await evaluate(`$('#f-content').value`), 'keep input');
    assert.equal(await evaluate('loadLS().records.qa_tabs.length'), 0);
    sessionId = first;
  }));

  await test('storage failure preserves input and retry saves exactly once', () => withFreshDevice(async () => {
    await register('qa_quota');
    await fill([['#f-content', 'retry me']]);
    await evaluate(`window.realSet = Storage.prototype.setItem;
      Storage.prototype.setItem = () => { throw new DOMException('quota', 'QuotaExceededError'); }`);
    await click('#btn-add');
    assert.deepEqual(await evaluate(`[$('#f-content').value, myRecords().length, loadLS().records.qa_quota.length,
      JSON.parse(localStorage.getItem(dailyDraftKey())).content, $('#toast-root').innerText.includes('记录已保存')]`),
      ['retry me', 0, 0, 'retry me', false]);
    await evaluate('Storage.prototype.setItem = realSet; void 0');
    await click('#btn-add');
    await reload();
    assert.deepEqual(await evaluate('myRecords().map(row => row.content)'), ['retry me']);
  }));

  await test('replacement restores edited and deleted records through repeated file sync', () => withFreshDevice(async () => {
    await register('qa_restore');
    for (const text of ['original', 'deleted']) {
      await fill([['#f-content', text]]);
      await click('#btn-add');
    }
    const backup = await evaluate('personalBlob()');
    await installFileHandle();
    await evaluate('bindNewFile()');
    await evaluate('openEntryModal(myRecords()[0])');
    await fill([['#m-content', 'revision']]);
    await click('#m-save');
    await evaluate('confirmDeleteEntry(myRecords()[1])');
    await click('#confirm-ok');
    assert.equal(await evaluate('writeToFileNow()'), true);
    assert.equal(await evaluate('JSON.parse(qaFile.data).records.qa_restore[0].content'), 'revision');
    await importData(backup);
    await click('#imp-replace');
    await click('#confirm-ok');
    for (let i = 0; i < 2; i++) {
      assert.equal(await evaluate('syncFromFile()'), true);
      assert.deepEqual(await evaluate('JSON.parse(qaFile.data).records.qa_restore.map(r => r.content)'), ['original', 'deleted']);
    }
  }));

  await test('replacement before login wins when the remembered file reconnects', () => withFreshDevice(async () => {
    await register('qa_before_login');
    await fill([['#f-content', 'backup']]);
    await click('#btn-add');
    const backup = await evaluate('personalBlob()');
    await installFileHandle();
    await evaluate('bindNewFile()');
    await click('[data-act="edit"]');
    await fill([['#m-content', 'later change']]);
    await click('#m-save');
    await logout();
    assert.equal(await evaluate('JSON.parse(qaFile.data).records.qa_before_login[0].content'), 'later change');
    await importData(backup);
    await click('#imp-replace');
    await click('#confirm-ok');
    await login('qa_before_login');
    await waitFor(() => evaluate('fileConnected'), 'remembered binding');
    assert.equal(await evaluate('syncFromFile()'), true);
    assert.equal(await evaluate('myRecords()[0].content'), 'backup');
    assert.equal(await evaluate('JSON.parse(qaFile.data).records.qa_before_login[0].content'), 'backup');
  }));

  await test('remote deletion leaves the open editor recoverable without resurrecting the record', () => withFreshDevice(async () => {
    await register('qa_conflict');
    await fill([['#f-content', 'old']]);
    await click('#btn-add');
    await installFileHandle();
    await evaluate('bindNewFile()');
    await click('[data-act="edit"]');
    await fill([['#m-content', 'still editing']]);
    assert.equal(await evaluate(`(async () => {
      const remote = JSON.parse(qaFile.data);
      remote.settings.users.qa_conflict.deletedRecords[remote.records.qa_conflict.pop().id] = Date.now();
      qaFile.data = JSON.stringify(remote);
      return syncFromFile();
    })()`), true);
    await click('#m-save');
    assert.deepEqual(await evaluate(`[$('#m-content').value, myRecords().length, $('#toast-root').innerText.includes('已在其他页面或设备删除')]`),
      ['still editing', 0, true]);
  }));

  const planSample = {
    type:'work-link', version:1, linkId:'qa-link', createdBy:'workPlan', createdAt:new Date().toISOString(),
    accounts:{ gongji:null, workPlan:{ userId:'planner-01', username:'other_name' } },
    workLogs:[{ id:'day1', taskId:'task1', date:'2026-12-20', project:'Project A', content:'First day',
      durationSeconds:7200, progress:50, status:'in_progress', updatedAt:100 }]
  };
  async function openPlan(){
    await click('#plan-open');
    await waitFor(() => evaluate(`!!$('#confirm-ok')`), 'plan confirmation');
  }
  async function planAction(selector){
    await click(selector);
    await waitFor(() => evaluate('!planState.busy'), 'plan operation');
  }
  // The browser's private file system needs an HTTP origin, unlike user-picked files.
  async function withPrivateDirectory(run){
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type':'text/html; charset=utf-8' });
      res.end(html);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try{
      await withFreshDevice(async () => {
        const url = `http://127.0.0.1:${server.address().port}/`;
        await send('Page.navigate', { url });
        await waitFor(() => evaluate(`location.href === '${url}' && document.readyState === 'complete' && !!blob`), 'private directory origin');
        await run();
      });
    }finally{ await new Promise(resolve => server.close(resolve)); }
  }
  await test('new link uses chosen directory and filename, real handle persists after reload', () => withPrivateDirectory(async () => {
    await register('qa_directory');
    await navigate('link');
    await evaluate(`navigator.storage.getDirectory().then(dir => { window.showDirectoryPicker = async () => dir; })`);
    await click('#plan-new');
    await fill([['#plan-name','custom-name']]);
    await planAction('#plan-folder');
    assert.ok(await evaluate(`!!$('#confirm-ok')`), await evaluate(`$('#toast-root').innerText`));
    await planAction('#confirm-ok');
    assert.equal(await evaluate('planState.error || ""'), '');
    const data = await evaluate(`readPlanLink(planState.binding.handle).then(x => x.data)`);
    assert.equal(data.accounts.gongji.username, 'qa_directory');
    assert.deepEqual(Object.keys(data.accounts.gongji).sort(), ['userId','username']);
    assert.deepEqual(data.workLogs, []);
    await reload();
    await waitFor(() => evaluate('planState?.binding && !planState.busy'), 'real IndexedDB link restoration');
    assert.equal(await evaluate('planState.binding.handle.name'), 'custom-name.json');
    assert.equal(await evaluate('planState.binding.history.length'), 2);
  }));

  await test('blank links require confirmation and a later planner must be approved', () => withFreshDevice(async () => {
    await register('qa_empty');
    await navigate('link');
    for(const text of ['', '  \n', '{}']){
      await installFileHandle(text);
      await openPlan();
      await click('#confirm-cancel');
      assert.equal(await evaluate('qaFile.writes'), 0);
    }
    await openPlan();
    await planAction('#confirm-ok');
    assert.equal(await evaluate('qaFile.writes'), 1);
    await evaluate(`{
      const doc = JSON.parse(qaFile.data);
      doc.accounts.workPlan = ${JSON.stringify(planSample.accounts.workPlan)};
      doc.workLogs = ${JSON.stringify(planSample.workLogs)};
      qaFile.data = JSON.stringify(doc);
      window.dispatchEvent(new Event('focus'));
    }`);
    await waitFor(() => evaluate('!!planState.pending'), 'new peer approval');
    assert.equal(await evaluate('myRecords().length'), 0);
    await click('#plan-sync');
    await planAction('#confirm-ok');
    assert.equal(await evaluate('myRecords().length'), 1);
    assert.equal(await evaluate('qaFile.writes'), 1);
    await evaluate('qaFile.permission = "denied"');
    await planAction('#plan-sync');
    assert.match(await evaluate('planState.error'), /授权/);
    await evaluate('qaFile.permission = "granted"');
    await planAction('#plan-sync');
    assert.equal(await evaluate('planState.error'), '');
    await logout();
    await register('qa_other');
    await navigate('link');
    assert.equal(await evaluate('!!planState.binding'), false);
    await planAction('#plan-open');
    assert.equal(await evaluate(`!!$('#confirm-ok')`), false);
    assert.equal(await evaluate('myRecords().length'), 0);
  }));

  await test('planner-first pairing deduplicates by log, preserves edits, respects filters and unlink', () => withFreshDevice(async () => {
    await register('qa_plan');
    await installFileHandle(planSample);
    await navigate('link');
    await openPlan();
    assert.match(await evaluate(`$('#modal-root').textContent`), /other_name/);
    await planAction('#confirm-ok');
    await planAction('#plan-sync');
    assert.equal(await evaluate('myRecords().length'), 1);
    assert.equal(await evaluate('myRecords()[0].hours'), 2);
    assert.equal(await evaluate(`getComputedStyle($('#plan-panel .manage-grid')).gridTemplateColumns.split(' ').length`), 2);
    if (screenshots) {
      await evaluate(`setTheme('dark'); Promise.all(document.getAnimations().map(a => a.finished.catch(() => {})))`);
      await capture('link-connected-dark');
    }
    await send('Emulation.setDeviceMetricsOverride', {width:320,height:900,deviceScaleFactor:1,mobile:true});
    try {
      assert.equal(await evaluate(`getComputedStyle($('#plan-panel .manage-grid')).gridTemplateColumns.split(' ').length`), 1);
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), true);
      await capture('link-connected-mobile');
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
    }
    await evaluate('openEntryModal(myRecords()[0])');
    await fill([['#m-content','My summary']]);
    await click('#m-save');
    await planAction('[data-plan="in_progress"]');
    await evaluate(`{
      const doc = JSON.parse(qaFile.data);
      const first = doc.workLogs[0];
      doc.workLogs.push({...first,id:'day2',date:'2026-12-21'});
      Object.assign(first, {updatedAt:200,content:'New title',status:'completed',progress:100,durationSeconds:10800});
      qaFile.data = JSON.stringify(doc);
    }`);
    await planAction('#plan-sync');
    assert.deepEqual(await evaluate('myRecords().map(x => [x.content,x.hours,x.progress])'), [['My summary',3,100]]);
    await planAction('[data-plan="in_progress"]');
    await planAction('#plan-sync');
    assert.equal(await evaluate('myRecords().length'), 2);
    await evaluate('confirmDeleteEntry(myRecords()[1])');
    await click('#confirm-ok');
    await planAction('#plan-sync');
    assert.equal(await evaluate('myRecords().length'), 1);
    assert.equal(await evaluate('qaFile.writes'), 1);
    await click('#plan-remove');
    await planAction('#confirm-ok');
    assert.equal(await evaluate('!!planState.binding'), false);
    assert.equal(await evaluate('myRecords().length'), 1);
  }));

  await test('extended plan v1 displays execution details and keeps published notes out of work reports', () => withFreshDevice(async () => {
    await register('qa_plan_details');
    const start = new Date(2026, 11, 20, 10, 20).getTime();
    const sessions = [
      {startAt:start, endAt:start + 3600000, endReason:'paused'},
      {startAt:start + 7200000, endAt:start + 9000000, endReason:'completed'}
    ];
    const execution = {...planSample.workLogs[0], kind:'execution', taskTitle:'Device setup',
      content:'Device setup\nVerified scanner\n成果：Wiring verified\n阻碍：No spare cable\n下一步：Retest\n备注：Side note marker\nSecond remark line',
      taskNote:'Task context', durationSeconds:5700, progress:100, status:'completed', sessions};
    const note = {...planSample.workLogs[0], id:'note_1', taskId:'note_1', kind:'note', project:'',
      category:'每日小记', content:'Private report marker', durationSeconds:0, progress:100, status:'completed', sessions:[]};
    const legacyNote = {...note, id:'legacy_note', taskId:'legacy_note', kind:undefined, content:'Old note marker'};
    await installFileHandle({...planSample, workLogs:[execution,note,legacyNote]});
    await navigate('link');
    await openPlan();
    assert.match(await evaluate(`$('#plan-preview').textContent`), /小记新增 2 条/);
    await planAction('#confirm-ok');
    assert.deepEqual(await evaluate(`myRecords().map(r => r.kind)`), ['execution','note','note']);
    assert.deepEqual(await evaluate(`personalBlob().records[currentUser][0].sessions`), sessions);
    assert.deepEqual(await evaluate(`(() => {
      const r = myRecords()[0]; return [r.content,r.remark,r.output,r.blocker,r.next];
    })()`), ['Verified scanner','Task context\nSide note marker\nSecond remark line','Wiring verified','No spare cable','Retest']);

    await navigate('daily');
    await click('[data-range="all"]');
    assert.deepEqual(await evaluate(`[
      $('.entry-title').textContent, $('.entry-text').textContent,
      $('.entry .hours').textContent.trim(), $('.entry-sessions h4').textContent,
      $$('[data-id$="note"] .pill,[data-id$="note_1"] .pill').length,
      $('#daily-stats .stat:nth-child(3) b').textContent
    ]`), ['Device setup','Verified scanner','1小时 35分钟','实际时段 · 2 段',0,'1']);
    assert.match(await evaluate(`$('.entry-sessions').innerText`), /开始 10:20\s+暂停 11:20/);
    assert.match(await evaluate(`$('.entry-sessions').innerText`), /开始 12:20\s+完成 12:50/);
    assert.match(await evaluate(`$('.entry-detail').innerText`), /备注\s+Task context/);
    await click('[data-id$="day1"] [data-act="edit"]');
    assert.deepEqual(await evaluate(`[$('#m-content').value,$('#m-remark').value]`),
      ['Verified scanner','Task context\nSide note marker\nSecond remark line']);
    await fill([['#m-remark','Local remark override']]);
    await click('#m-save');
    await send('Emulation.setDeviceMetricsOverride', { width:390, height:900, deviceScaleFactor:1, mobile:true });
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), true);
    await send('Emulation.clearDeviceMetricsOverride');
    await click('[data-id$="note_1"] [data-act="edit"]');
    assert.deepEqual(await evaluate(`[!!$('#m-date'), !!$('#m-hours'), !!$('#m-status')]`), [true,false,false]);
    await fill([['#m-content','Edited note marker']]);
    await click('#m-save');

    await navigate('weekly');
    await fill([['#wr-start','2026-12-20'],['#wr-end','2026-12-20']]);
    await click('[data-nav="wr-apply"]');
    const week = await evaluate(`$('#view-root').innerText`);
    assert.match(week, /共 1 条/);
    assert.doesNotMatch(week, /note marker|未分类/);
    assert.match(await evaluate(`$('#w-report').textContent`), /Wiring verified/);
    assert.doesNotMatch(await evaluate(`$('#w-report').textContent`), /Local remark override/);
    await navigate('monthly');
    await fill([['#m-month','2026-12']]);
    const month = await evaluate(`$('#view-root').innerText`);
    assert.match(month, /共 1 条/);
    assert.doesNotMatch(month, /note marker|每日小记/);

    await navigate('link');
    await evaluate(`{
      const doc = JSON.parse(qaFile.data);
      Object.assign(doc.workLogs[0], {updatedAt:200, taskTitle:'Revised title',
        content:doc.workLogs[0].content.replace('Device setup','Revised title'),
        taskNote:'New task context', sessions:doc.workLogs[0].sessions.slice(0,1)});
      qaFile.data = JSON.stringify(doc);
    }`);
    await planAction('#plan-sync');
    assert.deepEqual(await evaluate(`[
      myRecords()[0].taskTitle, myRecords()[0].sessions.length, recordSeconds(myRecords()[0]),
      myRecords()[0].remark,myRecords()[0].conflicts
    ]`), ['Revised title',1,5700,'Local remark override',['remark']]);
    await planAction('[data-plan="notes"]');
    await evaluate(`{
      const doc = JSON.parse(qaFile.data);
      Object.assign(doc.workLogs[1], {updatedAt:200, content:'Published note revision'});
      qaFile.data = JSON.stringify(doc);
    }`);
    await planAction('#plan-sync');
    assert.equal(await evaluate(`myRecords()[1].sourceUpdatedAt`), 100);
    await planAction('[data-plan="notes"]');
    await planAction('[data-plan="completed"]');
    await planAction('#plan-sync');
    assert.deepEqual(await evaluate(`[
      myRecords()[1].content, myRecords()[1].planValues.content, myRecords()[1].conflicts
    ]`), ['Edited note marker','Published note revision',['content']]);
    await evaluate(`{
      const doc = JSON.parse(qaFile.data);
      doc.workLogs = doc.workLogs.filter(r => r.kind !== 'note');
      qaFile.data = JSON.stringify(doc);
    }`);
    await planAction('#plan-sync');
    assert.equal(await evaluate(`myRecords().length`), 3);
    await evaluate(`confirmDeleteEntry(myRecords()[1])`);
    await click('#confirm-ok');
    await evaluate(`{
      const doc = JSON.parse(qaFile.data);
      doc.workLogs.push(${JSON.stringify({...note, updatedAt:300})});
      qaFile.data = JSON.stringify(doc);
    }`);
    await planAction('#plan-sync');
    assert.equal(await evaluate(`myRecords().length`), 2);
    assert.equal(await evaluate(`qaFile.writes`), 1);
  }));

  await test('title-only plan executions stay editable and old duplicate bodies are repaired', () => withFreshDevice(async () => {
    await register('qa_title_only');
    const title = 'Device inspection';
    const log = {...planSample.workLogs[0], kind:'execution', taskTitle:title, content:title};
    await installFileHandle({...planSample,workLogs:[log]});
    await navigate('link');
    await openPlan();
    await planAction('#confirm-ok');
    assert.deepEqual(await evaluate(`[myRecords()[0].content,reportEntryText(myRecords()[0])]`), ['',title]);

    await navigate('daily');
    await click('[data-range="all"]');
    await click('[data-id$="day1"] [data-act="edit"]');
    await fill([['#m-project','Device maintenance']]);
    await click('#m-save');
    assert.deepEqual(await evaluate(`[myRecords()[0].project,myRecords()[0].content,!!$('#m-save')]`),
      ['Device maintenance','',false]);

    await navigate('link');
    for(const manual of [false,true]){
      await evaluate(`{
        const r = myRecords()[0];
        r.planValues.content = r.taskTitle;
        r.content = ${manual ? "'Local observation'" : 'r.taskTitle'};
        r.manualFields = ${manual ? "['content','project']" : "['project']"};
        r.updatedAt = Math.max(Date.now(),r.updatedAt + 1);
        commit();
      }`);
      await planAction('#plan-sync');
      assert.deepEqual(await evaluate(`[myRecords()[0].content,myRecords()[0].planValues.content,myRecords()[0].project]`),
        [manual ? 'Local observation' : '', '', 'Device maintenance']);
    }
  }));

  await test('same-revision metadata backfill preserves local edits and respects deletions', () => withFreshDevice(async () => {
    await register('qa_plan_backfill');
    const second = {...planSample.workLogs[0], id:'day2', date:'2026-12-21'};
    const raw = 'Recovered title\nOriginal execution\n备注：Separate remark';
    const third = {...second,id:'day3',content:raw,taskTitle:'Recovered title'};
    await installFileHandle({...planSample, workLogs:[planSample.workLogs[0],second,third]});
    await navigate('link');
    await openPlan();
    await planAction('#confirm-ok');
    await evaluate(`{
      // Simulate a record saved before the current importer recorded its type.
      myRecords().forEach(r => {
        r.content = r.planRawContent; r.planValues.content = r.planRawContent;
        delete r.kind; delete r.taskTitle; delete r.sessions; delete r.planRawContent; delete r.remark;
      });
      commit();
      openEntryModal(myRecords()[0]);
    }`);
    await fill([['#m-content','My older local edit']]);
    await click('#m-save');
    await evaluate(`confirmDeleteEntry(myRecords()[1])`);
    await click('#confirm-ok');
    await evaluate(`{
      const doc = JSON.parse(qaFile.data);
      for (const row of doc.workLogs) Object.assign(row, {kind:'execution',taskTitle:'Recovered title',
        sessions:[{startAt:2000,endAt:3000,endReason:'unknown'}]});
      qaFile.data = JSON.stringify(doc);
    }`);
    await planAction('#plan-sync');
    assert.deepEqual(await evaluate(`[
      myRecords().length,myRecords()[0].taskTitle,myRecords()[0].sessions.length,
      myRecords()[0].content,myRecords()[0].manualFields,myRecords()[0].sourceUpdatedAt
    ]`), [2,'Recovered title',1,'My older local edit',['content'],100]);
    assert.deepEqual(await evaluate(`myRecords().slice(1).map(r => [r.sourceLogId,r.content,r.remark])`),
      [['day3','Original execution','Separate remark']]);
    const updatedAt = await evaluate(`myRecords()[0].updatedAt`);
    await planAction('#plan-sync');
    assert.equal(await evaluate(`myRecords()[0].updatedAt`), updatedAt);
  }));

  await test('manual remarks survive draft reload and stay separate from work content', () => withFreshDevice(async () => {
    await register('qa_remarks');
    await fill([['#f-content','Work performed'],['#f-remark','Local context']]);
    await reload();
    assert.equal(await evaluate(`$('#f-remark').value`), 'Local context');
    await click('#btn-add');
    assert.deepEqual(await evaluate(`[myRecords()[0].content,myRecords()[0].remark,$('#f-remark').value]`),
      ['Work performed','Local context','']);
  }));

  await test('switching files preserves history, manual mode and exact short durations', () => withFreshDevice(async () => {
    await register('qa_switch');
    await navigate('link');
    await installFileHandle(planSample);
    await openPlan();
    await planAction('#confirm-ok');
    const shortLogs = Array.from({length:6}, (_, index) => ({
      ...planSample.workLogs[0], id:`minute_${index}`, durationSeconds:60, project:'Minutes'
    }));
    await installFileHandle({...planSample,linkId:'second',workLogs:shortLogs});
    await openPlan();
    await planAction('#confirm-ok');
    assert.deepEqual(await evaluate(`[
      myRecords().length, sumHours(myRecords()), projStats(myRecords()).find(x => x.project === 'Minutes').hours
    ]`), [7,2.1,0.1]);
    await planAction('[data-plan="startup"]');
    await planAction('[data-plan="focus"]');
    await fill([['[data-plan="minutes"]','0']]);
    await waitFor(() => evaluate('!planState.busy'), 'manual settings');
    await evaluate(`window.dispatchEvent(new Event('focus'))`);
    assert.equal(await evaluate('planState.busy || planState.binding.options.minutes !== 0'), false);
    await send('Emulation.setDeviceMetricsOverride', { width:390, height:900, deviceScaleFactor:1, mobile:true });
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), true);
    await evaluate(`{
      const doc = JSON.parse(qaFile.data);
      doc.accounts.workPlan.userId = 'changed-peer';
      qaFile.data = JSON.stringify(doc);
    }`);
    await planAction('#plan-sync');
    assert.match(await evaluate('planState.error'), /账号已变更/);
    assert.equal(await evaluate('myRecords().length'), 7);
  }));

  await test('wrong, malformed, duplicate and changed files are never overwritten', () => withFreshDevice(async () => {
    await register('qa_invalid');
    await navigate('link');
    const validSession = {startAt:1000,endAt:2000,endReason:'paused'};
    const invalidFields = [
      {kind:'unknown'}, {taskTitle:5}, {sessions:{}}, {sessions:[{...validSession,endAt:1000}]},
      {sessions:[{...validSession,endReason:'other'}]}, {sessions:[validSession,{...validSession,startAt:1500,endAt:2500}]}
    ];
    for(const invalid of ['{', 'null', [], {unrelated:true}, await evaluate('personalBlob()'),
      {...planSample,version:2}, {...planSample,workLogs:[...planSample.workLogs,...planSample.workLogs]},
      ...invalidFields.map(fields => ({...planSample,workLogs:[planSample.workLogs[0],
        {...planSample.workLogs[0],id:'bad-row',...fields}]}))]){
      await installFileHandle(invalid);
      await planAction('#plan-open');
      assert.equal(await evaluate(`!!$('#confirm-ok') || !!planState.binding || qaFile.writes > 0`), false);
      assert.equal(await evaluate('myRecords().length'), 0);
    }
    await installFileHandle('');
    await openPlan();
    await evaluate('qaFile.data = JSON.stringify(personalBlob())');
    await planAction('#confirm-ok');
    assert.equal(await evaluate('qaFile.writes'), 0);
    assert.equal(await evaluate('!!planState.binding'), false);
  }));

  await test('daily and pre-clear versions restore only records, failed backups block clearing', () => withFreshDevice(async () => {
    await register('qa_versions');
    await waitFor(() => evaluate('!!versionState?.info'), 'daily backup');
    await fill([['#f-content','snapshot']]);
    await click('#btn-add');
    await navigate('data');
    await click('#backup-now');
    await waitFor(() => evaluate('versionState.info.list.length === 2'), 'manual version');
    await reload();
    await waitFor(() => evaluate('!!versionState?.info'), 'reload backups');
    assert.equal(await evaluate('versionState.info.list.length'), 2);
    await navigate('data');
    const clear = async () => {
      await click('#btn-clear-records');
      await fill([['#confirm-input','清空']]);
      await click('#confirm-ok');
    };
    await evaluate(`window.originalWrite = idbSet; window.idbSet = async () => { throw new Error('quota'); }; void 0`);
    await clear();
    assert.equal(await evaluate('myRecords().length'), 1);
    await evaluate('window.idbSet = originalWrite; void 0');
    await clear();
    assert.deepEqual(await evaluate('[myRecords().length,trashItems().length,versionState.info.list[0].reason]'), [0,1,'清空前']);
    await navigate('account');
    await fill([['#acc-display','Keep this name']]);
    await click('#btn-acc-save');
    await navigate('data');
    await click('#backup-history');
    await click('[data-version="0"]');
    await click('#confirm-ok');
    assert.deepEqual(await evaluate('[myRecords()[0].content,trashItems().length,currentAccount().displayName]'), ['snapshot',0,'Keep this name']);
  }));

  await test('directory copies exclude credentials and restore via the record picker', () => withPrivateDirectory(async () => {
    await register('qa_copies');
    await fill([['#f-content','disk snapshot']]);
    await click('#btn-add');
    await navigate('data');
    await evaluate(`navigator.storage.getDirectory().then(dir => { window.showDirectoryPicker = async () => dir; })`);
    await click('#backup-dir');
    await waitFor(() => evaluate('!!versionState.info?.dir'), 'directory version');
    const item = await evaluate(`(async () => {
      const {value:handle} = await versionState.info.dir.values().next();
      window.showOpenFilePicker = async () => [handle];
      return JSON.parse(await (await handle.getFile()).text());
    })()`);
    assert.equal(item.records[0].content,'disk snapshot');
    assert.equal('accounts' in item || 'settings' in item,false);
    await evaluate('updateTrash("remove", [myRecords()[0].id])');
    await click('#backup-open');
    await waitFor(() => evaluate(`!!$('#confirm-ok')`), 'backup restore prompt');
    await click('#confirm-ok');
    assert.equal(await evaluate('myRecords()[0].content'), 'disk snapshot');
  }));

  await test('trash bulk restore and permanent removal resist stale file merges', () => withFreshDevice(async () => {
    await register('qa_bin');
    for(const text of ['one','two']){
      await fill([['#f-content',text]]);
      await click('#btn-add');
      await click('[data-act="del"]');
      await click('#confirm-ok');
    }
    await navigate('settings');
    assert.equal(await evaluate(`!!$('#trash-open')`),false);
    await navigate('trash');
    assert.equal(await evaluate(`$('#view-root h1').textContent`),'回收站');
    assert.equal(await evaluate(`$('#trash-badge').textContent`),'2');
    await click('#trash-all');
    await click('#trash-restore');
    assert.equal(await evaluate('myRecords().length'),2);
    assert.equal(await evaluate(`$('#trash-badge').style.display`),'none');
    assert.equal(await evaluate(`$('#trash-results .empty b').textContent`),'回收站为空');
    await evaluate(`updateTrash('remove',myRecords().map(r => r.id));window.stale = personalBlob();void 0`);
    await click('#trash-all');
    await click('#trash-purge');
    await click('#confirm-ok');
    assert.deepEqual(await evaluate('mergeAccountData(stale,currentUser);[myRecords().length,trashItems().length]'),[0,0]);
  }));

  await test('trash page filters, preserves selection and confirms permanent deletion', () => withFreshDevice(async () => {
    await register('qa_trash_view');
    await evaluate(`{
      const rows = ['Review tests','Prepare report','Review wiring'].map((content,i) => ({
        id:uid(), content, date:todayStr(), project:i === 1 ? 'Documentation' : 'Device',
        source:i === 2 ? 'workPlan' : 'manual', createdAt:Date.now(), updatedAt:Date.now()
      }));
      myRecords().push(...rows);
      updateTrash('remove',rows.map(r => r.id));
    }`);
    await navigate('trash');
    assert.equal(await evaluate(`$('#trash-restore').disabled && !$('#modal-root').children.length`),true);
    for(const width of [1440,390]){
      await send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width < 500});
      assert.equal(await evaluate(`$$('.nav-item').every(b => b.getBoundingClientRect().right <= innerWidth + 1) && document.documentElement.scrollWidth <= innerWidth + 1`),true);
      await capture(`trash-populated-${width}`);
    }
    await fill([['#trash-query','review'],['#trash-source','workPlan']]);
    await click('#trash-all');
    await evaluate('refreshApp()');
    assert.deepEqual(await evaluate(`[$('#trash-query').value,$$('[data-trash]:checked').length,$('#trash-restore').disabled]`),['review',1,false]);
    await click('#trash-restore');
    assert.deepEqual(await evaluate('myRecords().map(r => r.content)'),['Review wiring']);
    await fill([['#trash-source',''],['#trash-query','Documentation']]);
    await click('[data-purge]');
    await click('#confirm-cancel');
    assert.equal(await evaluate('trashItems().length'),2);
    await click('[data-restore]');
    assert.equal(await evaluate('myRecords()[1].content'),'Prepare report');
    await fill([['#trash-query','']]);
    await click('[data-purge]');
    await click('#confirm-ok');
    assert.equal(await evaluate('trashItems().length'),0);
    await navigate('daily');
    assert.equal(await evaluate(`$$('#daily-list .entry').length`),2);
  }));

  await test('pending edits cannot be marked saved by an older write', () => withFreshDevice(async () => {
    await register('qa_status');
    await installFileHandle();
    await evaluate('bindNewFile()');
    await fill([['#f-content','draft A']]);
    assert.equal(await evaluate('diskStatus()[0]'),'pending');
    await evaluate('qaFile.holdNextClose = true; window.pendingWrite = writeToFileNow();void 0');
    await waitFor(() => evaluate('!!qaFile.finishClose'),'held write');
    assert.equal(await evaluate('diskStatus()[0]'),'writing');
    await fill([['#f-content','draft B']]);
    await evaluate('qaFile.finishClose(); pendingWrite');
    assert.equal(await evaluate('diskStatus()[0]'),'pending');
    await evaluate('writeToFileNow()');
    assert.equal(await evaluate('diskStatus()[0]'),'saved');
  }));

  await test('custom plan preview limits later sync; manual conflicts can merge and resume', () => withFreshDevice(async () => {
    await register('qa_period');
    await installFileHandle({...planSample,workLogs:[...planSample.workLogs,{...planSample.workLogs[0],id:'later',date:'2026-12-21'}]});
    await navigate('link');
    await openPlan();
    await fill([['#plan-range','custom'],['#plan-from','2026-12-20'],['#plan-to','2026-12-20']]);
    await click('#plan-from-trigger');
    await click('.date-pop [data-date-action="clear"]');
    assert.equal(await evaluate(`$('#plan-from').value`),'');
    await fill([['#plan-from','2026-12-20']]);
    await click('#plan-to-trigger');
    await click('.date-pop [data-value="2026-12-19"]');
    assert.equal(await evaluate(`$('#confirm-ok').disabled`),true);
    await fill([['#plan-to','2026-12-20']]);
    assert.match(await evaluate(`$('#plan-preview').textContent`),/新增 1 条/);
    await planAction('#confirm-ok');
    await evaluate('openEntryModal(myRecords()[0])');
    await fill([['#m-content','local text']]);
    await click('#m-save');
    await evaluate(`{
      const doc = JSON.parse(qaFile.data);
      Object.assign(doc.workLogs[0],{updatedAt:300,content:'plan text'});
      qaFile.data = JSON.stringify(doc);
    }`);
    await planAction('#plan-sync');
    assert.deepEqual(await evaluate('[myRecords().length,myRecords()[0].conflicts]'),[1,['content']]);
    for(const action of ['merge','use']){
      await click('#plan-diffs');
      await fill([['[data-diff]',action]]);
      await click('#diff-save');
      assert.equal(await evaluate('myRecords()[0].content'),action === 'merge' ? 'local text\nplan text' : 'plan text');
    }
    assert.equal(await evaluate('planOverrides().length'),0);
  }));

  await test('unlink in another tab invalidates the remembered link', () => withPrivateDirectory(async () => {
    await register('qa_tablink');
    await navigate('link');
    await evaluate(`navigator.storage.getDirectory().then(dir => { window.showDirectoryPicker = async () => dir; })`);
    await click('#plan-new');
    await planAction('#plan-folder');
    await planAction('#confirm-ok');
    const first = sessionId, url = await evaluate('location.href');
    const { browserContextId } = (await send('Target.getTargetInfo')).targetInfo;
    const { targetId } = await send('Target.createTarget',{url:'about:blank',browserContextId},null);
    sessionId = (await send('Target.attachToTarget',{targetId,flatten:true},null)).sessionId;
    await send('Runtime.enable');
    await send('Page.navigate',{url});
    await waitFor(() => evaluate(`document.readyState === 'complete' && !!planState?.binding && !planState.busy`),'second tab binding');
    await navigate('link');
    await click('#plan-remove');
    await planAction('#confirm-ok');
    sessionId = first;
    await waitFor(() => evaluate('!planState.binding && !planState.busy'),'unlink propagation');
    assert.equal(await evaluate(`!!$('#plan-sync')`),false);
  }));

  await test('retention prunes old versions and account deletion clears local history', () => withFreshDevice(async () => {
    await register('qa_retention');
    await waitFor(() => evaluate('!!versionState?.info'), 'initial version');
    await navigate('data');
    await evaluate(`(async () => {
      window.oldVersionKey = versionState.key;
      const info = await readVersions(oldVersionKey);
      info.list[0].time -= 10 * 864e5;
      await idbSet(oldVersionKey,info,true);
    })()`);
    await fill([['#backup-days','7']]);
    await waitFor(() => evaluate('versionState.info.days === 7'), 'shorter retention');
    assert.equal(await evaluate('versionState.info.list.length'),0);
    await click('#backup-now');
    await waitFor(() => evaluate('versionState.info.list.length === 1'), 'new version');
    await navigate('account');
    await click('#btn-del-account');
    await fill([['#confirm-input','qa_retention']]);
    await click('#confirm-ok');
    await waitFor(() => evaluate('currentUser === null && idbGet(oldVersionKey).then(value => !value)'), 'cleared history');
  }));

  await test('legacy remembered session upgrades only after verification and a readable full backup', () => withFreshDevice(async () => {
    await evaluate(`(async () => {
      blob.accounts.old = {name:'Old',displayName:'Original',createdAt:10,salt:'test',hash:await hashPassword('1234','test'),linkUserId:'link-1'};
      blob.records.old = [{id:'one',date:todayStr(),content:'Retained'}];
      Object.assign(userSettings('old'),{categories:['Legacy'],draft:{content:'Draft'},ai:{apiKey:'local-only'}});
      blob.settings.session = {user:'old',expires:Date.now()+60000};
      saveLS();
    })()`);
    await reload();
    await waitFor(() => evaluate(`currentUser === 'old' && !!$('#security-later')`),'legacy prompt');
    await click('#security-later');
    await logout();
    await login('old','1234');
    await fill([['#security-pass','wrong']]);
    await click('#security-go');
    await waitFor(() => evaluate('!authBusy'),'wrong password');
    assert.equal(await evaluate('!!currentAccount().userId'), false);
    await installFileHandle(await evaluate('personalBlob()'));
    await evaluate(`bindExistingFile()`);
    await evaluate(`window.realSet = idbSet; idbSet = async () => { throw Error('quota'); }; void 0`);
    await fill([['#security-pass','1234']]);
    await click('#security-go');
    await waitFor(() => evaluate('!authBusy'),'failed upgrade');
    assert.equal(await evaluate('!!currentAccount().userId'),false);
    await evaluate(`idbSet = realSet; idbDel = async k => qaBindings.delete(k);
      window.realSave = saveLS; saveLS = () => false; void 0`);
    await click('#security-go');
    await waitFor(() => evaluate('!authBusy'),'upgrade rollback');
    assert.deepEqual(await evaluate(`[!!currentAccount().userId,[...qaBindings.keys()].some(k => k.startsWith('upgrade:'))]`),[false,false]);
    await evaluate('saveLS = realSave; void 0');
    await click('#security-go');
    await waitFor(() => evaluate(`!!$('#recovery-secret')`),'upgraded');
    assert.deepEqual(await evaluate(`(async () => {
      const b = JSON.parse(await idbGet('upgrade:'+currentAccount().userId));
      return [!!b.accounts.old.userId,b.records.old[0].content,b.settings.users.old.ai.apiKey,
        b.settings.users.old.draft.content,currentAccount().linkUserId,await localAuth.verify(currentAccount(),'1234'),await writeToFileNow()];
    })()`),[false,'Retained','local-only','Draft','link-1',true,true]);
    assert.equal(await evaluate(`JSON.parse(qaFile.data).accounts.old.userId === currentAccount().userId`),true);
    await click('#secret-done');
    await logout();
    await login('old','1234');
    assert.equal(await evaluate(`!!$('#security-go')`),false);
  }));

  await test('renaming and rotating recovery credentials preserve identity and reject stale secrets', () => withFreshDevice(async () => {
    await register('qa_owner');
    await navigate('account');
    await evaluate('window.original = personalBlob(); void 0');
    assert.equal(await evaluate(`$('#acc-verify').hidden`), true);
    await fill([['#acc-name','NewName'],['#acc-password','qa-password']]);
    await click('#btn-acc-save');
    await waitFor(() => evaluate(`currentAccount().name === 'NewName'`),'rename');
    await click('#btn-security');
    await fill([['#security-pass','qa-password']]);
    await click('#security-go');
    await waitFor(() => evaluate(`!!$('#recovery-secret')`),'new secret');
    const secret = await evaluate(`$('#recovery-secret').textContent`);
    assert.equal(await evaluate(`localStorage.getItem(LS_KEY).includes($('#recovery-secret').textContent)`),false);
    await click('#secret-done');
    await logout();
    await click('#forgot');
    for(const value of ['invalid',secret]){
      await fill([['#reset-secret',value],['#reset-pass','new-password'],['#reset-confirm','new-password']]);
      await click('#reset-go');
      await waitFor(() => evaluate('!authBusy'),'reset');
      assert.equal(await evaluate(`!!$('#secret-done')`),value === secret);
    }
    await click('#secret-done');
    await click('#forgot');
    await fill([['#reset-secret',secret],['#reset-pass','other-password'],['#reset-confirm','other-password']]);
    await click('#reset-go');
    await waitFor(() => evaluate('!authBusy'),'stale key');
    assert.equal(await evaluate(`!!$('#secret-done')`),false);
    await click('#reset-back');
    await evaluate(`mergeBlob(original)`);
    await fill([['#login-user','newname'],['#login-pass','new-password']]);
    await evaluate(`$('#login-form').requestSubmit()`);
    await waitFor(() => evaluate(`currentUser === 'qa_owner'`),'login by new name');
    assert.equal(await evaluate(`currentAccount().userId === original.accounts.qa_owner.userId && !accountKey('qa_owner')`),true);
    assert.equal(await evaluate(`localAuth.verify(currentAccount(),'qa-password')`),false);
    assert.equal(await evaluate(`(() => {original.accounts.qa_owner.userId = uid(); try{mergeBlob(original);return false;}catch{return true;}})()`),true);
  }));

  await test('work migration copies only selected fields and skips repeated imports', () => withFreshDevice(async () => {
    await register('qa_target');
    await navigate('data');
    await evaluate(`window.sourceData = {accounts:{old:{name:'Old',hash:'foreign-secret',linkUserId:'foreign-link'}},
      records:{old:[{id:'r1',date:todayStr(),content:'Work',source:'workPlan',sourceLinkId:'foreign-link',durationSeconds:3600}]},
      settings:{users:{old:{ai:{apiKey:'foreign-secret'},categories:['Team'],draft:{content:'Draft'},
        trash:{r2:{time:Date.now(),record:{id:'r2',date:todayStr(),content:'Removed'}}}}}}}; void 0`);
    for(let i=0;i<2;i++){
      await evaluate(`(() => {
        const d = new DataTransfer(), input = $('#transfer-file');
        d.items.add(new File([JSON.stringify(sourceData)],'old.json'));
        input.files = d.files; input.dispatchEvent(new Event('change'));
      })()`);
      await waitFor(() => evaluate(`!!$('#transfer-go')`),'preview');
      if(!i) await click('#transfer-draft');
      await click('#transfer-trash');
      await click('#transfer-go');
    }
    assert.deepEqual(await evaluate(`[myRecords().length,myRecords()[0].hours,userSettings().categories,userSettings().draft.content,
      trashItems().length,JSON.stringify(blob).includes('foreign-'),Object.keys(blob.accounts)]`),[1,1,['Team'],'Draft',1,false,['qa_target']]);
  }));

  await test('recovery download matches the one-time display and is absent from JSON', async () => {
    await navigate('account');
    await click('#btn-security');
    await fill([['#security-pass','qa-password']]);
    await click('#security-go');
    await waitFor(() => evaluate(`!!$('#recovery-secret')`),'recovery display');
    const secret = await evaluate(`$('#recovery-secret').textContent`);
    await click('#download-secret');
    await waitFor(async () => fs.readdirSync(downloads).some(name => name.endsWith('.txt')), 'secret download');
    const filename = fs.readdirSync(downloads).find(name => name.endsWith('.txt'));
    assert.equal(fs.readFileSync(path.join(downloads,filename),'utf8'),secret);
    assert.equal(await evaluate(`JSON.stringify(personalBlob()).includes($('#recovery-secret').textContent)`),false);
    await click('#secret-done');
  });

  await test('management pages group related controls and provide direct shortcuts', async () => {
    await navigate('daily');
    await click('#account-entry');
    assert.deepEqual(await evaluate(`[
      $('#view-root h1').textContent, !!$('#acc-name'), !!$('#pwd-old'), !!$('#btn-security'),
      !!$('#btn-file-new'), $('#account-entry').getAttribute('aria-current')
    ]`), ['账号管理',true,true,true,false,'page']);
    await click('#storage-location');
    assert.deepEqual(await evaluate(`[
      $('#view-root h1').textContent, !!$('#btn-file-new'), !!$('#versions-panel'), !!$('#btn-transfer'),
      !!$('#btn-del-account'), !!$('#plan-panel')
    ]`), ['数据与备份',true,true,true,false,false]);
    await click('[data-manage-view="link"]');
    assert.equal(await evaluate(`document.activeElement === $('[data-manage-view="link"]') && !!$('#plan-panel') && !$('#ai-toggle')`), true);
    await navigate('settings');
    assert.deepEqual(await evaluate(`[
      $('#view-root h1').textContent, !!$('#s-theme'), !!$('#my-categories-list'),
      !$('#versions-panel') && !$('#acc-name') && !$('#plan-panel') && !$('#ai-toggle')
    ]`), ['设置',true,true,true]);
  });

  await test('styled select opens in the editor, supports native keyboard selection and dismisses without closing the editor', async () => {
    if (!await evaluate(`CSS.supports('appearance','base-select')`)) return;
    await navigate('daily');
    const previousTheme = await evaluate('currentTheme()');
    const key = async (key, code, virtual) => {
      const params = {key, code, windowsVirtualKeyCode:virtual};
      await send('Input.dispatchKeyEvent', {type:'rawKeyDown',...params});
      await send('Input.dispatchKeyEvent', {type:'keyUp',...params});
    };
    const openSelect = async selector => {
      const {x,y} = await evaluate(`(() => {
        const el = $(${JSON.stringify(selector)});
        el.scrollIntoView({block:'nearest'});
        const r = el.getBoundingClientRect();
        return {x:r.left + r.width / 2,y:r.top + r.height / 2};
      })()`);
      await send('Input.dispatchMouseEvent', {type:'mousePressed',button:'left',clickCount:1,x,y});
      await send('Input.dispatchMouseEvent', {type:'mouseReleased',button:'left',clickCount:1,x,y});
      await waitFor(() => evaluate(`$(${JSON.stringify(selector)}).matches(':open')`), 'select picker open');
    };
    try {
      await evaluate(`setTheme('light'); openEntryModal()`);
      await openSelect('#m-category');
      assert.deepEqual(await evaluate(`[
        getComputedStyle($('#m-category')).appearance,
        getComputedStyle($('#m-category'), '::picker(select)').borderRadius,
        getComputedStyle($('#m-category option:checked'), '::checkmark').order
      ]`), ['base-select','8px','1']);
      await capture('select-editor-light');
      await key('ArrowDown','ArrowDown',40);
      await key('Enter','Enter',13);
      assert.equal(await evaluate(`$('#m-category').value`), 'BUG 修复');
      await openSelect('#m-category');
      await key('Escape','Escape',27);
      assert.equal(await evaluate(`!!$('#m-category') && !$('#m-category').matches(':open')`), true);
      await key('Escape','Escape',27);
      assert.equal(await evaluate(`!!$('#m-category')`), false);
      await send('Emulation.setDeviceMetricsOverride', {width:390,height:900,deviceScaleFactor:1,mobile:true});
      await evaluate(`setTheme('dark')`);
      await openSelect('#f-category');
      assert.equal(await evaluate(`getComputedStyle($('#f-category'), '::picker(select)').scrollbarWidth`), 'none');
      const rect = await evaluate(`(() => {
        const r = $('#f-category option:checked').getBoundingClientRect();
        return r.width > 0 && r.left >= 0 && r.right <= innerWidth;
      })()`);
      assert.equal(rect, true);
      await capture('select-category-dark-mobile');
      const {x,y} = await evaluate(`(() => {
        const r = $('#f-category option:checked').getBoundingClientRect();
        return {x:r.left + r.width / 2,y:r.top + r.height / 2};
      })()`);
      const top = () => evaluate(`$('#f-category option:last-child').getBoundingClientRect().top`);
      const before = await top();
      await send('Input.dispatchMouseEvent', {type:'mouseWheel',x,y,deltaX:0,deltaY:160});
      await waitFor(async () => await top() < before, 'long category list scrolls without a scrollbar');
      await key('Escape','Escape',27);
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
      await evaluate(`closeModal(); setTheme(${JSON.stringify(previousTheme)})`);
    }
  });

  await test('date and month pickers preserve form values and fit a narrow editor', async () => {
    await navigate('daily');
    const previousTheme = await evaluate('currentTheme()');
    const previousDate = await evaluate(`$('#f-date').value`);
    const key = async (key, virtual) => {
      await send('Input.dispatchKeyEvent', {type:'keyDown',key,windowsVirtualKeyCode:virtual,
        ...(key === 'Enter' ? {text:'\r'} : {})});
      await send('Input.dispatchKeyEvent', {type:'keyUp',key,windowsVirtualKeyCode:virtual});
    };
    try {
      await evaluate(`setTheme('light')`);
      await fill([['#f-date','2024-02-28']]);
      await click('#f-date-trigger');
      if (screenshots) await evaluate(`Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))`);
      await capture('date-daily-light');
      await key('ArrowRight',39);
      assert.equal(await evaluate(`document.activeElement.dataset.value`), '2024-02-29');
      await key('Enter',13);
      assert.deepEqual(await evaluate(`[$('#f-date').value, $('#f-date-trigger span').textContent, !!$('.date-pop')]`),
        ['2024-02-29','2024-02-29',false]);
      await navigate('weekly');
      await fill([['#wr-start','2024-02-28'],['#wr-end','2024-03-07']]);
      await click('#wr-start-trigger');
      await click('.date-pop [data-value="2024-02-29"]');
      await click('#wr-end-trigger');
      await click('.date-pop [data-value="2024-03-08"]');
      await click('[data-nav="wr-apply"]');
      assert.match(await evaluate(`$('.period-title strong').textContent`), /2024-02-29 ~ 2024-03-08/);
      await navigate('monthly');
      await fill([['#m-month','2025-06']]);
      await click('#m-month-trigger');
      await capture('month-report-light');
      await click('.date-pop [data-date-action="prev"]');
      await click('.date-pop [data-value="2024-02"]');
      assert.equal(await evaluate(`$('#m-month').value`), '2024-02');
      await send('Emulation.setDeviceMetricsOverride', {width:320,height:560,deviceScaleFactor:1,mobile:true});
      await evaluate(`setTheme('dark'); openEntryModal()`);
      await evaluate(`Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => {})))`);
      await click('#m-date-trigger');
      await click('.date-pop [data-date-action="mode"]');
      const month = await evaluate('todayStr().slice(0,7)');
      await click(`.date-pop [data-value="${month}"]`);
      assert.equal(await evaluate(`(() => {
        const r = $('.date-pop').getBoundingClientRect();
        const trigger = $('#m-date-trigger');
        return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
          trigger.scrollWidth <= trigger.clientWidth &&
          $('span',trigger).getBoundingClientRect().height < 22;
      })()`), true);
      await capture('date-editor-dark-mobile');
      await key('Escape',27);
      assert.equal(await evaluate(`!!$('#m-date') && !$('.date-pop') && document.activeElement === $('#m-date-trigger')`), true);
      await key('Escape',27);
      assert.equal(await evaluate(`!!$('#m-date')`), false);
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
      await evaluate(`closeModal(); setTheme(${JSON.stringify(previousTheme)})`);
      await navigate('daily');
      await fill([['#f-date',previousDate]]);
    }
  });

  await test('all views fit desktop and mobile widths without runtime errors', async () => {
    for (const width of [1440, 390, 320]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 500 });
      for (const view of ['daily', 'weekly', 'monthly', 'trash', 'settings', 'data', 'link', 'ai', 'account']) {
        await navigate(view);
        if (view === 'daily') {
          await fill([['#f-category', '\u5176\u4ed6']]);
          await capture(`daily-${width}`);
          assert.equal(await evaluate("document.querySelector('#f-category-custom').hidden"), false);
        }
        if (['settings','data','link','ai','account'].includes(view)) await capture(`${view}-${width}`);
        if (view === 'data') {
          assert.equal(await evaluate(`$$('.manage-workspace .manage-grid').every(grid =>
            getComputedStyle(grid).gridTemplateColumns.split(' ').length === ${width === 1440 ? 2 : 1} ||
            grid.children.length === 1)`), true, `backup layout at ${width}px`);
        }
        if (view === 'account') {
          assert.equal(await evaluate(`$('#account-form').getBoundingClientRect().width >= $('.manage-nav').getBoundingClientRect().width - 1`), true);
        }
        assert.equal(await evaluate("document.querySelector('#view-root h1') !== null"), true, `${view} heading`);
        assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'), true, `${view} at ${width}px`);
        assert.equal(await evaluate(`!CSS.supports('appearance','base-select') ||
          $$('select').every(el => getComputedStyle(el).appearance === 'base-select')`), true, `${view} select styles`);
      }
    }
  });
  console.log(`${passed} checks passed; no browser runtime errors. File pickers use simulated handles; export downloads a real JSON file.`);
} catch (error) {
  console.error('Browser errors:', errors);
  throw error;
} finally {
  if (aiBridge) await new Promise(resolve => aiBridge.close(resolve));
  if (aiUpstream) await new Promise(resolve => aiUpstream.close(resolve));
  if (socket?.readyState === WebSocket.OPEN) {
    await send('Browser.close', {}, null).catch(() => {});
    socket.close();
  }
  if (child.exitCode === null) await Promise.race([exited, delay(3000)]);
  if (child.exitCode === null) { child.kill(); await Promise.race([exited, delay(3000)]); }
  for (const request of pending.values()) request.reject(new Error('Browser closed'));
  const resolved = fs.realpathSync(scratch);
  assert.equal(path.dirname(resolved).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase());
  assert.ok(path.basename(resolved).startsWith('gongji-regression-'));
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
