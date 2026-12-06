// Every test file gets a local LAN-guard proxy with no public-IP lookup, so no test needs the network to start one.
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createLanProxy, makeVet, _useLanProxy } = require('../src/lan-proxy.js');

const proxy = createLanProxy({ vet: makeVet({ ownIp: () => null }) });
const { port } = await proxy.listen(0);
_useLanProxy({ port, proxy });
