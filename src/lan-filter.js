'use strict';
// wow-friend/lan-filter: stops pages in tapsite's browsers from reaching the local network. Every request and
// navigation (context.route) and every WebSocket (context.routeWebSocket) whose host is, or resolves to, a
// loopback, unspecified, private (RFC 1918), link-local, CGNAT/Tailscale (100.64/10), IPv6 ULA or IPv4-mapped
// address is aborted, as are localhost, *.ts.net and names without a dot. A name that doesn't resolve is aborted.
// Service-worker requests bypass context.route, so every context is also created with CONTEXT_OPTIONS.
// Residual: DNS rebinding between this lookup and the browser's own lookup is not stopped.
const dns = require('dns');
const net = require('net');

const CONTEXT_OPTIONS = { serviceWorkers: 'block' };
const CACHE_MS = 60_000;
const LOOKUP_TIMEOUT_MS = 5_000;

const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16],
  ['169.254.0.0', 16], ['100.64.0.0', 10]]) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fe80::', 10], ['fc00::', 7]]) blocked.addSubnet(a, p, 'ipv6');
// Kept apart: a BlockList also matches plain IPv4 addresses against an IPv4-mapped IPv6 rule.
const mapped = new net.BlockList();
mapped.addSubnet('::ffff:0:0', 96, 'ipv6');

function isBlockedAddress(addr) {
  const family = net.isIP(addr);
  if (!family) return true;
  if (family === 6 && mapped.check(addr, 'ipv6')) return true;
  return blocked.check(addr, family === 4 ? 'ipv4' : 'ipv6');
}

function systemLookup(host) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), LOOKUP_TIMEOUT_MS);
    dns.lookup(host, { all: true, verbatim: true }, (err, list) => {
      clearTimeout(timer);
      if (err) reject(err); else resolve(list.map(e => e.address));
    });
  });
}

const cache = new Map();

async function resolveCached(host, lookup) {
  const hit = cache.get(host);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.addrs;
  const addrs = lookup(host);
  cache.set(host, { at: Date.now(), addrs });
  addrs.catch(() => cache.delete(host));
  return addrs;
}

// Returns a refusal reason, or null when the host may be reached.
async function blockReason(hostname, lookup = systemLookup) {
  let host = String(hostname).toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (net.isIP(host)) return isBlockedAddress(host) ? `${host} is a local, private or tailnet address` : null;
  host = host.replace(/\.$/, '');
  if (!host.includes('.')) return `${host} has no dot`;
  if (host === 'localhost' || host.endsWith('.localhost')) return `${host} is localhost`;
  if (host === 'ts.net' || host.endsWith('.ts.net')) return `${host} is a tailnet name`;
  let addrs;
  try { addrs = await resolveCached(host, lookup); } catch { return `${host} does not resolve`; }
  if (!addrs.length) return `${host} does not resolve`;
  const bad = addrs.find(isBlockedAddress);
  return bad ? `${host} resolves to ${bad}` : null;
}

const NO_HOST_SCHEMES = new Set(['data:', 'blob:', 'about:']);

async function urlBlockReason(url, lookup) {
  let u;
  try { u = new URL(url); } catch { return 'unparseable URL'; }
  if (NO_HOST_SCHEMES.has(u.protocol)) return null;
  if (u.protocol === 'file:') return u.hostname === '' ? null : `file URL with host ${u.hostname}`;
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return `scheme ${u.protocol}`;
  return blockReason(u.hostname, lookup);
}

// Install on a context AFTER any other context.route handler: the newest route runs first, and this one hands
// allowed requests on with route.fallback().
async function installLanFilter(context, { lookup = systemLookup } = {}) {
  await context.route('**/*', async (route) => {
    const reason = await urlBlockReason(route.request().url(), lookup).catch(() => 'filter error');
    if (reason) return route.abort('blockedbyclient');
    return route.fallback();
  });
  await context.routeWebSocket(/.*/, async (ws) => {
    const reason = await urlBlockReason(ws.url(), lookup).catch(() => 'filter error');
    if (reason) return ws.close({ code: 1008, reason: 'blocked by lan-filter' });
    ws.connectToServer();
  });
}

function _clearCache() { cache.clear(); }

module.exports = { installLanFilter, urlBlockReason, blockReason, isBlockedAddress, CONTEXT_OPTIONS, _clearCache };
