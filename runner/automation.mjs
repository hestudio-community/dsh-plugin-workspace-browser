import { randomUUID } from 'node:crypto';

const LIMIT_TABS = 32;
const LIMIT_URL = 2048;
const LIMIT_FILL = 500;
const TIMEOUT_NAVIGATION = 10_000;
const TIMEOUT_ERROR_COMMIT = 1000;
const LIMIT_SCREENSHOT = 4 * 1024 * 1024;
const KEYS = new Set(['Enter', 'Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Backspace', 'Delete', 'Space']);

export class AutomationError extends Error {}
const requestKeys = new Map([
  ['list', []],
  ['inspect', ['tabId']],
  ['navigate', ['tabId', 'url']],
  ['click', ['tabId', 'documentId', 'elementId']],
  ['fill', ['tabId', 'documentId', 'elementId', 'text']],
  ['scroll', ['tabId', 'documentId', 'deltaX', 'deltaY']],
  ['new_tab', ['url']],
  ['close_tab', ['tabId']],
  ['back', ['tabId']],
  ['forward', ['tabId']],
  ['reload', ['tabId']],
  ['press_key', ['tabId', 'documentId', 'key']],
  ['select', ['tabId', 'documentId', 'elementId', 'value']],
  ['check', ['tabId', 'documentId', 'elementId', 'checked']],
  ['screenshot', ['tabId']],
]);

function webUrl(value) {
  if (typeof value !== 'string' || value.length > LIMIT_URL || /[\\\x00-\x20\x7f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function startingUrl(url) {
  return url === 'about:blank' || url === 'chrome://newtab/' || url === 'chrome://new-tab-page/';
}

function validate(request) {
  const keys = requestKeys.get(request?.method);
  if (!keys || !Object.hasOwn(request, 'method') || Object.keys(request).length !== 1 + keys.length ||
      keys.some(key => !Object.hasOwn(request, key))) return false;
  for (const key of ['tabId', 'documentId', 'elementId']) {
    if (keys.includes(key) && (typeof request[key] !== 'string' || !/^[a-z0-9-]{36}$/.test(request[key]))) return false;
  }
  if (request.method === 'navigate' && !webUrl(request.url)) return false;
  if (request.method === 'new_tab' && request.url !== 'about:blank' && !webUrl(request.url)) return false;
  if (request.method === 'press_key' && !KEYS.has(request.key)) return false;
  if (request.method === 'select' && (typeof request.value !== 'string' || request.value.length > 160 || /[\x00-\x1f\x7f]/.test(request.value))) return false;
  if (request.method === 'check' && typeof request.checked !== 'boolean') return false;
  if (request.method === 'fill' && (typeof request.text !== 'string' || request.text.length > LIMIT_FILL || /[\x00-\x1f\x7f\u2028\u2029]/.test(request.text))) return false;
  if (request.method === 'scroll' && [request.deltaX, request.deltaY].some(delta => !Number.isInteger(delta) || Math.abs(delta) > 1200)) return false;
  return true;
}

// Evaluated only in Puppeteer's isolated realm in the top-level frame. No model
// code, selectors, page-installed JavaScript globals, or other frames are used.
function onPage(method, expectedUrl, snapshot, args) {
  if (location.href !== expectedUrl) return null;

  function visible(e) {
    if (!e.isConnected || e.ownerDocument !== document || e.closest('[inert], [hidden], [aria-hidden="true"]') ||
        !e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const box = e.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.left < innerWidth && box.top < innerHeight && box.right > 0 && box.bottom > 0;
  }

  function sensitive(e) {
    const metadata = `${e.autocomplete} ${e.name} ${e.id} ${e.getAttribute('aria-label') || ''}`;
    return /(?:password|passwd|passcode|pwd|secret|token|one-time-code|cc-|cardnumber|cvc|cvv)/i.test(metadata);
  }

  function field(e) {
    if (e instanceof HTMLTextAreaElement || e instanceof HTMLInputElement && /^(text|search|tel|email|url)$/.test(e.type)) {
      return !e.disabled && !e.readOnly && !sensitive(e);
    }
    return false;
  }

  function role(e) {
    let kind;
    if (field(e)) kind = 'textbox';
    else if (e instanceof HTMLSelectElement && !e.multiple) kind = 'combobox';
    else if (e instanceof HTMLAnchorElement && e.hasAttribute('href')) kind = 'link';
    else if (e instanceof HTMLButtonElement || e instanceof HTMLInputElement && /^(button|checkbox|radio|reset|submit)$/.test(e.type)) {
      kind = e instanceof HTMLInputElement && /^(checkbox|radio)$/.test(e.type) ? e.type : 'button';
    } else if (e instanceof HTMLElement && !e.isContentEditable && !e.matches('input,textarea,select,iframe,object,embed') && e.getAttribute('role') === 'button') {
      kind = 'button';
    }
    return kind && !e.matches(':disabled,[aria-disabled="true"]') && visible(e) ? kind : null;
  }

  function cleanText(value, max) {
    return value.slice(0, max).toWellFormed().replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function labelOf(e, kind) {
    const aria = cleanText(e.getAttribute('aria-label') || '', 160);
    if (aria) return aria;
    const labeled = e.labels?.length ? visibleText(e.labels[0], 160, 24) : '';
    return labeled || (kind === 'textbox' ? '' : visibleText(e, 160, 24));
  }

  function actionSemantics(e) {
    const anchor = e.closest('a[href]');
    const form = e.form;
    const baseTarget = document.querySelector('base[target]')?.target;
    const fields = [e.tagName, e.type, e.name, e.autocomplete, e.getAttribute('onclick'),
      anchor?.href, anchor?.target, anchor?.getAttribute('download'), baseTarget,
      e.getAttribute('formaction'), e.hasAttribute('formaction') ? e.formAction : undefined,
      e.getAttribute('formtarget'), e.getAttribute('formmethod'),
      form?.action, form?.target, form?.method, form?.enctype];
    // Never read control values or send these internal guards across the wire.
    if (fields.some(value => typeof value === 'string' && value.length > 4096)) return null;
    return JSON.stringify(fields);
  }

  function visibleText(root, limit, maxNodes) {
    if (!root) return '';
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let result = '';
    for (let i = 0, node; i < maxNodes && result.length < limit && (node = walker.nextNode()); i++) {
      const parent = node.parentElement;
      if (parent && !parent.isContentEditable && !parent.closest('input,textarea,select,option,script,style,noscript') && visible(parent)) {
        const text = cleanText(node.data, limit - result.length);
        if (text) result += (result ? ' ' : '') + text;
      }
    }
    return result.slice(0, limit);
  }

  if (method === 'snapshot') {
    const doc = document;
    const rows = [];
    const elements = [];
    const semantics = [];
    const text = visibleText(doc.body, 4096, 2500).toWellFormed();
    const placeholderId = '0'.repeat(36);
    let budget = 24_000 - JSON.stringify({ tabId: placeholderId, url: expectedUrl, documentId: placeholderId, text, elements: [] }).length;
    const walker = document.createTreeWalker(doc, NodeFilter.SHOW_ELEMENT);
    for (let i = 0, e; i < 12_000 && rows.length < 48 && (e = walker.nextNode()); i++) {
      const kind = role(e);
      if (kind) {
        const signature = actionSemantics(e);
        if (!signature) continue;
        const row = { role: kind, label: labelOf(e, kind) };
        if (kind === 'checkbox') row.checked = e.checked;
        if (kind === 'combobox') {
          row.options = Array.from({ length: Math.min(e.options.length, 32) }, (_, index) => e.options[index]).filter(option => option.value.length <= 160 && !/[\x00-\x1f\x7f]/.test(option.value))
            .map(option => ({ value: option.value, label: cleanText(option.label, 160), disabled: option.disabled || Boolean(option.closest('optgroup:disabled')), selected: option.selected }));
        }
        const cost = JSON.stringify({ id: placeholderId, ...row }).length + (rows.length ? 1 : 0);
        if (cost > budget) continue;
        budget -= cost;
        elements.push(e);
        rows.push(row);
        semantics.push(signature);
      }
    }
    return { doc, elements, rows, semantics, text };
  }

  if (snapshot?.doc !== document) return null;
  if (method === 'document') return true;
  if (method === 'scroll') {
    scrollBy({ left: args.deltaX, top: args.deltaY, behavior: 'instant' });
    return true;
  }

  function allowedDestination(href) {
    try {
      const url = new URL(href, document.baseURI);
      return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
    } catch {
      return false;
    }
  }

  function safeActivation(e) {
    const anchor = e.closest('a[href]');
    return !(anchor && (anchor.hasAttribute('download') || !allowedDestination(anchor.href))) &&
      !(e.form && e.type === 'submit' && !allowedDestination(e.hasAttribute('formaction') ? e.formAction : e.form.action));
  }

  if (method === 'press_key') {
    const focused = document.activeElement;
    if (!focused || !visible(focused)) return null;
    if (focused === document.body || focused === document.documentElement) {
      return !focused.isContentEditable && !['Enter', 'Space', 'Backspace', 'Delete'].includes(args.key);
    }
    const kind = role(focused);
    if (!kind || sensitive(focused) || focused.isContentEditable || focused instanceof HTMLInputElement && !field(focused) && !/^(button|checkbox|radio|reset|submit)$/.test(focused.type)) return null;
    if (['Enter', 'Space'].includes(args.key) && !safeActivation(focused)) return null;
    if (args.key === 'Enter' && focused.form) {
      if (!allowedDestination(focused.form.action)) return null;
      // Implicit submission can activate an associated submitter other than the focused control.
      const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
      for (let i = 0, control; (control = walker.nextNode()); i++) {
        if (i >= 12_000) return null;
        if (control.form === focused.form && /^(submit|image)$/.test(control.type) && !control.disabled &&
            !allowedDestination(control.hasAttribute('formaction') ? control.formAction : focused.form.action)) return null;
      }
    }
    return true;
  }

  const e = snapshot.elements[args.index];
  const expected = snapshot.rows[args.index];
  function actionable() {
    if (location.href !== expectedUrl || snapshot.doc !== document || !e || role(e) !== expected?.role ||
        labelOf(e, expected.role) !== expected.label || actionSemantics(e) !== snapshot.semantics[args.index]) return false;
    const box = e.getBoundingClientRect();
    const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2;
    const y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2;
    return e.contains(document.elementFromPoint(x, y));
  }
  if (!actionable()) return null;
  if ((method === 'fill' || method === 'click') && field(e)) {
    e.focus({ preventScroll: true });
    // Focus handlers run synchronously and can replace, obscure or repurpose the control.
    if (document.activeElement !== e || !actionable() || !field(e)) return null;
  }
  if (method === 'fill' && field(e)) {
    const prototype = e instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(e, args.text);
    e.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    return true;
  }
  if (method === 'select' && e instanceof HTMLSelectElement && !e.multiple) {
    const listed = expected.options?.some(option => option.value === args.value && !option.disabled);
    const options = Array.from(e.options).filter(option => option.value === args.value);
    if (!listed || options.length !== 1 || options[0].disabled || options[0].closest('optgroup:disabled')) return null;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(e, args.value);
    e.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  if (method === 'check' && e instanceof HTMLInputElement && e.type === 'checkbox') {
    if (e.checked !== args.checked) e.click();
    return e.checked === args.checked;
  }
  if (method === 'click' && !(e instanceof HTMLLabelElement)) {
    const anchor = e.closest('a[href]');
    // Guard declarative destinations only. Scripts, redirects and responses still follow Chromium and the broker's policies.
    if (anchor && (anchor.hasAttribute('download') || !allowedDestination(anchor.href))) return null;
    if (e.form && e.type === 'submit' && !allowedDestination(e.hasAttribute('formaction') ? e.formAction : e.form.action)) return null;
    e.click();
    return true;
  }
  return null;
}

export function createAutomation(browser) {
  const pageState = new WeakMap();
  const documents = new Map();

  function invalidate(tabId) {
    const state = documents.get(tabId);
    documents.delete(tabId);
    void state?.snapshot.dispose().catch(() => {});
  }

  function observe(page) {
    const previous = pageState.get(page);
    if (previous) return previous;
    const observed = { tabId: randomUUID(), revision: 0, safeUrl: webUrl(page.url()) ? page.url() : null };
    pageState.set(page, observed);
    const { tabId } = observed;
    const clear = () => invalidate(tabId);
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) {
        observed.revision++;
        const url = page.url();
        if (webUrl(url)) observed.safeUrl = url;
        else if (url !== 'chrome-error://chromewebdata/') observed.safeUrl = null;
        clear();
      }
    });
    page.once('close', clear);
    return observed;
  }

  async function inspect(tab, realm, signal) {
    const previous = documents.get(tab.tabId);
    let sameDocument = false;
    if (previous?.url === tab.url) {
      sameDocument = await realm.evaluate(onPage, 'document', tab.url, previous.snapshot, {}).catch(() => false);
    }
    signal.throwIfAborted();
    const snapshot = await realm.evaluateHandle(onPage, 'snapshot', tab.url, null, {});
    try {
      const observed = await realm.evaluate(value => value && ({ text: value.text, rows: value.rows }), snapshot);
      if (!observed || tab.page.url() !== tab.url || pageState.get(tab.page)?.revision !== tab.revision) return null;
      signal.throwIfAborted();
      const documentId = sameDocument ? previous.documentId : randomUUID();
      const elements = observed.rows.map(row => ({ id: randomUUID(), ...row }));
      if (previous) void previous.snapshot.dispose().catch(() => {});
      documents.delete(tab.tabId);
      if (documents.size >= LIMIT_TABS) {
        const [id, old] = documents.entries().next().value;
        documents.delete(id);
        void old.snapshot.dispose().catch(() => {});
      }
      documents.set(tab.tabId, { documentId, snapshot, elements, url: tab.url });
      return { tabId: tab.tabId, url: tab.url, documentId, text: observed.text, elements };
    } finally {
      if (documents.get(tab.tabId)?.snapshot !== snapshot) await snapshot.dispose().catch(() => {});
    }
  }

  function errorTab(page) {
    const state = pageState.get(page);
    return page.url() === 'chrome-error://chromewebdata/' && state?.safeUrl
      ? { tabId: state.tabId, url: state.safeUrl, status: 'navigation_error' } : null;
  }

  function actionResult(page, tabId, signal, allowBlank = false) {
    signal.throwIfAborted();
    const url = page.url();
    const failed = errorTab(page);
    if (failed) return failed;
    if (!webUrl(url) && !(allowBlank && url === 'about:blank')) throw new AutomationError('Tab is no longer on a supported webpage');
    return { tabId, url };
  }

  function waitForErrorCommit(page, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const finish = (failed, error) => {
        clearTimeout(timer);
        page.off('framenavigated', navigated);
        page.off('close', closed);
        signal.removeEventListener('abort', aborted);
        if (error !== undefined) reject(error);
        else resolve(failed);
      };
      const navigated = frame => {
        if (frame !== page.mainFrame()) return;
        if (errorTab(page)) finish(true);
        else if (!webUrl(page.url())) finish(false);
      };
      const closed = () => finish(false);
      const aborted = () => finish(false, signal.reason);
      const timer = setTimeout(() => finish(false), TIMEOUT_ERROR_COMMIT);
      page.on('framenavigated', navigated);
      page.once('close', closed);
      signal.addEventListener('abort', aborted, { once: true });
    });
  }

  async function navigate(page, url, signal) {
    // Record the safe attempted destination before goto can commit a browser error document.
    const state = observe(page);
    state.safeUrl = url;
    invalidate(state.tabId);
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT_NAVIGATION });
    } catch (error) {
      signal.throwIfAborted();
      // Chromium may report the network failure before committing its error document.
      // Wait on navigation events only for network errors; preserve timeouts and other failures.
      if (!errorTab(page) && (!/^net::ERR_[A-Z0-9_]+(?:\s|$)/.test(error?.message || '') ||
          !await waitForErrorCommit(page, signal))) throw error;
    }
    return actionResult(page, state.tabId, signal);
  }

  return async (request, signal) => {
    if (!validate(request)) throw new AutomationError('Invalid automation request');
    signal.throwIfAborted();
    const pages = await browser.defaultBrowserContext().pages();
    signal.throwIfAborted();
    if (request.method === 'list') {
      const listed = [];
      let budget = 24_000;
      for (const page of pages) {
        const url = page.url();
        const failed = errorTab(page);
        if (!webUrl(url) && !startingUrl(url) && !failed) continue;
        const { tabId } = observe(page);
        const row = failed || { tabId, url };
        budget -= JSON.stringify(row).length + 1;
        if (budget < 0) break;
        listed.push(row);
        if (listed.length === LIMIT_TABS) break;
      }
      return { tabs: listed };
    }
    if (request.method === 'new_tab') {
      const page = await browser.defaultBrowserContext().newPage();
      const { tabId } = observe(page);
      signal.throwIfAborted();
      if (request.url !== 'about:blank') return navigate(page, request.url, signal);
      return actionResult(page, tabId, signal, true);
    }
    const { method, tabId } = request;
    const page = pages.find(candidate => pageState.get(candidate)?.tabId === tabId);
    if (!page) throw new AutomationError('Tab is unavailable');
    const url = page.url();
    const tabMethods = ['close_tab', 'back', 'forward', 'reload', 'screenshot'];
    const recoverable = (method === 'navigate' || method === 'close_tab') && errorTab(page);
    if (!webUrl(url) && !((method === 'navigate' || tabMethods.includes(method)) && startingUrl(url)) && !recoverable) {
      throw new AutomationError('Tab is not on a supported webpage');
    }
    if (method === 'close_tab') {
      if (pages.length === 1) {
        await browser.defaultBrowserContext().newPage();
        signal.throwIfAborted();
      }
      invalidate(tabId);
      await page.close();
      signal.throwIfAborted();
      return { tabId, closed: true };
    }
    if (method === 'screenshot') {
      const bytes = await page.screenshot({ type: 'png', fullPage: false, captureBeyondViewport: false });
      signal.throwIfAborted();
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > LIMIT_SCREENSHOT) throw new AutomationError('Screenshot exceeds the size limit');
      return { ...actionResult(page, tabId, signal, true), image: { mimeType: 'image/png', data: Buffer.from(bytes).toString('base64') } };
    }
    if (method === 'back' || method === 'forward') {
      const session = await page.createCDPSession();
      let destination;
      try {
        signal.throwIfAborted();
        const history = await session.send('Page.getNavigationHistory');
        signal.throwIfAborted();
        destination = history.entries[history.currentIndex + (method === 'back' ? -1 : 1)];
      } finally {
        await session.detach();
      }
      signal.throwIfAborted();
      if (!destination) return { ...actionResult(page, tabId, signal, true), status: 'no_history' };
      if (!webUrl(destination.url) && destination.url !== 'about:blank') throw new AutomationError('History destination is not supported');
      invalidate(tabId);
      await page[method === 'back' ? 'goBack' : 'goForward']({ waitUntil: 'domcontentloaded', timeout: TIMEOUT_NAVIGATION });
      return { ...actionResult(page, tabId, signal, true), status: 'navigated' };
    }
    if (method === 'reload') {
      invalidate(tabId);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: TIMEOUT_NAVIGATION });
      return actionResult(page, tabId, signal, true);
    }
    if (method === 'navigate') return navigate(page, request.url, signal);
    const revision = pageState.get(page).revision;
    const realm = page.mainFrame().isolatedRealm();
    if (method === 'inspect') {
      const result = await inspect({ page, tabId, revision, url }, realm, signal);
      if (!result) throw new AutomationError('Tab changed during inspection');
      return result;
    }
    const state = documents.get(tabId);
    if (!state || state.documentId !== request.documentId || state.url !== url) throw new AutomationError('Document reference is stale');
    const args = { ...request };
    if (request.elementId) {
      args.index = state.elements.findIndex(({ id }) => id === request.elementId);
      if (args.index < 0) throw new AutomationError('Element reference is stale');
    }
    signal.throwIfAborted();
    const acted = await realm.evaluate(onPage, method, url, state.snapshot, args);
    signal.throwIfAborted();
    if (!acted) throw new AutomationError('Document or element no longer permits that action');
    if (method === 'press_key') {
      if (page.url() !== url || pageState.get(page).revision !== revision) throw new AutomationError('Document reference is stale');
      await page.keyboard.press(request.key);
    }
    return actionResult(page, tabId, signal);
  };
}
