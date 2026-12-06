'use strict';
// wow-friend/lan-filter: which hosts tapsite's browsers may reach. Shared by lan-filter.js (the context.route layer)
// and lan-proxy.js (the forward proxy). The same rules live in wow-friend's net_guard.js; all three run the shared
// case table test/lan-rules-cases.json.
const net = require('net');

const blocked = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16],
  ['100.64.0.0', 10], ['192.0.0.0', 24], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(a, p, 'ipv4');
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

// Normalizes a URL hostname: lower case, no IPv6 brackets, no trailing dot on names.
function normalizeHost(hostname) {
  let host = String(hostname).toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return net.isIP(host) ? host : host.replace(/\.$/, '');
}

// A refusal reason for a host name (not an address) that is local by name alone, or null.
function nameReason(host) {
  if (!host.includes('.')) return `${host} has no dot`;
  if (host === 'localhost' || host.endsWith('.localhost')) return `${host} is localhost`;
  if (host === 'ts.net' || host.endsWith('.ts.net')) return `${host} is a tailnet name`;
  return null;
}

module.exports = { isBlockedAddress, normalizeHost, nameReason };
