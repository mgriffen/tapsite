'use strict';
// wow-friend/lan-filter: the LAN-guard forward proxy. Every tapsite browser is launched through it (see
// browserLaunchOptions), and wow-friend's launcher runs it standalone for Claude Code's WebFetch.
//
// It resolves each destination itself (IPv4 only), refuses loopback, private, link-local, CGNAT/tailnet and other
// non-public ranges (lan-rules.js), local names, and Matt's own public IP, and connects only to the address it
// vetted, so redirects (each hop is a new request), WebSockets (CONNECT), service workers and DNS rebinding are
// all covered. Plain-HTTP keep-alive sockets can carry requests to different hosts, so every request is vetted.
// A refusal is a 502 whose body avoids the words tapsite's anti-bot check looks for, so it never escalates.
//
// Standalone: node lan-proxy.js --token <t> [--cache <public-ip file>] [--log <file>]
//   binds 127.0.0.1:0, prints "LANPROXY READY <t> <port>", logs host, port and decision only, and exits when its
//   parent process goes away or its stdin closes.
const http = require('http');
const https = require('https');
const net = require('net');
const dns = require('dns');
const fs = require('fs');
const path = require('path');
const { isBlockedAddress, normalizeHost, nameReason } = require('./lan-rules');

const REFUSAL_STATUS = 502;
const REFUSAL_BODY = 'Refused by the LAN guard: that destination is not a public internet address.\n';
const IP_SERVICES = ['https://api.ipify.org', 'https://ipv4.icanhazip.com'];
const REFRESH_MS = 3_600_000;
const RETRY_MS = 300_000;
const CACHE_MAX_AGE_MS = 24 * 3_600_000;
const LOOKUP_TIMEOUT_MS = 5_000;
const WEBRTC_FLAGS = ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp'];

function systemLookup4(host) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), LOOKUP_TIMEOUT_MS);
    dns.lookup(host, { all: true, family: 4 }, (err, list) => {
      clearTimeout(timer);
      if (err) reject(err); else resolve(list.map(e => e.address));
    });
  });
}

function getText(url) {
  return new Promise((resolve) => {
    const req = https.get(url, { family: 4, timeout: 8_000 }, (res) => {
      let body = '';
      res.on('data', (c) => { if (body.length < 100) body += c; });
      res.on('end', () => resolve(res.statusCode === 200 ? body.trim() : null));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

async function fetchPublicIp(services = IP_SERVICES, get = getText) {
  for (const url of services) {
    const text = await get(url);
    if (text && net.isIPv4(text)) return text;
  }
  return null;
}

// Keeps Matt's current public IPv4 address, so the proxy can refuse the router hairpin.
class PublicIpWatch {
  constructor({ cacheFile = null, fetch = fetchPublicIp, now = Date.now } = {}) {
    this.cacheFile = cacheFile;
    this._fetch = fetch;
    this._now = now;
    this.ip = null;
    this._timer = null;
  }

  async start() {
    const ip = await this._fetch();
    if (ip) {
      this.ip = ip;
      this._save();
    } else {
      const cached = this._load();
      if (!cached) throw new Error('cannot learn this machine\'s public IP (both lookups failed and no cache under 24 hours old)');
      this.ip = cached;
    }
    this._schedule(REFRESH_MS);
    return this.ip;
  }

  async refresh() {
    const ip = await this._fetch();
    if (ip) {
      this.ip = ip;
      this._save();
      this._schedule(REFRESH_MS);
    } else {
      this._schedule(RETRY_MS);
    }
  }

  stop() { clearTimeout(this._timer); }

  _schedule(ms) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.refresh(), ms);
    this._timer.unref();
  }

  _save() {
    if (!this.cacheFile) return;
    fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
    const tmp = `${this.cacheFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ip: this.ip, at: this._now() }), { mode: 0o600 });
    fs.renameSync(tmp, this.cacheFile);
  }

  _load() {
    if (!this.cacheFile) return null;
    try {
      const { ip, at } = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      return net.isIPv4(ip) && typeof at === 'number' && this._now() - at < CACHE_MAX_AGE_MS ? ip : null;
    } catch { return null; }
  }
}

// vet(hostname) -> { ok: true, address } or { ok: false, reason }.
function makeVet({ lookup = systemLookup4, ownIp = () => null } = {}) {
  return async function vet(hostname) {
    const host = normalizeHost(hostname);
    const own = ownIp();
    const refuse = (why) => ({ ok: false, reason: `${host}: ${why}` });
    if (net.isIP(host)) {
      if (!net.isIPv4(host)) return refuse('IPv6 destinations are not proxied');
      if (isBlockedAddress(host)) return refuse('local, private or tailnet address');
      if (own && host === own) return refuse('this machine\'s own public IP');
      return { ok: true, address: host };
    }
    const byName = nameReason(host);
    if (byName) return refuse(byName);
    let addrs;
    try { addrs = (await lookup(host)).filter(a => net.isIPv4(a)); } catch { return refuse('does not resolve'); }
    if (!addrs.length) return refuse('does not resolve to IPv4');
    const bad = addrs.find(a => isBlockedAddress(a) || (own && a === own));
    if (bad) return refuse(`resolves to ${bad === own ? 'this machine\'s own public IP' : bad}`);
    return { ok: true, address: addrs[0] };
  };
}

function splitHostPort(s, dflt) {
  const m = s.match(/^\[([^\]]+)\](?::(\d+))?$/) || s.match(/^([^:]+)(?::(\d+))?$/);
  return m ? [m[1], +(m[2] || dflt)] : [s, dflt];
}

function createLanProxy({ vet, log = () => {} }) {
  const server = http.createServer(async (req, res) => {
    let u;
    try { u = new URL(req.url); } catch { u = null; }
    if (!u || u.protocol !== 'http:') {
      res.writeHead(400, { 'content-type': 'text/plain' });
      return res.end('This is a forward proxy: send absolute http:// URLs, or CONNECT for anything else.\n');
    }
    const port = +(u.port || 80);
    const v = await vet(u.hostname);
    log('HTTP', u.hostname, port, v);
    if (!v.ok) {
      res.writeHead(REFUSAL_STATUS, { 'content-type': 'text/plain', connection: 'close' });
      return res.end(REFUSAL_BODY);
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const up = http.request({ host: v.address, port, method: req.method, path: u.pathname + u.search, headers, agent: false },
      (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    up.on('error', () => { if (!res.headersSent) res.writeHead(REFUSAL_STATUS, { 'content-type': 'text/plain' }); res.end(); });
    req.pipe(up);
  });

  server.on('connect', async (req, sock, head) => {
    sock.on('error', () => {});
    const [host, port] = splitHostPort(req.url, 443);
    const v = await vet(host);
    log('CONNECT', host, port, v);
    if (!v.ok) return sock.end(`HTTP/1.1 ${REFUSAL_STATUS} Refused\r\ncontent-length: 0\r\n\r\n`);
    const up = net.connect(port, v.address, () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) up.write(head);
      up.pipe(sock); sock.pipe(up);
    });
    up.on('error', () => sock.destroy());
    sock.on('close', () => up.destroy());
  });

  server.on('upgrade', async (req, sock, head) => {
    sock.on('error', () => {});
    let u;
    try { u = new URL(req.url); } catch { return sock.destroy(); }
    const port = +(u.port || 80);
    const v = await vet(u.hostname);
    log('UPGRADE', u.hostname, port, v);
    if (!v.ok) return sock.end(`HTTP/1.1 ${REFUSAL_STATUS} Refused\r\ncontent-length: 0\r\n\r\n`);
    const up = net.connect(port, v.address, () => {
      const lines = Object.entries(req.headers).filter(([k]) => !k.startsWith('proxy-')).map(([k, x]) => `${k}: ${x}`);
      up.write(`${req.method} ${u.pathname}${u.search} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) up.write(head);
      up.pipe(sock); sock.pipe(up);
    });
    up.on('error', () => sock.destroy());
    sock.on('close', () => up.destroy());
  });

  return {
    server,
    listen(port = 0) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve({ port: server.address().port }));
      });
    },
    close() { return new Promise(r => server.close(() => r())); },
  };
}

// --- in-process proxy for tapsite's browsers ------------------------------------------------------------------
let shared = null;

function ensureLanProxy() {
  if (!shared) {
    shared = (async () => {
      const config = require('./config');
      if (config.PROXY_LIST.length) {
        throw new Error('TAPSITE_PROXIES is set: this build routes every browser through its LAN guard and refuses upstream proxies');
      }
      const watch = new PublicIpWatch({ cacheFile: process.env.TAPSITE_PUBLIC_IP_CACHE || null });
      await watch.start();
      const proxy = createLanProxy({ vet: makeVet({ ownIp: () => watch.ip }) });
      const { port } = await proxy.listen(0);
      return { port, proxy, watch };
    })();
    shared.catch(() => { shared = null; });
  }
  return shared;
}

// For tests: use this proxy ({ port }) instead of starting one.
function _useLanProxy(p) { shared = Promise.resolve(p); }
function _resetLanProxy() { shared = null; }

// Every tapsite browser launch goes through this: the LAN-guard proxy (no loopback bypass) and no direct UDP WebRTC.
// It throws if the proxy can't start, so a browser is never launched without it.
async function browserLaunchOptions(base = {}) {
  const { port } = await ensureLanProxy();
  return {
    ...base,
    proxy: { server: `http://127.0.0.1:${port}`, bypass: '<-loopback>' },
    args: [...(base.args || []), ...WEBRTC_FLAGS],
  };
}

module.exports = {
  createLanProxy, makeVet, PublicIpWatch, fetchPublicIp, browserLaunchOptions, ensureLanProxy, _useLanProxy, _resetLanProxy,
  REFUSAL_STATUS, REFUSAL_BODY, WEBRTC_FLAGS,
};

// --- standalone, for wow-friend's launcher --------------------------------------------------------------------
if (require.main === module) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
  const token = arg('--token');
  const logFile = arg('--log');
  if (!token) { console.error('lan-proxy: --token is required'); process.exit(2); }
  const write = (line) => { if (logFile) fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`); };
  const log = (kind, host, port, v) => write(`${kind} ${host}:${port} ${v.ok ? 'ALLOW' : `REFUSE ${v.reason}`}`);
  (async () => {
    if (logFile) fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const watch = new PublicIpWatch({ cacheFile: arg('--cache') });
    await watch.start();
    const proxy = createLanProxy({ vet: makeVet({ ownIp: () => watch.ip }), log });
    const { port } = await proxy.listen(0);
    write(`START port ${port}`);
    const parent = process.ppid;
    const bye = (why) => { write(`EXIT ${why}`); process.exit(0); };
    setInterval(() => {
      if (process.ppid !== parent) bye('parent gone');
      try { process.kill(parent, 0); } catch { bye('parent gone'); }
    }, 1000);
    process.stdin.on('end', () => bye('stdin closed'));
    process.stdin.on('close', () => bye('stdin closed'));
    process.stdin.resume();
    process.stdout.write(`LANPROXY READY ${token} ${port}\n`);
  })().catch((e) => { console.error(`lan-proxy: ${e.message}`); write(`FAIL ${e.message}`); process.exit(1); });
}
