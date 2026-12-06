import { describe, it, expect, vi, beforeEach, afterAll, beforeAll } from 'vitest';
import { createRequire } from 'module';
import http from 'http';
import path from 'path';

vi.mock('../src/stealth-setup.js', () => ({
  chromium: { use: vi.fn(), launch: vi.fn(), launchPersistentContext: vi.fn() },
}));

const require = createRequire(import.meta.url);
const { installLanFilter, urlBlockReason, CONTEXT_OPTIONS, _clearCache } = require('../src/lan-filter.js');
const { BrowserPool } = require('../src/browser-pool.js');
const { newTier3Context } = require('../src/helpers.js');

const table = (t) => async (h) => { if (!(h in t) || t[h] === null) throw new Error('nx'); return t[h]; };

beforeEach(() => _clearCache());

describe('urlBlockReason', () => {
  it.each([
    'http://127.0.0.1/', 'http://127.9.9.9:8080/x', 'http://0.0.0.0/', 'http://10.1.2.3/', 'http://172.16.0.1/',
    'http://172.31.255.255/', 'http://192.168.1.1/', 'http://169.254.169.254/latest', 'http://100.64.0.1/',
    'http://100.127.255.255/', 'http://[::1]/', 'http://[::]/', 'http://[fe80::1]/', 'http://[fd12::1]/',
    'http://[::ffff:7f00:1]/', 'http://[::ffff:8.8.8.8]/', 'ws://192.168.1.10:8080/', 'wss://10.0.0.1/',
    'http://127.1/', 'http://0x7f.1/', 'http://0177.0.0.1/', 'http://2130706433/',
  ])('blocks the local address %s', async (url) => {
    expect(await urlBlockReason(url, table({}))).toMatch(/local, private or tailnet/);
  });

  it.each(['http://172.32.0.1/', 'http://100.128.0.1/', 'http://11.0.0.1/', 'https://[2606:4700::1]/',
    'wss://93.184.215.14/'])('allows the public address %s', async (url) => {
    expect(await urlBlockReason(url, table({}))).toBeNull();
  });

  it.each(['localhost', 'app.localhost', 'pc.tail1234.ts.net', 'nas', 'NAS.'])('blocks the local name %s', async (h) => {
    expect(await urlBlockReason(`http://${h}/`, table({ [h.toLowerCase().replace(/\.$/, '')]: ['93.184.215.14'] }))).not.toBeNull();
  });

  it('blocks a name that resolves to a private address, even alongside public ones', async () => {
    const lookup = table({ 'rebind.example.com': ['93.184.215.14', '192.168.1.5'] });
    expect(await urlBlockReason('https://rebind.example.com/', lookup)).toMatch(/resolves to 192\.168\.1\.5/);
  });

  it('allows a name that resolves only to public addresses', async () => {
    const lookup = table({ 'www.wowhead.com': ['93.184.215.14', '2606:4700::1'] });
    expect(await urlBlockReason('https://www.wowhead.com/forever/item=929', lookup)).toBeNull();
  });

  it.each([{}, { 'gone.example.com': [] }])('blocks a name that does not resolve (%o)', async (t) => {
    expect(await urlBlockReason('https://gone.example.com/', table(t))).toMatch(/does not resolve/);
  });

  it('caches lookups per host', async () => {
    const lookup = vi.fn(async () => ['93.184.215.14']);
    await urlBlockReason('https://a.example.com/1', lookup);
    await urlBlockReason('https://a.example.com/2', lookup);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('passes hostless schemes and blocks a file URL with a host or an unknown scheme', async () => {
    for (const url of ['data:text/html,x', 'blob:https://a.example.com/1', 'about:blank', 'file:///tmp/x.html']) {
      expect(await urlBlockReason(url, table({}))).toBeNull();
    }
    expect(await urlBlockReason('file://nas.local/share/x', table({}))).toMatch(/file URL with host/);
    expect(await urlBlockReason('ftp://93.184.215.14/', table({}))).toMatch(/scheme/);
  });
});

function mockContext() {
  const ctx = { route: vi.fn(), routeWebSocket: vi.fn(), addInitScript: vi.fn(), pages: () => [], newPage: vi.fn(async () => ({})) };
  return ctx;
}

describe('installLanFilter', () => {
  it('aborts blocked requests and hands allowed ones on with fallback', async () => {
    const ctx = mockContext();
    await installLanFilter(ctx, { lookup: table({ 'ok.example.com': ['93.184.215.14'] }) });
    const handler = ctx.route.mock.calls[0][1];
    for (const [url, aborted] of [['http://10.0.0.1/', true], ['https://ok.example.com/', false]]) {
      const route = { request: () => ({ url: () => url }), abort: vi.fn(), fallback: vi.fn(), continue: vi.fn() };
      await handler(route);
      expect(route.abort.mock.calls, url).toEqual(aborted ? [['addressunreachable']] : []);
      expect(route.fallback.mock.calls.length, url).toBe(aborted ? 0 : 1);
      expect(route.continue).not.toHaveBeenCalled();
    }
    expect(ctx.route.mock.calls[0][0]).toBe('**/*');
  });

  it('closes blocked WebSockets and connects allowed ones', async () => {
    const ctx = mockContext();
    await installLanFilter(ctx, { lookup: table({ 'ok.example.com': ['93.184.215.14'] }) });
    const handler = ctx.routeWebSocket.mock.calls[0][1];
    expect(ctx.routeWebSocket.mock.calls[0][0].test('ws://anything/')).toBe(true);
    for (const [url, closed] of [['ws://192.168.1.2/', true], ['wss://ok.example.com/', false]]) {
      const ws = { url: () => url, close: vi.fn(), connectToServer: vi.fn() };
      await handler(ws);
      expect(ws.close.mock.calls.length, url).toBe(closed ? 1 : 0);
      expect(ws.connectToServer.mock.calls.length, url).toBe(closed ? 0 : 1);
    }
  });
});

describe('every browser context gets the filter', () => {
  function pool() {
    const slots = [];
    const browser = { newContext: vi.fn(async () => { const c = mockContext(); slots.push(c); return c; }), close: vi.fn() };
    const primary = mockContext();
    const chromium = { launch: vi.fn(async () => browser), launchPersistentContext: vi.fn(async () => primary) };
    return { p: new BrowserPool({ chromium, poolSize: 2 }), browser, primary, chromium, slots };
  }

  it('the persistent context blocks service workers and runs the filter before the User-Agent route', async () => {
    const { p, primary, chromium } = pool();
    await p.init();
    expect(chromium.launchPersistentContext.mock.calls[0][1]).toMatchObject(CONTEXT_OPTIONS);
    expect(primary.route).toHaveBeenCalledTimes(2);
    // Playwright runs the newest route first, so the filter must be the last one registered.
    const newest = primary.route.mock.calls.at(-1)[1];
    const route = { request: () => ({ url: () => 'http://127.0.0.1/' }), abort: vi.fn(), fallback: vi.fn(), continue: vi.fn() };
    await newest(route);
    expect(route.abort).toHaveBeenCalled();
    expect(primary.routeWebSocket).toHaveBeenCalledTimes(1);
  });

  it('pool slot contexts, including replacements, block service workers and get the filter', async () => {
    const { p, browser, slots } = pool();
    await p.init();
    await p._replaceSlot(0);
    expect(browser.newContext).toHaveBeenCalledTimes(3);
    for (const call of browser.newContext.mock.calls) expect(call[0]).toMatchObject(CONTEXT_OPTIONS);
    for (const c of slots) {
      expect(c.route).toHaveBeenCalledTimes(1);
      expect(c.routeWebSocket).toHaveBeenCalledTimes(1);
    }
  });

  it('the tier-3 context blocks service workers and gets the filter', async () => {
    const ctx = mockContext();
    const browser = { newContext: vi.fn(async () => ctx) };
    await newTier3Context(browser);
    expect(browser.newContext.mock.calls[0][0]).toMatchObject(CONTEXT_OPTIONS);
    expect(ctx.route).toHaveBeenCalledTimes(1);
    expect(ctx.routeWebSocket).toHaveBeenCalledTimes(1);
  });
});

describe('real browser: navigation and WebSocket to a loopback listener', () => {
  let server, port, chromium, browser;
  const hits = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => { hits.push(req.url); res.end('ok'); });
    server.on('upgrade', (req, sock) => { hits.push(req.url); sock.destroy(); });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
    ({ chromium } = require('playwright'));
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => { await browser?.close(); server?.close(); });

  async function attempt(filtered, tag) {
    const context = await browser.newContext(filtered ? CONTEXT_OPTIONS : {});
    if (filtered) await installLanFilter(context);
    const page = await context.newPage();
    await page.goto('file://' + path.resolve('test/fixtures/content.html'));
    await page.evaluate(({ port, tag }) => {
      new WebSocket(`ws://127.0.0.1:${port}/ws-${tag}`);
      const f = document.createElement('form');
      f.method = 'POST'; f.action = `http://127.0.0.1:${port}/post-${tag}`;
      document.body.appendChild(f); setTimeout(() => f.submit(), 50);
    }, { port, tag });
    await page.waitForTimeout(1500);
    await context.close();
  }

  it('reaches the listener without the filter (control) and not with it', async () => {
    await attempt(false, 'control');
    expect(hits).toEqual(expect.arrayContaining(['/ws-control', '/post-control']));
    await attempt(true, 'filtered');
    expect(hits.filter(h => h.endsWith('-filtered'))).toEqual([]);
  }, 20000);
});
