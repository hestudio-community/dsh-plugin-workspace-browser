import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import vm from 'node:vm';
import { AutomationError, createAutomation } from '../runner/automation.mjs';

// Execute the actual isolated-realm function against a small DOM fixture. The
// Page stand-in intentionally has no interception, CDP, or tab-activation API.
function fixture(url) {
  const page = new EventEmitter();
  const elements = [];
  const scrolls = [];
  const navigations = [];
  const location = { href: url };
  const rect = { left: 5, top: 5, right: 25, bottom: 25, width: 20, height: 20 };
  let hit = null;
  let realmAccesses = 0;
  let disposals = 0;
  const document = {
    get visibilityState() { return 'hidden'; },
    get baseURI() { return location.href; },
    body: {},
    createTreeWalker(_root, filter) {
      let index = 0;
      return { nextNode: () => filter === 1 ? elements[index++] : null };
    },
    querySelector: () => null,
    elementFromPoint: () => hit,
  };
  class HTMLElement {
    constructor(tagName, attrs = {}) {
      this.tagName = tagName;
      this.attrs = attrs;
      this.ownerDocument = document;
      this.isConnected = true;
      this.box = rect;
      this.clicks = 0;
      elements.push(this);
    }
    getAttribute(name) { return this.attrs[name] ?? null; }
    hasAttribute(name) { return this.getAttribute(name) !== null; }
    closest(selector) { return selector === 'a[href]' && this instanceof HTMLAnchorElement ? this : null; }
    matches() { return false; }
    checkVisibility() { return true; }
    getBoundingClientRect() { return this.box; }
    contains(element) { return element === this; }
    click() { this.clicks++; if (this.type === 'checkbox') this.checked = !this.checked; }
    focus(options) { this.focusOptions = options; document.activeElement = this; this.onFocus?.(); }
    dispatchEvent(event) { (this.events ??= []).push(event.type); }
  }
  class HTMLAnchorElement extends HTMLElement {
    constructor(attrs) { super('A', attrs); }
    get href() { return new URL(this.attrs.href, document.baseURI).href; }
    get target() { return this.attrs.target ?? ''; }
  }
  class HTMLButtonElement extends HTMLElement {
    constructor(attrs, form) {
      super('BUTTON', attrs);
      this.type = 'submit';
      this.form = form;
    }
    get formAction() { return new URL(this.attrs.formaction, document.baseURI).href; }
  }
  class HTMLInputElement extends HTMLElement {
    constructor(attrs) {
      super('INPUT', attrs);
      this.type = 'text';
      this.events = [];
    }
    set value(text) { this.filled = text; }
    dispatchEvent(event) { this.events.push(event.type); }
  }
  class HTMLTextAreaElement extends HTMLElement {
    constructor(attrs) { super('TEXTAREA', attrs); }
    set value(text) { this.filled = text; }
  }
  class HTMLSelectElement extends HTMLElement {
    constructor(options) { super('SELECT'); this.options = options; }
    set value(value) { this.selectedValue = value; }
  }
  const context = vm.createContext({
    URL, Event, document, location, innerWidth: 100, innerHeight: 100, NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    HTMLElement, HTMLAnchorElement, HTMLButtonElement, HTMLInputElement, HTMLSelectElement,
    HTMLTextAreaElement, HTMLLabelElement: class extends HTMLElement {},
    scrollBy: ({ left, top, behavior }) => scrolls.push([left, top, behavior]),
  });
  const evaluate = (fn, ...args) => vm.runInContext(`(${fn})`, context)(...args.map(arg => arg?.unwrap ? arg.unwrap() : arg));
  const realm = {
    async evaluate(fn, ...args) { const result = evaluate(fn, ...args); page.afterEvaluate?.(args[0]); return result; },
    async evaluateHandle(fn, ...args) {
      const value = evaluate(fn, ...args);
      return { unwrap: () => value, async dispose() { disposals++; } };
    },
  };
  const frame = { isolatedRealm() { realmAccesses++; return realm; } };
  function navigateTo(next) {
    location.href = next;
    page.emit('framenavigated', frame);
  }
  Object.assign(page, {
    url: () => location.href,
    mainFrame: () => frame,
    keyboard: { async press(key) { (page.keys ??= []).push(key); } },
    async close() { page.closed = true; page.emit('close'); },
    async reload(options) { page.reloadOptions = options; navigateTo(location.href); },
    async goBack(options) { page.historyOptions = options; navigateTo(page.history.entries[page.history.currentIndex - 1].url); },
    async goForward(options) { page.historyOptions = options; navigateTo(page.history.entries[page.history.currentIndex + 1].url); },
    async createCDPSession() {
      return { async send(method) { assert.equal(method, 'Page.getNavigationHistory'); return page.history; }, async detach() { page.detached = true; } };
    },
    async screenshot(options) { page.screenshotOptions = options; return page.image ?? Buffer.from('png'); },
    async goto(destination, options) {
      navigations.push({ destination, options });
      navigateTo(page.redirect ?? new URL(destination).href);
      if (page.gotoError) throw page.gotoError;
    },
  });
  return {
    page, navigations, scrolls, navigateTo,
    anchor: attrs => new HTMLAnchorElement(attrs),
    button: (attrs, form) => new HTMLButtonElement(attrs, form),
    input: attrs => new HTMLInputElement(attrs),
    textarea: attrs => new HTMLTextAreaElement(attrs),
    select: values => new HTMLSelectElement(values.map(value => ({ value, label: value, disabled: false, selected: false, closest: () => null }))),
    focus(element) { document.activeElement = element; },
    get focused() { return document.activeElement; },
    pointAt(element) { hit = element; },
    replaceDocument() { context.document = { ...document }; },
    get realmAccesses() { return realmAccesses; },
    get disposals() { return disposals; },
  };
}

function automation(fixtures, newTab = () => fixture('about:blank')) {
  const run = createAutomation({ defaultBrowserContext: () => ({
    pages: async () => fixtures.filter(({ page }) => !page.closed).map(({ page }) => page),
    async newPage() { const tab = newTab(); fixtures.push(tab); return tab.page; },
  }) });
  const signal = new AbortController().signal;
  return (method, fields, overrideSignal = signal) => run({ method, ...fields }, overrideSignal);
}

test('Runner creates safe tabs and preserves a blank page when closing the final tab', async () => {
  const fixtures = [fixture('https://example.com/')];
  const run = automation(fixtures);
  const { tabs: [{ tabId }] } = await run('list');
  assert.deepEqual(await run('close_tab', { tabId }), { tabId, closed: true });
  assert.equal((await run('list')).tabs[0].url, 'about:blank');
  await assert.rejects(run('close_tab', { tabId }), /Tab is unavailable/);
  for (const url of ['about:blank', 'http://localhost:3000/']) {
    const opened = await run('new_tab', { url });
    assert.equal(opened.url, url);
    assert.ok(opened.tabId);
  }
  for (const url of ['file:///local', 'chrome://newtab/', 'https://secret@example.com/']) {
    await assert.rejects(run('new_tab', { url }), /Invalid automation request/);
  }
});

test('Runner recovers trusted exact error tabs without exposing their documents or privileged pages', async () => {
  const tab = fixture('https://example.com/');
  const fixtures = [tab, fixture('chrome-error://chromewebdata/'), fixture('chrome://settings/')];
  const run = automation(fixtures);
  const { tabs: [{ tabId }] } = await run('list');
  const old = await run('inspect', { tabId });
  const url = 'http://127.0.0.1:1/';
  tab.page.redirect = 'chrome-error://chromewebdata/';
  tab.page.gotoError = new Error('net::ERR_UNSAFE_PORT');
  const failed = { tabId, url, status: 'navigation_error' };
  assert.deepEqual(await run('navigate', { tabId, url }), failed);
  assert.deepEqual(await run('list'), { tabs: [failed] });
  for (const method of ['inspect', 'screenshot', 'reload', 'back', 'forward']) {
    await assert.rejects(run(method, { tabId }), /Tab is not on a supported webpage/);
  }
  await assert.rejects(run('navigate', { tabId, url: 'chrome://settings/' }), /Invalid automation request/);
  delete tab.page.redirect;
  delete tab.page.gotoError;
  assert.deepEqual(await run('navigate', { tabId, url: 'https://example.org/' }), { tabId, url: 'https://example.org/' });
  await assert.rejects(run('scroll', { tabId, documentId: old.documentId, deltaX: 0, deltaY: 1 }), staleDocument);
  assert.equal(tab.realmAccesses, 2); // The rejected stale action reached no evaluation in its realm.
  // A redirect can commit the exact error page without goto rejecting.
  tab.page.redirect = 'chrome-error://chromewebdata/';
  assert.deepEqual(await run('navigate', { tabId, url }), failed);
  delete tab.page.redirect;
  // A browser-driven failure after a safe redirected commit keeps only that last safe URL.
  tab.navigateTo('https://example.net/redirected');
  tab.navigateTo('chrome-error://chromewebdata/');
  assert.deepEqual(await run('list'), { tabs: [{ ...failed, url: 'https://example.net/redirected' }] });
  assert.deepEqual(await run('close_tab', { tabId }), { tabId, closed: true });
  await assert.rejects(run('close_tab', { tabId }), /Tab is unavailable/);
  assert.deepEqual(await run('list'), { tabs: [] });
});

test('Runner awaits delayed error commits after network rejection for navigation and new tabs', async () => {
  for (const method of ['navigate', 'new_tab']) {
    const tab = fixture('about:blank');
    const url = 'http://127.0.0.1:1/';
    tab.page.goto = async () => {
      setImmediate(() => tab.navigateTo('chrome-error://chromewebdata/'));
      throw new Error(`net::ERR_UNSAFE_PORT at ${url}`);
    };
    const run = automation(method === 'navigate' ? [tab] : [], () => tab);
    const tabId = method === 'navigate' ? (await run('list')).tabs[0].tabId : undefined;
    const failed = await run(method, { ...(tabId ? { tabId } : {}), url });
    assert.equal(failed.status, 'navigation_error');
    assert.equal(failed.url, url);
    assert.deepEqual(await run('list'), { tabs: [failed] });
    assert.equal(tab.page.listenerCount('framenavigated'), 1);
    assert.equal(tab.page.listenerCount('close'), 1);
  }
});

test('Runner error commit wait honors cancellation and preserves failures without an error commit', async () => {
  const tab = fixture('https://example.com/');
  const run = automation([tab]);
  const { tabs: [{ tabId }] } = await run('list');
  const error = new Error('net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/');
  const controller = new AbortController();
  tab.page.goto = async () => {
    setImmediate(() => controller.abort());
    throw error;
  };
  await assert.rejects(run('navigate', { tabId, url: 'http://127.0.0.1:1/' }, controller.signal), /abort/i);
  assert.equal(tab.page.listenerCount('framenavigated'), 1);
  assert.equal(tab.page.listenerCount('close'), 1);
  tab.page.goto = async () => { throw error; };
  await assert.rejects(run('navigate', { tabId, url: 'http://127.0.0.1:1/' }), received => received === error);
  assert.equal(tab.page.listenerCount('framenavigated'), 1);
  assert.equal(tab.page.listenerCount('close'), 1);
});

test('Runner error lists retain output caps and navigation does not swallow unrelated failures', async () => {
  const fixtures = [];
  const run = automation(fixtures);
  for (let i = 0; i < 33; i++) {
    const tab = fixture('https://example.com/');
    fixtures.push(tab);
    await run('list');
    tab.navigateTo('chrome-error://chromewebdata/');
  }
  const { tabs } = await run('list');
  assert.equal(tabs.length, 32);
  assert.ok(tabs.every(tab => tab.status === 'navigation_error' && tab.url === 'https://example.com/'));
  assert.ok(JSON.stringify(tabs).length <= 24_001);
  const tab = fixtures[0];
  const timeout = new Error('Navigation timeout');
  tab.page.gotoError = timeout;
  await assert.rejects(run('navigate', { tabId: tabs[0].tabId, url: 'https://example.org/' }), error => error === timeout);
});

test('Runner error trust is exact and lost after arbitrary internal navigation', async () => {
  for (const internal of ['chrome://settings/', 'chrome-error://chromewebdata/other', 'chrome-error://chromewebdata/?x', 'file:///local']) {
    const tab = fixture('https://example.com/');
    const run = automation([tab]);
    const { tabs: [{ tabId }] } = await run('list');
    tab.navigateTo(internal);
    assert.deepEqual(await run('list'), { tabs: [] });
    for (const method of ['navigate', 'close_tab', 'inspect', 'screenshot']) {
      await assert.rejects(run(method, { tabId, ...(method === 'navigate' ? { url: 'https://example.org/' } : {}) }), /Tab is not on a supported webpage/);
    }
    tab.navigateTo('chrome-error://chromewebdata/');
    assert.deepEqual(await run('list'), { tabs: [] });
    assert.equal(tab.realmAccesses, 0);
  }
});

test('Runner failed new tabs retain opaque IDs and error final-tab close creates a blank replacement', async () => {
  const fixtures = [];
  const run = automation(fixtures, () => {
    const tab = fixture('about:blank');
    tab.page.redirect = 'chrome-error://chromewebdata/';
    tab.page.gotoError = new Error('net::ERR_CONNECTION_REFUSED');
    return tab;
  });
  const opened = await run('new_tab', { url: 'http://127.0.0.1:1/' });
  assert.match(opened.tabId, /^[a-z0-9-]{36}$/);
  assert.equal(opened.status, 'navigation_error');
  assert.equal(opened.url, 'http://127.0.0.1:1/');
  assert.deepEqual(await run('list'), { tabs: [opened] });
  await run('close_tab', { tabId: opened.tabId });
  const { tabs } = await run('list');
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].url, 'about:blank');
  assert.notEqual(tabs[0].tabId, opened.tabId);
  assert.equal(fixtures[0].realmAccesses, 0);
});

test('Runner history reports no history, bounds navigation, and invalidates references', async () => {
  const tab = fixture('https://example.com/');
  const run = automation([tab]);
  const { tabs: [{ tabId, url }] } = await run('list');
  const old = await run('inspect', { tabId });
  tab.page.history = { currentIndex: 0, entries: [{ url }, { url: 'https://example.org/' }] };
  assert.deepEqual(await run('back', { tabId }), { tabId, url, status: 'no_history' });
  assert.equal(tab.page.detached, true);
  assert.equal((await run('forward', { tabId })).status, 'navigated');
  await assert.rejects(run('scroll', { tabId, documentId: old.documentId, deltaX: 0, deltaY: 1 }), staleDocument);
  tab.page.history = { currentIndex: 1, entries: [{ url: 'about:blank' }, { url: tab.page.url() }] };
  assert.equal((await run('back', { tabId })).url, 'about:blank');
  assert.deepEqual(tab.page.historyOptions, { waitUntil: 'domcontentloaded', timeout: 10_000 });
  await run('reload', { tabId });
  assert.deepEqual(tab.page.reloadOptions, tab.page.historyOptions);
  tab.page.history = { currentIndex: 0, entries: [{ url: 'about:blank' }, { url: 'file:///local' }] };
  await assert.rejects(run('forward', { tabId }), /History destination is not supported/);
});

test('Runner select metadata is bounded, selection is native, and checking is idempotent', async () => {
  const tab = fixture('https://example.com/');
  const select = tab.select(Array.from({ length: 40 }, (_, i) => `option-${i}`));
  const checkbox = tab.input({ 'aria-label': 'Agree' });
  checkbox.type = 'checkbox';
  checkbox.checked = false;
  const run = automation([tab]);
  const { tabs: [{ tabId }] } = await run('list');
  const { documentId, elements } = await run('inspect', { tabId });
  assert.equal(elements[0].role, 'combobox');
  assert.equal(elements[0].options.length, 32);
  assert.equal(elements[1].role, 'checkbox');
  assert.equal(elements[1].checked, false);
  const fields = { tabId, documentId, elementId: elements[0].id };
  tab.pointAt(select);
  await run('select', { ...fields, value: 'option-2' });
  assert.equal(select.selectedValue, 'option-2');
  assert.deepEqual(select.events, ['input', 'change']);
  await assert.rejects(run('select', { ...fields, value: 'option-39' }), noAction);
  select.options[2].disabled = true;
  await assert.rejects(run('select', { ...fields, value: 'option-2' }), noAction);
  select.multiple = true;
  await assert.rejects(run('select', { ...fields, value: 'option-1' }), noAction);
  tab.pointAt(checkbox);
  const check = { tabId, documentId, elementId: elements[1].id, checked: true };
  await run('check', check);
  await run('check', check);
  assert.equal(checkbox.clicks, 1);
  await run('check', { ...check, checked: false });
  assert.equal(checkbox.clicks, 2);
});

test('Runner inspection budgets aggregate select metadata including escaped output and opaque refs', async () => {
  const tab = fixture(`https://example.com/${'x'.repeat(1900)}`);
  const values = Array.from({ length: 32 }, (_, index) => `${index}${'"'.repeat(150)}`);
  for (let i = 0; i < 48; i++) tab.select(values);
  const input = tab.input({ 'aria-label': 'Search' });
  const run = automation([tab]);
  const { tabs: [{ tabId }] } = await run('list');
  const result = await run('inspect', { tabId });
  assert.ok(JSON.stringify(result).length <= 24_000);
  assert.ok(result.elements.length > 0 && result.elements.length < 48);
  // Skipping a large row must not desynchronize the snapshot element indices.
  const textbox = result.elements.find(row => row.role === 'textbox');
  assert.ok(textbox);
  tab.pointAt(input);
  await run('fill', { tabId, documentId: result.documentId, elementId: textbox.id, text: 'bounded' });
  assert.equal(input.filled, 'bounded');
});

test('Runner click and fill focus supported textboxes before native keyboard preflight', async () => {
  for (const method of ['click', 'fill']) {
    for (const kind of ['input', 'textarea']) {
      const tab = fixture('https://example.com/');
      const input = tab[kind]({ 'aria-label': 'Search' });
      const other = tab.input({ 'aria-label': 'Password' });
      other.type = 'password';
      tab.focus(other);
      tab.pointAt(input);
      const run = automation([tab]);
      const { tabs: [{ tabId }] } = await run('list');
      const { documentId, elements } = await run('inspect', { tabId });
      const fields = { tabId, documentId, elementId: elements[0].id };
      await run(method, { ...fields, ...(method === 'fill' ? { text: 'query' } : {}) });
      assert.equal(tab.focused, input);
      assert.equal(input.focusOptions.preventScroll, true);
      assert.equal(input.clicks, method === 'click' ? 1 : 0);
      assert.equal(input.filled, method === 'fill' ? 'query' : undefined);
      await run('press_key', { tabId, documentId, key: 'Enter' });
      assert.deepEqual(tab.page.keys, ['Enter']);
    }
  }
});

test('Runner revalidates focus side effects before textbox value mutation or click', async () => {
  const effects = [
    (_tab, input) => { input.isConnected = false; },
    (_tab, input) => { input.type = 'password'; },
    (_tab, input) => { input.name = 'token'; },
    (_tab, input) => { input.disabled = true; },
    (_tab, input) => { input.readOnly = true; },
    (_tab, input) => { input.attrs['aria-label'] = 'Changed'; },
    (_tab, input) => { input.attrs.onclick = 'changed()'; },
    (_tab, input) => { input.box = { left: 101, top: 0, right: 121, bottom: 20, width: 20, height: 20 }; },
    tab => { tab.pointAt(null); },
    tab => { tab.focus(tab.input({ 'aria-label': 'Token' })); },
    tab => { tab.replaceDocument(); },
    tab => { tab.navigateTo('https://example.org/'); },
  ];
  for (const method of ['fill', 'click']) {
    for (const effect of effects) {
      const tab = fixture('https://example.com/');
      const input = tab.input({ 'aria-label': 'Search' });
      tab.pointAt(input);
      const run = automation([tab]);
      const { tabs: [{ tabId }] } = await run('list');
      const { documentId, elements } = await run('inspect', { tabId });
      input.onFocus = () => effect(tab, input);
      await assert.rejects(run(method, {
        tabId, documentId, elementId: elements[0].id, ...(method === 'fill' ? { text: 'must not write' } : {}),
      }), noAction);
      assert.equal(input.filled, undefined);
      assert.equal(input.clicks, 0);
      assert.deepEqual(input.events, []);
      assert.equal(tab.page.keys, undefined);
    }
  }
});

test('Runner Enter checks implicit submitters including external and image destinations', async () => {
  const tab = fixture('https://example.com/');
  const input = tab.input({ 'aria-label': 'Search' });
  const form = { action: 'https://example.com/search' };
  input.form = form;
  const submitter = tab.button({ formaction: 'javascript:void(0)' }, form);
  tab.focus(input);
  const run = automation([tab]);
  const { tabs: [{ tabId }] } = await run('list');
  const { documentId } = await run('inspect', { tabId });
  const fields = { tabId, documentId, key: 'Enter' };
  await assert.rejects(run('press_key', fields), noAction);
  submitter.type = 'image';
  await assert.rejects(run('press_key', fields), noAction);
  submitter.attrs.formaction = 'https://user:pass@example.org/';
  await assert.rejects(run('press_key', fields), noAction);
  submitter.attrs.formaction = 'https://example.org/search';
  await run('press_key', fields);
  assert.deepEqual(tab.page.keys, ['Enter']);
});

test('Runner key input validates isolated document, focus, sensitivity and strict key allowlist', async () => {
  const tab = fixture('https://example.com/');
  const input = tab.input({ 'aria-label': 'Search' });
  tab.focus(input);
  const run = automation([tab]);
  const { tabs: [{ tabId }] } = await run('list');
  const { documentId } = await run('inspect', { tabId });
  const fields = { tabId, documentId };
  for (const key of ['Enter', 'Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Backspace', 'Delete', 'Space']) {
    await run('press_key', { ...fields, key });
  }
  assert.equal(tab.page.keys.length, 14);
  for (const key of ['a', 'Control+A', 'Shift', 'F1', ' ']) {
    await assert.rejects(run('press_key', { ...fields, key }), /Invalid automation request/);
  }
  input.type = 'password';
  await assert.rejects(run('press_key', { ...fields, key: 'Enter' }), noAction);
  input.type = 'text';
  input.attrs['aria-label'] = 'One-time-code';
  await assert.rejects(run('press_key', { ...fields, key: 'Space' }), noAction);
  input.attrs['aria-label'] = 'Search';
  input.box = { left: 101, top: 0, right: 120, bottom: 20, width: 19, height: 20 };
  await assert.rejects(run('press_key', { ...fields, key: 'Enter' }), noAction);
  input.box = { left: 1, top: 1, right: 20, bottom: 20, width: 19, height: 19 };
  tab.replaceDocument();
  await assert.rejects(run('press_key', { ...fields, key: 'Enter' }), noAction);
  assert.equal(tab.page.keys.length, 14);
});

test('Runner new methods reject extra fields and invalid scalar parameters', async () => {
  const tab = fixture('https://example.com/');
  const run = automation([tab]);
  const { tabs: [{ tabId }] } = await run('list');
  for (const method of ['close_tab', 'back', 'forward', 'reload', 'screenshot']) {
    await assert.rejects(run(method, { tabId, documentId: tabId }), /Invalid automation request/);
  }
  for (const checked of ['true', 1, null]) {
    await assert.rejects(run('check', { tabId, documentId: tabId, elementId: tabId, checked }), /Invalid automation request/);
  }
  for (const value of [false, 'x'.repeat(161), 'a\nb']) {
    await assert.rejects(run('select', { tabId, documentId: tabId, elementId: tabId, value }), /Invalid automation request/);
  }
});

test('Runner returns bounded viewport PNG screenshots without file paths', async () => {
  const tab = fixture('https://example.com/');
  const run = automation([tab]);
  const { tabs: [{ tabId, url }] } = await run('list');
  assert.deepEqual(await run('screenshot', { tabId }), { tabId, url, image: { mimeType: 'image/png', data: Buffer.from('png').toString('base64') } });
  assert.deepEqual(tab.page.screenshotOptions, { type: 'png', fullPage: false, captureBeyondViewport: false });
  assert.equal(tab.realmAccesses, 0);
  tab.page.image = Buffer.alloc(4 * 1024 * 1024 + 1);
  await assert.rejects(run('screenshot', { tabId }), /Screenshot exceeds the size limit/);
  await assert.rejects(run('screenshot', { tabId, path: '/tmp/image.png' }), /Invalid automation request/);
});

test('Runner aborts before subsequent creation, history, and key steps', async () => {
  const tab = fixture('https://example.com/');
  const fixtures = [tab];
  const run = automation(fixtures);
  const { tabs: [{ tabId }] } = await run('list');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(run('new_tab', { url: 'https://example.org/' }, controller.signal), /abort/i);
  assert.equal(fixtures.length, 1);
  let traversed = false;
  tab.page.goBack = async () => { traversed = true; };
  // Use a fresh controller so cancellation happens while awaiting history.
  const next = new AbortController();
  tab.page.createCDPSession = async () => ({
    async send() { next.abort(); return { currentIndex: 1, entries: [{ url: 'https://example.org/' }, { url: tab.page.url() }] }; },
    async detach() { tab.page.detached = true; },
  });
  await assert.rejects(run('back', { tabId }, next.signal), /abort/i);
  assert.equal(traversed, false);
  assert.equal(tab.page.detached, true);
  const input = tab.input({ 'aria-label': 'Search' });
  tab.focus(input);
  const { documentId } = await run('inspect', { tabId });
  const keyAbort = new AbortController();
  tab.page.afterEvaluate = method => { if (method === 'press_key') keyAbort.abort(); };
  await assert.rejects(run('press_key', { tabId, documentId, key: 'Enter' }, keyAbort.signal), /abort/i);
  assert.equal(tab.page.keys, undefined);
});

const staleDocument = /Document reference is stale/;
const noAction = /Document or element no longer permits that action/;

test('Runner lists different origins and operates on a background webpage without activating it', async () => {
  const foreground = fixture('https://example.com/');
  const background = fixture('http://example.org/');
  const input = background.input({ 'aria-label': 'Search' });
  background.pointAt(input);
  const run = automation([foreground, background]);
  const { tabs } = await run('list');
  assert.deepEqual(tabs.map(({ url }) => url), [foreground.page.url(), background.page.url()]);
  const { tabId, url } = tabs[1];
  const { documentId, elements } = await run('inspect', { tabId });
  assert.equal(elements.length, 1);
  assert.equal(elements[0].role, 'textbox');
  assert.equal(elements[0].label, 'Search');
  assert.deepEqual(await run('fill', { tabId, documentId, elementId: elements[0].id, text: 'example' }), { tabId, url });
  assert.equal(input.filled, 'example');
  assert.deepEqual(input.events, ['input']);
  assert.deepEqual(await run('scroll', { tabId, documentId, deltaX: 0, deltaY: 1200 }), { tabId, url });
  assert.deepEqual(background.scrolls, [[0, 1200, 'instant']]);
  assert.equal(foreground.realmAccesses, 0);
});

test('Runner permits cross-origin links and form destinations on custom ports with new-window targets', async () => {
  const tab = fixture('https://example.com/');
  const anchor = tab.anchor({ href: 'https://[::1]:8443/path', target: '_blank', 'aria-label': 'Link' });
  const submit = tab.button({ formaction: 'http://192.168.31.1:8080/search', formtarget: 'results', 'aria-label': 'Submit' },
    { action: 'https://example.com/', target: '_self' });
  const run = automation([tab]);
  const { tabs: [{ tabId, url }] } = await run('list');
  const { documentId, elements } = await run('inspect', { tabId });
  for (const [index, element] of [anchor, submit].entries()) {
    tab.pointAt(element);
    assert.deepEqual(await run('click', { tabId, documentId, elementId: elements[index].id }), { tabId, url });
    assert.equal(element.clicks, 1);
  }
});

test('Runner rejects declarative download links and unsafe navigation destinations on click', async () => {
  const tab = fixture('https://example.com/');
  const anchors = [
    { href: 'https://example.org/report', download: '' },
    { href: 'javascript:void(0)' },
    { href: 'file:///local' },
    { href: 'https://user@example.org/' },
  ].map(attrs => tab.anchor(attrs));
  const run = automation([tab]);
  const { tabs: [{ tabId }] } = await run('list');
  const { documentId, elements } = await run('inspect', { tabId });
  assert.equal(elements.length, anchors.length);
  for (const [index, anchor] of anchors.entries()) {
    tab.pointAt(anchor);
    await assert.rejects(run('click', { tabId, documentId, elementId: elements[index].id }), noAction);
    assert.equal(anchor.clicks, 0);
  }
});

test('Runner retains stale document, stale element, hit-test and viewport checks', async () => {
  const tab = fixture('https://example.com/');
  const anchor = tab.anchor({ href: 'https://example.org/', 'aria-label': 'Link' });
  const run = automation([tab]);
  const { tabs: [{ tabId, url }] } = await run('list');
  const first = await run('inspect', { tabId });
  const second = await run('inspect', { tabId });
  assert.equal(second.documentId, first.documentId);
  const fields = { tabId, documentId: second.documentId, elementId: second.elements[0].id };
  await assert.rejects(run('click', { ...fields, elementId: first.elements[0].id }), /Element reference is stale/);
  await assert.rejects(run('click', fields), noAction); // Center is occluded.
  tab.pointAt(anchor);
  const box = anchor.box;
  anchor.box = { ...box, left: 101, right: 121 };
  await assert.rejects(run('click', fields), noAction);
  anchor.box = box;
  anchor.attrs.href = 'https://example.net/';
  await assert.rejects(run('click', fields), noAction);
  anchor.attrs.href = 'https://example.org/';
  tab.replaceDocument();
  await assert.rejects(run('click', fields), noAction); // Replaced DOM even if the URL and events haven't changed.
  tab.navigateTo(url); // Same-URL navigation also invalidates the document ID.
  await assert.rejects(run('click', fields), staleDocument);
  assert.equal(anchor.clicks, 0);
  assert.equal(tab.disposals, 2);
});

test('Runner lists start pages but never opens their isolated realms; navigate uses bounded goto and follows redirects', async () => {
  const starts = ['about:blank', 'chrome://newtab/', 'chrome://new-tab-page/'];
  const fixtures = [...starts, 'chrome://settings/', 'chrome-untrusted://new-tab-page/', 'file:///local',
    'https://example.org:65536/', 'https://secret@example.org/'].map(fixture);
  const run = automation(fixtures);
  const { tabs } = await run('list');
  assert.deepEqual(tabs.map(({ url }) => url), starts);
  for (const [index, { tabId }] of tabs.entries()) {
    const tab = fixtures[index];
    await assert.rejects(run('inspect', { tabId }), AutomationError);
    const destination = 'http://example.com:80/from-start';
    tab.page.redirect = 'https://example.org/final';
    assert.deepEqual(await run('navigate', { tabId, url: destination }), { tabId, url: tab.page.redirect });
    assert.deepEqual(tab.navigations, [{ destination, options: { waitUntil: 'domcontentloaded', timeout: 10_000 } }]);
    assert.equal(tab.realmAccesses, 0);
    assert.equal((await run('inspect', { tabId })).url, tab.page.redirect);
  }
  const { tabId } = tabs[0];
  const old = await run('inspect', { tabId });
  assert.deepEqual(await run('navigate', { tabId, url: 'https://example.net/next' }), { tabId, url: old.url });
  await assert.rejects(run('scroll', { tabId, documentId: old.documentId, deltaX: 0, deltaY: 1 }), staleDocument);
  const { realmAccesses } = fixtures[0];
  fixtures[0].page.redirect = 'chrome://settings/';
  await assert.rejects(run('navigate', { tabId, url: 'https://example.net/next' }), /^Error: Tab is no longer on a supported webpage$/);
  await assert.rejects(run('navigate', { tabId, url: 'https://example.net/next' }), AutomationError);
  assert.equal(fixtures[0].realmAccesses, realmAccesses);
});

test('Runner wire validation requires flat requests and HTTP(S) destinations without credentials', async () => {
  const tab = fixture('https://example.com/');
  const run = automation([tab]);
  const { tabs: [{ tabId }] } = await run('list');
  const url = 'https://example.org:443/';
  await assert.rejects(run('list', { origin: tab.page.url() }), /Invalid automation request/);
  await assert.rejects(run('navigate', { tabId, url, documentId: tabId }), /Invalid automation request/);
  for (const bad of ['about:blank', 'chrome://newtab/', 'chrome://new-tab-page/', 'file:///local', 'data:text/plain,test',
    'https://example.org:65536/', 'https://user:pass@example.org/', 'https://example.org/a b']) {
    await assert.rejects(run('navigate', { tabId, url: bad }), /Invalid automation request/);
  }
  assert.equal(tab.navigations.length, 0);
  assert.deepEqual(await run('navigate', { tabId, url }), { tabId, url: 'https://example.org/' });
});

test('Runner navigates to, lists, and inspects local HTTP(S) pages on custom ports', async () => {
  const tab = fixture('about:blank');
  const run = automation([tab]);
  const { tabs: [{ tabId }] } = await run('list');
  for (const url of ['http://192.168.31.1:8080/', 'http://localhost:3000/', 'https://[::1]:8443/']) {
    assert.deepEqual(await run('navigate', { tabId, url }), { tabId, url });
    assert.deepEqual(await run('list'), { tabs: [{ tabId, url }] });
    const snapshot = await run('inspect', { tabId });
    assert.equal(snapshot.url, url);
    assert.equal(snapshot.tabId, tabId);
    assert.ok(snapshot.documentId);
  }
});

test('Runner can target an observed tab after it falls outside either list output cap', async () => {
  for (const prefix of ['https://example.com/', `https://example.com/${'x'.repeat(2000)}`]) {
    const target = fixture('https://example.org/');
    const fixtures = [target];
    const run = automation(fixtures);
    const { tabs: [{ tabId }] } = await run('list');
    fixtures.unshift(...Array.from({ length: 32 }, (_, i) => fixture(`${prefix}${i}`)));
    const { tabs } = await run('list');
    assert.equal(tabs.length, prefix.length > 1000 ? 11 : 32);
    assert.ok(!tabs.some(tab => tab.tabId === tabId));
    assert.ok(JSON.stringify(tabs).length <= 24_001);
    assert.equal((await run('inspect', { tabId })).url, target.page.url());
    assert.equal((await run('navigate', { tabId, url: 'https://example.net/' })).url, 'https://example.net/');
  }
});
