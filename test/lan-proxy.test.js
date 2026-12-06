import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'module';
import http from 'http';
import net from 'net';
import dgram from 'dgram';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../src/stealth-setup.js', () => ({
  chromium: { use: vi.fn(), launch: vi.fn(), launchPersistentContext: vi.fn() },
}));

const require = createRequire(import.meta.url);
const lp = require('../src/lan-proxy.js');
const { createLanProxy, makeVet, PublicIpWatch, fetchPublicIp, browserLaunchOptions, REFUSAL_STATUS, REFUSAL_BODY, WEBRTC_FLAGS } = lp;
const { urlBlockReason, _clearCache, installLanFilter } = require('../src/lan-filter.js');
const { isBlocked } = require('../src/anti-bot.js');
const config = require('../src/config.js');

const CASES = JSON.parse(fs.readFileSync(path.resolve('test/lan-rules-cases.json'), 'utf8')).cases;
const table = (t = {}) => async (h) => { if (!(h in t)) throw new Error('nx'); return t[h]; };

describe('shared rule cases (test/lan-rules-cases.json)', () => {
  beforeEach(() => _clearCache());
  it.each(CASES.map(c => [c.url, c]))('lan-filter: %s', async (url, c) => {
    expect(!!(await urlBlockReason(url, table(c.dns)))).toBe(c.blocked);
  });
  it.each(CASES.map(c => [c.url, c]))('lan-proxy: %s', async (url, c) => {
    const vet = makeVet({ lookup: table(c.dns) });
    expect((await vet(new URL(url).hostname)).ok).toBe(!c.blocked);
  });
});

describe('vet', () => {
  it('refuses IPv6 destinations, even public ones (outbound is IPv4-only)', async () => {
    expect((await makeVet()('[2606:4700::1]')).ok).toBe(false);
  });

  it('uses only the IPv4 answers of a name', async () => {
    const v = await makeVet({ lookup: async () => ['2606:4700::1', '93.184.215.14'] })('dual.example.com');
    expect(v).toEqual({ ok: true, address: '93.184.215.14' });
  });

  it('refuses the machine\'s own public IP, as a literal and as a name that resolves to it', async () => {
    const vet = makeVet({ ownIp: () => '203.0.113.9', lookup: table({ 'home.example.com': ['203.0.113.9'] }) });
    expect((await vet('203.0.113.9')).ok).toBe(false);
    expect((await vet('home.example.com')).reason).toMatch(/own public IP/);
    expect((await makeVet({ ownIp: () => null })('203.0.113.9')).ok).toBe(true);
  });
});

// --- proxy against local servers ------------------------------------------------------------------------------
let target, targetPort;
const targetHits = [];
beforeAll(async () => {
  target = http.createServer((req, res) => { targetHits.push(req.url); res.end('target'); });
  target.on('upgrade', (req, sock) => { targetHits.push(req.url); sock.end('HTTP/1.1 101 Switching Protocols\r\n\r\n'); });
  await new Promise(r => target.listen(0, '127.0.0.1', r));
  targetPort = target.address().port;
});
afterAll(() => target.close());

// Real rules, except allowed.test, which maps to the local target (a positive control for every refusal).
function controlVet() {
  const real = makeVet({ lookup: table({}) });
  return async (host) => (host === 'allowed.test' ? { ok: true, address: '127.0.0.1' } : real(host));
}

async function startProxy(vet = controlVet()) {
  const log = [];
  const p = createLanProxy({ vet, log: (kind, host, port, v) => log.push(`${kind} ${host}:${port} ${v.ok ? 'ALLOW' : 'REFUSE'}`) });
  const { port } = await p.listen(0);
  return { p, port, log };
}

function viaProxy(proxyPort, opts) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, ...opts }, (res) => {
      let body = ''; res.on('data', c => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('connect', (res, sock) => { sock.destroy(); resolve({ status: res.statusCode, body: '' }); });
    req.on('upgrade', (res, sock) => { sock.destroy(); resolve({ status: res.statusCode, body: '' }); });
    req.on('error', reject);
    req.end();
  });
}

describe('lan-proxy refuses local destinations and passes allowed ones', () => {
  it('plain HTTP', async () => {
    const { p, port } = await startProxy();
    targetHits.length = 0;
    const no = await viaProxy(port, { path: `http://127.0.0.1:${targetPort}/http-refused` });
    expect(no.status).toBe(REFUSAL_STATUS);
    const yes = await viaProxy(port, { path: `http://allowed.test:${targetPort}/http-allowed` });
    expect(yes.body).toBe('target');
    expect(targetHits).toEqual(['/http-allowed']);
    await p.close();
  });

  it('CONNECT', async () => {
    const { p, port } = await startProxy();
    expect((await viaProxy(port, { method: 'CONNECT', path: `127.0.0.1:${targetPort}` })).status).toBe(REFUSAL_STATUS);
    expect((await viaProxy(port, { method: 'CONNECT', path: `allowed.test:${targetPort}` })).status).toBe(200);
    await p.close();
  });

  it('WebSocket upgrade through the plain proxy', async () => {
    const { p, port } = await startProxy();
    targetHits.length = 0;
    const up = (host, tag) => new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1');
      let data = '';
      sock.on('data', (c) => { data += c; if (data.includes('\r\n\r\n')) { sock.destroy(); resolve(+data.split(' ')[1]); } });
      sock.on('close', () => resolve(+data.split(' ')[1]));
      sock.write(`GET http://${host}:${targetPort}/${tag} HTTP/1.1\r\nhost: ${host}\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n`);
    });
    expect(await up('127.0.0.1', 'ws-refused')).toBe(REFUSAL_STATUS);
    expect(await up('allowed.test', 'ws-allowed')).toBe(101);
    expect(targetHits).toEqual(['/ws-allowed']);
    await p.close();
  });

  it('vets each request on one keep-alive socket, not just the first', async () => {
    const { p, port } = await startProxy();
    targetHits.length = 0;
    const sock = net.connect(port, '127.0.0.1');
    let data = '';
    sock.on('data', c => { data += c; });
    const req = (host, tag) => `GET http://${host}:${targetPort}/${tag} HTTP/1.1\r\nhost: ${host}:${targetPort}\r\nconnection: keep-alive\r\n\r\n`;
    sock.write(req('allowed.test', 'first'));
    await new Promise(r => setTimeout(r, 300));
    sock.write(req('127.0.0.1', 'second'));
    await new Promise(r => setTimeout(r, 300));
    sock.destroy();
    expect(data).toMatch(/^HTTP\/1\.1 200/);
    expect(data).toContain(`HTTP/1.1 ${REFUSAL_STATUS}`);
    expect(targetHits).toEqual(['/first']);
    await p.close();
  });

  it('connects to the address it vetted, without resolving again (DNS rebinding)', async () => {
    const answers = [['93.184.215.14'], ['127.0.0.1']];
    const lookup = vi.fn(async () => answers.shift());
    const { p, port } = await startProxy(makeVet({ lookup }));
    const spy = vi.spyOn(net, 'connect').mockImplementation(() => {
      const fake = new net.Socket();
      setImmediate(() => fake.emit('error', new Error('test: no network')));
      return fake;
    });
    await viaProxy(port, { method: 'CONNECT', path: 'rebind.example.com:443' }).catch(() => {});
    const calls = spy.mock.calls.map(c => c.slice(0, 2));
    spy.mockRestore();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(calls).toContainEqual([443, '93.184.215.14']);
    await p.close();
  });
});

describe('PublicIpWatch', () => {
  const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lanproxy-')), 'public-ip');

  it('accepts only an IPv4 answer, trying the services in order', async () => {
    const answers = { a: '2001:db8::1', b: '<html>', c: '198.51.100.7' };
    expect(await fetchPublicIp(['a', 'b', 'c'], async (u) => answers[u])).toBe('198.51.100.7');
    expect(await fetchPublicIp(['a', 'b'], async (u) => answers[u])).toBeNull();
  });

  it('saves atomically and falls back to a cache under 24 hours old', async () => {
    const file = tmp();
    let now = 1_000_000;
    await new PublicIpWatch({ cacheFile: file, fetch: async () => '198.51.100.7', now: () => now }).start();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).ip).toBe('198.51.100.7');
    expect(fs.readdirSync(path.dirname(file))).toEqual(['public-ip']);
    now += 23 * 3_600_000;
    const w = new PublicIpWatch({ cacheFile: file, fetch: async () => null, now: () => now });
    expect(await w.start()).toBe('198.51.100.7');
    w.stop();
    now += 2 * 3_600_000;
    await expect(new PublicIpWatch({ cacheFile: file, fetch: async () => null, now: () => now }).start()).rejects.toThrow(/public IP/);
  });

  it('keeps the current value when an hourly lookup fails', async () => {
    let answer = '198.51.100.7';
    const w = new PublicIpWatch({ fetch: async () => answer });
    await w.start();
    answer = null;
    await w.refresh();
    expect(w.ip).toBe('198.51.100.7');
    w.stop();
  });
});

describe('every launch goes through the proxy', () => {
  it('no launch site in src/ bypasses browserLaunchOptions', () => {
    const offenders = [];
    for (const f of fs.readdirSync('src').filter(f => f.endsWith('.js') && f !== 'lan-proxy.js')) {
      const text = fs.readFileSync(path.join('src', f), 'utf8');
      for (const m of text.matchAll(/\.(launch|launchPersistentContext|launchServer|connectOverCDP|connect)\(([^\n]*)/g)) {
        if (/^(launch|launchPersistentContext)$/.test(m[1]) && /browserLaunchOptions\(/.test(m[2])) continue;
        if (m[1] === 'connect' && !/chromium|browserType/i.test(text.slice(Math.max(0, m.index - 40), m.index))) continue;
        offenders.push(`${f}: ${m[0].slice(0, 80)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('pool and tier-3 launches carry the proxy without a loopback bypass, and both WebRTC flags', async () => {
    const calls = [];
    const ctx = { route: vi.fn(), routeWebSocket: vi.fn(), addInitScript: vi.fn(), pages: () => [{}], newPage: vi.fn() };
    const browser = { newContext: vi.fn(async () => ctx), close: vi.fn() };
    const chromium = {
      launch: vi.fn(async (o) => { calls.push(o); return browser; }),
      launchPersistentContext: vi.fn(async (dir, o) => { calls.push(o); return ctx; }),
    };
    const { BrowserPool } = require('../src/browser-pool.js');
    await new BrowserPool({ chromium, poolSize: 1 }).init();
    const helpers = require('../src/helpers.js');
    helpers._setChromium(chromium);
    await helpers.launchTier3Browser();
    helpers._setChromium(null);
    expect(calls).toHaveLength(3);
    for (const o of calls) {
      expect(o.proxy.server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(o.proxy.bypass).toBe('<-loopback>');
      expect(o.args).toEqual(expect.arrayContaining(WEBRTC_FLAGS));
    }
  });

  it('refuses to start when TAPSITE_PROXIES is set, and then no browser is launched', async () => {
    const saved = await lp.ensureLanProxy();
    lp._resetLanProxy();
    config.PROXY_LIST.push({ url: 'http://upstream.example:8080' });
    const chromium = { launch: vi.fn(), launchPersistentContext: vi.fn() };
    try {
      await expect(browserLaunchOptions({})).rejects.toThrow(/TAPSITE_PROXIES/);
      const { BrowserPool } = require('../src/browser-pool.js');
      await expect(new BrowserPool({ chromium, poolSize: 1 }).init()).rejects.toThrow(/TAPSITE_PROXIES/);
      expect(chromium.launch).not.toHaveBeenCalled();
    } finally {
      config.PROXY_LIST.length = 0;
      lp._useLanProxy(saved);
    }
  });
});

// --- real browser ---------------------------------------------------------------------------------------------
describe('real browser', () => {
  let chromium, udp, udpPackets = 0, redirector, redirPort;
  const fixture = 'file://' + path.resolve('test/fixtures/content.html');

  beforeAll(async () => {
    ({ chromium } = require('playwright'));
    udp = dgram.createSocket('udp4');
    udp.on('message', () => { udpPackets++; });
    await new Promise(r => udp.bind(0, '127.0.0.1', r));
    redirector = http.createServer((req, res) => {
      targetHits.push('redirector' + req.url);
      res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/after-redirect${req.url}` }); res.end();
    });
    await new Promise(r => redirector.listen(0, '127.0.0.1', r));
    redirPort = redirector.address().port;
  });
  afterAll(() => { udp.close(); redirector.close(); });

  async function attempt({ proxied }) {
    const { p, port } = proxied ? await startProxy(async (host) => (host === 'redirector.test'
      ? { ok: true, address: '127.0.0.1' } : makeVet({ lookup: table({}) })(host))) : {};
    const browser = await chromium.launch(proxied
      ? { headless: true, proxy: { server: `http://127.0.0.1:${port}`, bypass: '<-loopback>' }, args: WEBRTC_FLAGS }
      : { headless: true, args: [`--host-resolver-rules=MAP redirector.test 127.0.0.1`] });
    const page = await browser.newPage();
    const tag = proxied ? 'proxied' : 'control';
    await page.goto(fixture);
    await page.evaluate(async ({ targetPort, redirPort, udpPort, tag }) => {
      new WebSocket(`ws://127.0.0.1:${targetPort}/ws-${tag}`);
      const pc = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${udpPort}` }] });
      pc.createDataChannel('x'); await pc.setLocalDescription(await pc.createOffer());
      const f = document.createElement('form'); f.method = 'POST'; f.action = `http://redirector.test:${redirPort}/post-${tag}`;
      document.body.appendChild(f); setTimeout(() => f.submit(), 300);
    }, { targetPort, redirPort, udpPort: udp.address().port, tag }).catch(() => {});
    await page.waitForTimeout(2500);
    await browser.close();
    if (p) await p.close();
    return tag;
  }

  it('control reaches loopback by WebSocket, a 307 redirect and STUN; proxied, only the redirector is reached', async () => {
    targetHits.length = 0;
    udpPackets = 0;
    await attempt({ proxied: false });
    expect(targetHits).toEqual(expect.arrayContaining(['/ws-control', 'redirector/post-control', '/after-redirect/post-control']));
    expect(udpPackets).toBeGreaterThan(0);

    targetHits.length = 0;
    udpPackets = 0;
    await attempt({ proxied: true });
    expect(targetHits).toContain('redirector/post-proxied');
    expect(targetHits.filter(h => !h.startsWith('redirector'))).toEqual([]);
    expect(udpPackets).toBe(0);
  }, 30000);

  it('refusal pages never look blocked to the anti-bot check', async () => {
    const { p, port } = await startProxy();
    const browser = await chromium.launch({ headless: true, proxy: { server: `http://127.0.0.1:${port}`, bypass: '<-loopback>' } });
    const page = await browser.newPage();
    const plain = await page.goto(`http://127.0.0.1:${targetPort}/x`);
    expect(plain.status()).toBe(REFUSAL_STATUS);
    expect(await page.evaluate(() => document.body.innerText)).toContain(REFUSAL_BODY.trim());
    expect(await isBlocked(page, plain.status())).toBe(false);
    await page.goto('https://10.0.0.1/').catch(() => {});
    await page.waitForTimeout(800);
    // Headless Chromium's error pages are empty; confirm isBlocked really read this page rather than failing quietly.
    expect(await page.evaluate(() => location.href)).toBe('chrome-error://chromewebdata/');
    expect(await isBlocked(page, 0)).toBe(false);
    await browser.close();
    await p.close();

    const b2 = await chromium.launch({ headless: true });
    const ctx = await b2.newContext();
    await installLanFilter(ctx);
    const pg = await ctx.newPage();
    await pg.goto('http://10.0.0.1/').catch(() => {});
    await pg.waitForTimeout(800);
    expect(await pg.evaluate(() => location.href)).toBe('chrome-error://chromewebdata/');
    expect(await isBlocked(pg, 0)).toBe(false);
    await b2.close();
  }, 30000);

  it('with the proxy killed, nothing reaches the network directly', async () => {
    const { p, port } = await startProxy();
    const browser = await chromium.launch({ headless: true, proxy: { server: `http://127.0.0.1:${port}`, bypass: '<-loopback>' }, args: WEBRTC_FLAGS });
    const page = await browser.newPage();
    p.server.closeAllConnections();
    await p.close();
    targetHits.length = 0;
    const r = await page.goto(`http://127.0.0.1:${targetPort}/after-kill`).then(() => 'loaded', e => e.message);
    const page2 = await browser.newPage();
    await page2.goto(fixture);
    await page2.evaluate((targetPort) => { new WebSocket(`ws://127.0.0.1:${targetPort}/ws-after-kill`); }, targetPort);
    await page2.waitForTimeout(1000);
    await browser.close();
    expect(r).toMatch(/ERR_PROXY_CONNECTION_FAILED/);
    expect(targetHits).toEqual([]);
  }, 30000);
});
