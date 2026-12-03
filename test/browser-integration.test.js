import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { createRunnerLauncher } from '../src/host/runner.js';
import { RUNNER_IMAGE } from '../src/shared/runner-image.js';

const exec = promisify(execFile);
const image = process.env.WORKSPACE_BROWSER_TEST_IMAGE;

// Opt-in integration fixture: reuse an explicitly prepared runtime image with
// the current automation module mounted read-only. Use an isolated profile,
// a temporary workspace, and the production Host broker and sandbox.
test('real isolated Chromium structured operations and screenshot transport', { skip: !image, timeout: 90_000 }, async (t) => {
  assert.match(image, /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]+$/);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-browser-test-')));
  assert.ok(root.startsWith(await realpath(tmpdir())));
  t.after(() => rm(root, { recursive: true, force: true }));
  const automationSource = await realpath(new URL('../runner/automation.mjs', import.meta.url));
  const automationMount = `type=bind,"source=${automationSource.replaceAll('"', '""')}",target=/app/automation.mjs,readonly`;
  const namespace = `validation-${randomUUID()}`;
  const workspace = 'structured-test';
  const volume = `dsh-plugin-workspace-browser-${createHash('sha256').update(namespace).update('\0').update(workspace).digest('hex')}`;
  assert.match(volume, /^dsh-plugin-workspace-browser-[a-f0-9]{64}$/);
  let dockerConfig;
  const replaceImage = args => args.map(arg => arg === RUNNER_IMAGE ? image : arg);
  const command = async (docker, args, signal) => {
    dockerConfig = docker;
    try {
      const { stdout } = await exec(docker.executable, ['--host', docker.endpoint, ...replaceImage(args)], { env: docker.env, signal, maxBuffer: 1024 * 1024 });
      return { code: 0, output: stdout };
    } catch (error) {
      if (signal.aborted) throw error;
      return { code: typeof error.code === 'number' ? error.code : 1, output: error.stdout ?? '' };
    }
  };
  const launcher = createRunnerLauncher({ profileNamespace: namespace }, {
    queryDocker: command,
    spawnDocker: (docker, args) => spawn(docker.executable, ['--host', docker.endpoint, ...args.slice(0, -1), '--mount', automationMount, args.at(-1)], { env: docker.env, stdio: ['pipe', 'pipe', 'inherit'] }),
  });
  t.after(() => launcher.close());
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const focusHandler = req.url === '/focus-change' ? ' onfocus="this.type=&quot;password&quot;" onclick="document.getElementById(&quot;focus-state&quot;).dataset.clicked=&quot;yes&quot;"' : '';
    const focusReport = req.url === '/focus-change' ? `<p id="focus-state" data-clicked="no">Focus state pending</p><button onclick="const s=document.getElementById('focus-state');s.textContent='Focus state length='+document.querySelector('input').value.length+' clicked='+s.dataset.clicked">Report focus state</button>` : '';
    res.end(`<!doctype html><title>Structured fixture</title><h1>${req.url}</h1>
      <label>Name <input name="name"${focusHandler}></label><button onclick="this.focus();document.querySelector('h1').textContent='clicked:'+document.querySelector('input').value">Apply</button>
      <label>Choice <select><option value="one">One</option><option value="two">Two</option></select></label>
      <label><input type="checkbox">Enabled</label><input type="password" aria-label="Password">
      ${focusReport}<div style="height:2000px">Scroll fixture</div>`);
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const runner = launcher.start(workspace, () => {}, root);
  t.after(async () => {
    await runner.stop();
    if (dockerConfig) {
      const removed = await command(dockerConfig, ['volume', 'rm', volume], new AbortController().signal);
      assert.equal(removed.code, 0, 'temporary browser profile volume must be removed');
    }
  });
  await runner.ready;
  const run = async request => {
    try { return await runner.automation(request, AbortSignal.timeout(20_000)); }
    catch (error) { error.message = `${request.method}${request.url ? ` ${request.url}` : ''}: ${error.message}`; throw error; }
  };
  const created = await run({ method: 'new_tab', url: `${base}/one` });
  const tabId = created.tabId;
  assert.equal(created.url, `${base}/one`);
  let inspected = await run({ method: 'inspect', tabId });
  const ref = role => ({ tabId, documentId: inspected.documentId, elementId: inspected.elements.find(row => row.role === role).id });
  assert.ok(inspected.text.includes('/one'));
  await run({ method: 'fill', ...ref('textbox'), text: 'Browser test' });
  await run({ method: 'press_key', tabId, documentId: inspected.documentId, key: 'Home' });
  await run({ method: 'press_key', tabId, documentId: inspected.documentId, key: 'Delete' });
  await run({ method: 'click', ...ref('button') });
  inspected = await run({ method: 'inspect', tabId });
  assert.ok(inspected.text.includes('clicked:rowser test'), 'fill focuses the field for the next native key');
  await run({ method: 'fill', ...ref('textbox'), text: 'Click test' });
  await run({ method: 'click', ...ref('button') });
  await run({ method: 'click', ...ref('textbox') });
  await run({ method: 'press_key', tabId, documentId: inspected.documentId, key: 'Home' });
  await run({ method: 'press_key', tabId, documentId: inspected.documentId, key: 'Delete' });
  await run({ method: 'click', ...ref('button') });
  inspected = await run({ method: 'inspect', tabId });
  assert.ok(inspected.text.includes('clicked:lick test'), 'click focuses the field for the next native key');
  await run({ method: 'select', ...ref('combobox'), value: 'two' });
  await run({ method: 'check', ...ref('checkbox'), checked: true });
  await run({ method: 'check', ...ref('checkbox'), checked: true });
  inspected = await run({ method: 'inspect', tabId });
  assert.equal(inspected.elements.find(row => row.role === 'checkbox').checked, true);
  assert.equal(inspected.elements.find(row => row.role === 'combobox').options.find(option => option.value === 'two').selected, true);
  await run({ method: 'click', ...ref('textbox') });
  await run({ method: 'press_key', tabId, documentId: inspected.documentId, key: 'End' });
  await run({ method: 'scroll', tabId, documentId: inspected.documentId, deltaX: 0, deltaY: 200 });
  const screenshot = await run({ method: 'screenshot', tabId });
  const png = Buffer.from(screenshot.image.data, 'base64');
  assert.equal(screenshot.image.mimeType, 'image/png');
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(png.length > 100 && png.length <= 4 * 1024 * 1024);
  const old = inspected;
  await run({ method: 'navigate', tabId, url: `${base}/two` });
  await assert.rejects(run({ method: 'scroll', tabId, documentId: old.documentId, deltaX: 0, deltaY: 10 }), { code: 'browser_action_failed' });
  assert.equal((await run({ method: 'back', tabId })).url, `${base}/one`);
  assert.equal((await run({ method: 'forward', tabId })).url, `${base}/two`);
  await run({ method: 'reload', tabId });
  assert.equal((await run({ method: 'inspect', tabId })).url, `${base}/two`);
  const changed = await run({ method: 'new_tab', url: `${base}/focus-change` });
  for (const method of ['fill', 'click']) {
    await run({ method: 'reload', tabId: changed.tabId });
    const snapshot = await run({ method: 'inspect', tabId: changed.tabId });
    const request = { method, tabId: changed.tabId, documentId: snapshot.documentId, elementId: snapshot.elements.find(row => row.role === 'textbox').id };
    if (method === 'fill') request.text = 'must not write after focus changes the field';
    await assert.rejects(run(request), { code: 'browser_action_failed' });
    await run({ method: 'click', tabId: changed.tabId, documentId: snapshot.documentId, elementId: snapshot.elements.find(row => row.label === 'Report focus state').id });
    assert.ok((await run({ method: 'inspect', tabId: changed.tabId })).text.includes('Focus state length=0 clicked=no'));
  }
  await run({ method: 'close_tab', tabId: changed.tabId });
  const failedUrl = 'http://127.0.0.1:1/';
  const failure = await run({ method: 'navigate', tabId, url: failedUrl });
  assert.deepEqual(failure, { tabId, url: failedUrl, status: 'navigation_error' });
  assert.ok((await run({ method: 'list' })).tabs.some(tab => tab.tabId === tabId && tab.url === failedUrl && tab.status === 'navigation_error'));
  for (const method of ['inspect', 'screenshot', 'reload', 'back', 'forward']) {
    await assert.rejects(run({ method, tabId }), { code: 'browser_action_failed' });
  }
  const recovered = await run({ method: 'navigate', tabId, url: `${base}/recovered` });
  assert.equal(recovered.url, `${base}/recovered`);
  assert.deepEqual((await run({ method: 'list' })).tabs.find(tab => tab.tabId === tabId), { tabId, url: `${base}/recovered` });
  assert.ok((await run({ method: 'inspect', tabId })).text.includes('/recovered'));
  const failedNew = await run({ method: 'new_tab', url: failedUrl });
  assert.equal(failedNew.url, failedUrl);
  assert.equal(failedNew.status, 'navigation_error');
  assert.ok((await run({ method: 'list' })).tabs.some(tab => tab.tabId === failedNew.tabId && tab.status === 'navigation_error'));
  await run({ method: 'close_tab', tabId: failedNew.tabId });
  assert.ok(!(await run({ method: 'list' })).tabs.some(tab => tab.tabId === failedNew.tabId));
  const blank = await run({ method: 'new_tab', url: 'about:blank' });
  assert.equal((await run({ method: 'back', tabId: blank.tabId })).status, 'no_history');
  for (const tab of (await run({ method: 'list' })).tabs) await run({ method: 'close_tab', tabId: tab.tabId });
  const final = (await run({ method: 'list' })).tabs;
  assert.equal(final.length, 1);
  assert.equal(final[0].url, 'about:blank');
});
