import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgent, parseAction } from '../src/host/agent.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const imageRef = { attachmentId: 'durable-image', mediaType: 'image/png', bytes: png.length, width: 1, height: 1, name: 'workspace-browser.png' };
const shot = () => ({ tabId: 'tab', url: 'https://example.com/', image: { mimeType: 'image/png', data: png.toString('base64') } });

function fixture(t, options = {}) {
  let tool;
  let cleanup;
  const calls = [];
  const saves = [];
  const routes = [];
  const room = { id: 'workspace', state: 'ready', permissions: new Map(), busy: null, attempt: { runner: {
    async automation(request, signal) {
      calls.push(request);
      return options.automation ? options.automation(request, signal) : request.method === 'screenshot' ? shot() : { ok: true };
    },
  } } };
  const row = { id: room.id };
  let current = room;
  let bound = true;
  const pool = {
    findSession: (id) => bound && ['session', 'other'].includes(id) ? row : undefined,
    current: () => current,
    invalidate(target, id) { target.permissions.get(id)?.abort(); target.permissions.delete(id); },
    invalidateAll() { for (const id of room.permissions.keys()) this.invalidate(room, id); },
  };
  const services = {
    attachments: {
      imageLimits: { maxImageBytes: 4 * 1024 * 1024, maxMessageImageBytes: 4 * 1024 * 1024, mediaTypes: ['image/png'] },
      async saveImage(value) { saves.push(value); return options.save ? options.save(value) : imageRef; },
    },
    llm: { async resolveModelInfo(provider, model, signal) {
      routes.push({ provider, model, signal });
      return options.resolve ? options.resolve(provider, model, signal) : { inputModalities: ['text', 'image'] };
    } },
    ...options.services,
  };
  const ctx = {
    get: (name) => services[name],
    inject(names, setup) {
      assert.deepEqual(names, ['tools']);
      cleanup = setup({ tools: { register(value) { tool = value; return () => {}; } } });
      return { dispose: () => cleanup?.() };
    },
  };
  const agent = createAgent(ctx, pool, true);
  const controller = new AbortController();
  const exec = { agent: { id: 'session', options: { provider: 'fallback', model: 'fallback-model' }, session: { requestHeader: () => ({ config: { provider: 'routed', model: 'image-model' } }) } }, signal: controller.signal };
  t.after(() => agent.dispose());
  return { agent, room, tool, exec, calls, saves, routes, services, controller,
    run: (args = { action: 'screenshot', tabId: 'tab' }, execution = exec) => tool.execute(args, execution),
    unbind: () => { bound = false; }, replace: () => { current = { ...room }; },
  };
}

const refs = { tabId: 'tab', documentId: 'doc', elementId: 'element' };
const additions = [
  { action: 'new_tab', url: 'about:blank' },
  ...['close_tab', 'back', 'forward', 'reload', 'screenshot'].map((action) => ({ action, tabId: 'tab' })),
  { action: 'press_key', tabId: 'tab', documentId: 'doc', key: 'Enter' },
  { action: 'select', ...refs, value: 'option' }, { action: 'check', ...refs, checked: false },
];

test('extended action parsing keeps exact fields, strict references and bounded values', () => {
  for (const args of additions) {
    const { action, ...fields } = args;
    assert.deepEqual(parseAction(args), { method: action, ...fields });
    assert.throws(() => parseAction({ ...args, extra: true }), { code: 'invalid_action' });
    for (const key of Object.keys(fields)) {
      const missing = { ...args }; delete missing[key];
      assert.throws(() => parseAction(missing), { code: 'invalid_action' });
    }
    for (const key of ['tabId', 'documentId', 'elementId'].filter((key) => key in args)) {
      assert.throws(() => parseAction({ ...args, [key]: 'bad/id' }), { code: 'invalid_action' });
    }
  }
  for (const url of ['http://localhost:3000/', 'https://[::1]:8443/', 'https://example.com/']) {
    assert.equal(parseAction({ action: 'new_tab', url }).url, url);
  }
  for (const url of ['about:blank#x', 'about:config', 'file:///tmp/x', 'javascript:alert(1)', 'https://u:p@example.com/', 'https://example.com/\n', 'https://example.com/\\x']) {
    assert.throws(() => parseAction({ action: 'new_tab', url }), { code: 'invalid_action' });
  }
  assert.throws(() => parseAction({ action: 'navigate', tabId: 'tab', url: 'about:blank' }), { code: 'invalid_action' });
  for (const key of ['Enter', 'Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Backspace', 'Delete', 'Space']) {
    assert.equal(parseAction({ action: 'press_key', tabId: 'tab', documentId: 'doc', key }).key, key);
  }
  for (const key of ['a', 'Control+A', 'F1', '', null, 1]) assert.throws(() => parseAction({ action: 'press_key', tabId: 'tab', documentId: 'doc', key }), { code: 'invalid_action' });
  for (const value of ['x'.repeat(161), '\0', '\n', '\u007f', '\u2028', 1, null]) assert.throws(() => parseAction({ action: 'select', ...refs, value }), { code: 'invalid_action' });
  assert.equal(parseAction({ action: 'select', ...refs, value: 'x'.repeat(160) }).value.length, 160);
  assert.equal(parseAction({ action: 'select', ...refs, value: '' }).value, '');
  for (const checked of ['true', 0, null]) assert.throws(() => parseAction({ action: 'check', ...refs, checked }), { code: 'invalid_action' });
});

test('tool schema advertises every structured extension without requiring image services', async (t) => {
  const f = fixture(t, { services: { attachments: undefined, llm: undefined } });
  const schema = f.tool.parameters;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['action']);
  for (const args of additions) assert.ok(schema.properties.action.enum.includes(args.action));
  assert.equal(schema.properties.checked.type, 'boolean');
  assert.equal(schema.properties.value.maxLength, 160);
  assert.ok(schema.properties.key.enum.includes('Space'));
  f.agent.grant('session');
  for (const args of additions.filter((args) => args.action !== 'screenshot')) assert.deepEqual(await f.run(args), { ok: true });
  assert.deepEqual(f.tool.output.render({ action: 'list' }, { ok: true }), [{ type: 'text', text: '{"ok":true}' }]);
});

test('screenshots save authoritative bytes and render only a durable image reference', async (t) => {
  const f = fixture(t);
  f.agent.grant('session');
  const result = await f.run();
  assert.deepEqual(result, { tabId: 'tab', url: 'https://example.com/', image: imageRef });
  assert.deepEqual(f.saves, [{ data: png, mediaType: 'image/png', name: 'workspace-browser.png' }]);
  assert.equal(f.routes[0].provider, 'routed');
  assert.equal(f.routes[0].model, 'image-model');
  assert.deepEqual(f.tool.output.render({ action: 'screenshot' }, result), [
    { type: 'text', text: JSON.stringify(result) }, { type: 'image', attachment: result.image },
  ]);
  assert.ok(!JSON.stringify(result).includes(png.toString('base64')));
  assert.equal(result.image.data, undefined);
});

test('screenshots fall back to agent route options only when no routed override exists', async (t) => {
  const f = fixture(t); f.agent.grant('session');
  delete f.exec.agent.session;
  await f.run();
  assert.equal(f.routes[0].provider, 'fallback'); assert.equal(f.routes[0].model, 'fallback-model');
});

test('image services, deployment limits and model capability are gated before capture', async (t) => {
  for (const [name, options, mutate, message] of [
    ['attachments', { services: { attachments: undefined } }, null, /attachment service/],
    ['llm', { services: { llm: undefined } }, null, /model service/],
    ['route', {}, (f) => { delete f.exec.agent.options; delete f.exec.agent.session; }, /model route/],
    ['text-only', { resolve: async () => ({ inputModalities: ['text'] }) }, null, /does not accept images/],
    ['unknown modalities', { resolve: async () => ({}) }, null, /does not accept images/],
    ['resolve failure', { resolve: async () => { throw new Error('offline'); } }, null, /could not be resolved/],
    ['format', {}, (f) => { f.services.attachments.imageLimits.mediaTypes = ['image/jpeg']; }, /does not accept PNG/],
    ['image allowance', {}, (f) => { f.services.attachments.imageLimits.maxImageBytes = 0; }, /byte allowance/],
    ['message allowance', {}, (f) => { f.services.attachments.imageLimits.maxMessageImageBytes = 0; }, /byte allowance/],
  ]) await t.test(name, async (t) => {
    const f = fixture(t, options); f.agent.grant('session'); mutate?.(f);
    await assert.rejects(f.run(), (error) => error.code === 'screenshot_unavailable' && message.test(error.message));
    assert.equal(f.calls.length, 0); assert.equal(f.saves.length, 0); assert.equal(f.room.busy, null);
  });
});

test('new operations retain per-Session grants and workspace serialization', async (t) => {
  const pending = Promise.withResolvers();
  const f = fixture(t, { automation: () => pending.promise });
  for (const args of additions) await assert.rejects(f.run(args), { code: 'agent_access_denied' });
  f.agent.grant('session'); f.agent.grant('other');
  const running = f.run();
  // Image capability resolution is asynchronous; admission already holds the workspace lock.
  await assert.rejects(f.run({ action: 'reload', tabId: 'tab' }, { ...f.exec, agent: { id: 'other' } }), { code: 'browser_busy' });
  f.agent.revoke('session'); pending.resolve(shot());
  await assert.rejects(running, { code: 'agent_access_denied' });
  assert.equal(f.saves.length, 0);
});

test('revocation during route resolution prevents capture', async (t) => {
  const pending = Promise.withResolvers();
  const f = fixture(t, { resolve: () => pending.promise }); f.agent.grant('session');
  const running = f.run(); f.agent.revoke('session'); pending.resolve({ inputModalities: ['image'] });
  await assert.rejects(running, { code: 'agent_access_denied' }); assert.equal(f.calls.length, 0);
});

test('revocation, cancellation and workspace changes during attachment save never return an image', async (t) => {
  for (const change of ['revoke', 'cancel', 'unbind', 'replace', 'disable']) await t.test(change, async (t) => {
    const entered = Promise.withResolvers(); const pending = Promise.withResolvers();
    const f = fixture(t, { save: () => { entered.resolve(); return pending.promise; } }); f.agent.grant('session');
    const running = f.run(); await entered.promise;
    if (change === 'revoke') { f.agent.revoke('session'); f.agent.grant('session'); }
    if (change === 'cancel') f.controller.abort();
    if (change === 'unbind') f.unbind();
    if (change === 'replace') f.replace();
    if (change === 'disable') f.agent.stopAdmission();
    pending.resolve(imageRef);
    await assert.rejects(running, { code: 'agent_access_denied' }); assert.equal(f.room.busy, null);
  });
});

test('screenshot payload validation rejects malformed metadata, noncanonical base64, non-PNG and oversized images', async (t) => {
  const oversized = Buffer.alloc(4 * 1024 * 1024 + 1); png.copy(oversized);
  for (const [name, mutate] of [
    ['extra metadata', (v) => { v.extra = 'x'; }], ['tab mismatch', (v) => { v.tabId = 'other'; }],
    ['long URL', (v) => { v.url = 'x'.repeat(2049); }], ['URL control', (v) => { v.url += '\n'; }],
    ['extra image field', (v) => { v.image.bytes = 1; }], ['wrong mime', (v) => { v.image.mimeType = 'image/jpeg'; }],
    ['non-base64', (v) => { v.image.data = '!!!!'; }], ['whitespace', (v) => { v.image.data += '\n'; }],
    ['noncanonical', (v) => { v.image.data = 'iVBORw0KGgp='; }], ['not PNG', (v) => { v.image.data = Buffer.from('not an image').toString('base64'); }],
    ['oversized', (v) => { v.image.data = oversized.toString('base64'); }],
  ]) await t.test(name, async (t) => {
    const f = fixture(t, { automation: () => { const value = shot(); mutate(value); return value; } }); f.agent.grant('session');
    await assert.rejects(f.run(), { code: 'screenshot_unavailable' }); assert.equal(f.saves.length, 0);
  });
});

test('the decoded screenshot bound accepts exactly 4MiB without returning base64', async (t) => {
  const data = Buffer.alloc(4 * 1024 * 1024); png.copy(data);
  const f = fixture(t, { automation: () => ({ ...shot(), image: { mimeType: 'image/png', data: data.toString('base64') } }) });
  f.agent.grant('session');
  const result = await f.run();
  assert.equal(f.saves[0].data.length, 4 * 1024 * 1024);
  assert.ok(JSON.stringify(result).length < 30000);
});

test('revocation while capturing prevents attachment storage', async (t) => {
  const entered = Promise.withResolvers(); const pending = Promise.withResolvers();
  const f = fixture(t, { automation: () => { entered.resolve(); return pending.promise; } }); f.agent.grant('session');
  const running = f.run(); await entered.promise;
  f.agent.revoke('session'); pending.resolve(shot());
  await assert.rejects(running, { code: 'agent_access_denied' }); assert.equal(f.saves.length, 0);
});

test('deployment byte bounds apply to screenshots and save failures remain useful', async (t) => {
  for (const key of ['maxImageBytes', 'maxMessageImageBytes']) await t.test(key, async (t) => {
    const f = fixture(t); f.agent.grant('session'); f.services.attachments.imageLimits[key] = png.length - 1;
    await assert.rejects(f.run(), /exceeds the image byte limit/); assert.equal(f.saves.length, 0);
  });
  const f = fixture(t, { save: async () => { throw new Error('decode failure'); } }); f.agent.grant('session');
  await assert.rejects(f.run(), (error) => error.code === 'screenshot_unavailable' && /could not be saved/.test(error.message));
});

test('non-image runner results retain the 30000-character bound', async (t) => {
  const f = fixture(t, { automation: () => ({ text: 'x'.repeat(30000) }) }); f.agent.grant('session');
  await assert.rejects(f.run({ action: 'list' }), { code: 'invalid_action' });
});
