'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const net = require('node:net');
const { createRequire } = require('node:module');
const { isTrustedBrowserRequest, safeCookieValue } = require('../app/server/request-security');
const { createLiteProxy } = require('../app/server/lite-proxy');
const { createTransportFetchHandler, encodeMetaFrame } = require('../app/server/transport-fetch');
const { configureWispPrivateNetwork, isNonPublicAddress, resolveTargetAddresses } = require('../app/server/network-policy');

const browserRequest = (headers = {}, encrypted = false) => ({
    headers: { host: 'nas.local:18920', ...headers }, socket: { encrypted }
});

test('management request origins: real origin allowed, foreign and opaque origins denied', () => {
    assert.equal(isTrustedBrowserRequest(browserRequest({ origin: 'http://nas.local:18920' })), true);
    for (const origin of ['null', 'https://evil.example', 'http://nas.local:18921', 'http://nas.local:18920.evil.test', 'garbage']) {
        assert.equal(isTrustedBrowserRequest(browserRequest({ origin })), false, origin);
    }
    assert.equal(isTrustedBrowserRequest(browserRequest({ 'sec-fetch-site': 'cross-site' })), false);
    assert.equal(isTrustedBrowserRequest(browserRequest({ 'sec-fetch-site': 'same-site' })), false);
    assert.equal(isTrustedBrowserRequest(browserRequest({ referer: 'http://evil.test/page' })), false);
    assert.equal(isTrustedBrowserRequest(browserRequest({ referer: 'http://nas.local:18920/' })), true);
});

test('reverse proxy respects preserved Host/protocol and ignores forged forwarded host', () => {
    assert.equal(isTrustedBrowserRequest(browserRequest({ host: 'aurora.example', 'x-forwarded-proto': 'https', origin: 'https://aurora.example' })), true);
    assert.equal(isTrustedBrowserRequest(browserRequest({ 'x-forwarded-host': 'evil.test', origin: 'http://evil.test' })), false);
    assert.equal(isTrustedBrowserRequest(browserRequest({ host: 'nas.local/evil' })), false);
});

test('private target classification rejects special IPv4/IPv6 ranges and mapped private IPv4', () => {
    for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.1.1', '100.64.0.1', '::', '::1', 'fc00::1', 'fd00::1', 'fe80::1', 'ff02::1', '::ffff:192.168.1.1', '2001:db8::1']) {
        assert.equal(isNonPublicAddress(address), true, address);
    }
    for (const address of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
        assert.equal(isNonPublicAddress(address), false, address);
    }
});

test('target DNS results are checked and the selected addresses are pinned for connection', async () => {
    await assert.rejects(
        resolveTargetAddresses('mixed.example', { lookup: async () => [
            { address: '93.184.216.34', family: 4 }, { address: '10.0.0.8', family: 4 }
        ] }),
        { code: 'PRIVATE_NETWORK_DISABLED' }
    );
    const resolved = await resolveTargetAddresses('public.example', {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }]
    });
    const pinned = await new Promise((resolve, reject) => resolved.lookup('public.example', { all: true }, (error, addresses) => error ? reject(error) : resolve(addresses)));
    assert.deepEqual(pinned, [{ address: '93.184.216.34', family: 4 }]);
    const explicitlyAllowed = await resolveTargetAddresses('router.local', {
        allowPrivateNetworkProxy: true,
        lookup: async () => [{ address: '192.168.1.1', family: 4 }]
    });
    assert.equal(explicitlyAllowed.addresses[0].address, '192.168.1.1');
});

test('Wisp private-network access follows explicit configuration and fails closed when unsupported', () => {
    const server = { options: { allow_private_ips: true } };
    configureWispPrivateNetwork(server, false);
    assert.equal(server.options.allow_private_ips, false);
    configureWispPrivateNetwork(server, true);
    assert.equal(server.options.allow_private_ips, true);
    assert.throws(() => configureWispPrivateNetwork({}, false), /不支持局域网目标访问策略/);
});

test('WebSocket origin is mandatory and malformed cookies fail closed without throwing', () => {
    assert.equal(isTrustedBrowserRequest(browserRequest(), { requireOrigin: true }), false);
    assert.equal(isTrustedBrowserRequest(browserRequest({ origin: 'http://nas.local:18920' }), { requireOrigin: true }), true);
    assert.equal(safeCookieValue('a=1; aurora_session=abc%20d', 'aurora_session'), 'abc d');
    assert.equal(safeCookieValue('aurora_session=%E0%A4%A', 'aurora_session'), '');
});

async function listen(server) {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    return `http://127.0.0.1:${server.address().port}`;
}
function close(server) {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
}
function request(url, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method, headers }, (res) => {
            const parts = [];
            res.on('data', c => parts.push(c));
            res.on('error', reject);
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() }));
        });
        req.on('error', reject);
        req.setTimeout(3000, () => req.destroy(new Error('test request timed out')));
        req.end(body);
    });
}

// Load the real request/upgrade handlers without listening on a public port,
// loading native proxy dependencies or creating system certificates.
function loadApp(t, auth = '', options = {}) {
    const fixture = fs.mkdtempSync(path.join(__dirname, '.security-test-'));
    t.after(() => {
        assert.equal(path.dirname(fixture), __dirname);
        fs.rmSync(fixture, { recursive: true, force: true });
    });
    if (options.prepare) options.prepare(fixture);
    const filename = path.resolve(__dirname, '../app/server/index.js');
    const nativeRequire = createRequire(filename);
    const fakeServer = { on() { return this; }, listen() { return this; } };
    const sandbox = {
        require(name) {
            if (name === 'http') return { ...http, createServer: () => fakeServer };
            if (name === './storage') return { ...nativeRequire(name), ...options.storage };
            if (name === './tls') return { createTlsManager: () => ({
                httpsStatus: { enabled: false, port: 0, mode: 'ca' }, initTlsMaterials: () => null,
                getCaCertDer: () => options.caDer || null,
                buildCaMobileConfig: () => '<plist>fixture certificate profile</plist>'
            }) };
            if (name.startsWith('@mercuryworkshop/')) throw new Error('optional engine omitted in handler tests');
            return nativeRequire(name);
        },
        process: { ...process, env: { ...process.env, ...(options.env || {}), DATA_DIR: fixture, HOST: '127.0.0.1', PORT: '0', HTTPS_PORT: '0', AUTH_TOKEN: auth, ALLOW_PRIVATE_NETWORK_PROXY: (options.env && options.env.ALLOW_PRIVATE_NETWORK_PROXY) || '' } },
        __dirname: path.dirname(filename), Buffer, URL, URLSearchParams, setTimeout, clearTimeout,
        console: { log() {}, error() {} }
    };
    const context = vm.createContext(sandbox);
    const handlers = vm.runInContext(fs.readFileSync(filename, 'utf8') + '\n;({requestHandler, upgradeHandler});', context, { filename });
    return { ...handlers, context, fixture };
}

test('API status reports private-network proxy policy and lite proxy blocks private targets by default', async t => {
    const app = loadApp(t, '', { env: { ALLOW_PRIVATE_NETWORK_PROXY: '0' } });
    const server = http.createServer(app.requestHandler);
    const origin = await listen(server);
    t.after(() => close(server));
    const status = await request(origin + '/api/status', { headers: { origin } });
    assert.equal(status.status, 200);
    assert.equal(JSON.parse(status.body).privateNetworkProxy, false);
    assert.equal(JSON.parse(status.body).privateNetworkProxyLocked, true);

    const settings = await request(origin + '/api/settings', { headers: { origin } });
    assert.equal(JSON.parse(settings.body).privateNetworkProxyLocked, true);
    const locked = await request(origin + '/api/settings', {
        method: 'PUT', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ allowPrivateNetworkProxy: true })
    });
    assert.equal(locked.status, 400);

    const upstream = http.createServer((_req, res) => res.end('must not be reached'));
    const target = await listen(upstream);
    t.after(() => close(upstream));
    const encoded = Buffer.from(target, 'utf8').toString('base64url');
    const blocked = await request(origin + '/lite-proxy/' + encoded);
    assert.equal(blocked.status, 403);
    assert.match(blocked.body, /局域网目标访问已关闭/);
});

test('explicit private-network proxy opt-in is reflected by the authenticated status endpoint', async t => {
    const app = loadApp(t, '', { env: { ALLOW_PRIVATE_NETWORK_PROXY: '1' } });
    const server = http.createServer(app.requestHandler);
    const origin = await listen(server);
    t.after(() => close(server));
    const status = await request(origin + '/api/status', { headers: { origin } });
    assert.equal(status.status, 200);
    assert.equal(JSON.parse(status.body).privateNetworkProxy, true);

    const upstream = http.createServer((_req, res) => res.end('private target allowed by explicit opt-in'));
    const target = await listen(upstream);
    t.after(() => close(upstream));
    const encoded = Buffer.from(target, 'utf8').toString('base64url');
    const proxied = await request(origin + '/lite-proxy/' + encoded);
    assert.equal(proxied.status, 200);
    assert.equal(proxied.body, 'private target allowed by explicit opt-in');
});

test('private-network proxy setting can be toggled live from the settings API', async t => {
    const app = loadApp(t);
    const server = http.createServer(app.requestHandler);
    const origin = await listen(server);
    t.after(() => close(server));
    const upstream = http.createServer((_req, res) => res.end('private page'));
    const target = await listen(upstream);
    t.after(() => close(upstream));
    const encoded = Buffer.from(target, 'utf8').toString('base64url');
    const blocked = await request(origin + '/lite-proxy/' + encoded);
    assert.equal(blocked.status, 403);

    const enabled = await request(origin + '/api/settings', {
        method: 'PUT', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ allowPrivateNetworkProxy: true })
    });
    assert.equal(enabled.status, 200);
    assert.equal(JSON.parse(enabled.body).allowPrivateNetworkProxy, true);
    const allowed = await request(origin + '/lite-proxy/' + encoded);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body, 'private page');

    const disabled = await request(origin + '/api/settings', {
        method: 'PUT', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ allowPrivateNetworkProxy: false })
    });
    assert.equal(disabled.status, 200);
    const deniedAgain = await request(origin + '/lite-proxy/' + encoded);
    assert.equal(deniedAgain.status, 403);
});

test('real API handler denies sandbox/foreign calls and accepts authenticated same-origin calls', async t => {
    const app = loadApp(t, 'fixture-pass');
    const server = http.createServer(app.requestHandler);
    const origin = await listen(server);
    t.after(() => close(server));
    for (const badOrigin of ['null', 'http://evil.test']) {
        const result = await request(origin + '/api/settings', { headers: { origin: badOrigin, 'x-aurora-token': 'fixture-pass' } });
        assert.equal(result.status, 403);
    }
    const anonymous = await request(origin + '/api/settings', { headers: { origin } });
    assert.equal(anonymous.status, 401);
    const result = await request(origin + '/api/settings', { headers: { origin, 'x-aurora-token': 'fixture-pass' } });
    assert.equal(result.status, 200);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.headers['referrer-policy'], 'no-referrer');
    assert.equal(Object.hasOwn(JSON.parse(result.body), 'authPassword'), false);
    const malformed = await request(origin + '/api/auth/status', { headers: { cookie: 'aurora_session=%E0%A4%A' } });
    assert.equal(malformed.status, 200);
    assert.equal(JSON.parse(malformed.body).authenticated, false);
});

test('failed settings persistence does not activate an unpersisted password', async t => {
    const app = loadApp(t, '', { storage: { writeJson() { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } } });
    const server = http.createServer(app.requestHandler);
    const origin = await listen(server);
    t.after(() => close(server));
    const settingsBefore = fs.readFileSync(path.join(app.fixture, 'settings.json'));
    const result = await request(origin + '/api/settings', {
        method: 'PUT', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ authPassword: 'uncommitted-password' })
    });
    assert.equal(result.status, 500);
    assert.equal(result.headers['set-cookie'], undefined);
    const auth = await request(origin + '/api/auth/status');
    assert.equal(JSON.parse(auth.body).authRequired, false);
    assert.deepEqual(fs.readFileSync(path.join(app.fixture, 'settings.json')), settingsBefore);
});

test('fresh startup creates no NAS download directory or records', t => {
    const app = loadApp(t);
    assert.equal(fs.existsSync(path.join(app.fixture, 'downloads')), false);
    assert.equal(fs.existsSync(path.join(app.fixture, 'downloads.json')), false);
    assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(app.fixture, 'settings.json'))), 'downloadDir'), false);
});

test('removed download and directory APIs return 404 even to an authenticated caller', async t => {
    const app = loadApp(t, 'fixture-pass');
    const server = http.createServer(app.requestHandler);
    const origin = await listen(server);
    t.after(() => close(server));
    const cases = [
        ['GET', '/api/downloads'], ['POST', '/api/downloads'], ['DELETE', '/api/downloads'],
        ['POST', '/api/downloads/old/cancel'], ['GET', '/api/downloads/old/file'],
        ['DELETE', '/api/downloads/old?deleteFile=1'], ['GET', '/api/fs/roots'],
        ['GET', '/api/fs/list?dir=/'], ['POST', '/api/fs/mkdir']
    ];
    for (const [method, route] of cases) {
        const result = await request(origin + route, {
            method, headers: { origin, 'x-aurora-token': 'fixture-pass', 'content-type': 'application/json' },
            body: method === 'POST' ? JSON.stringify({ url: 'http://127.0.0.1:1/unused', parent: app.fixture, name: 'unexpected' }) : undefined
        });
        assert.equal(result.status, 404, method + ' ' + route);
        assert.equal(JSON.parse(result.body).error, 'API route not found');
    }
    assert.equal(fs.existsSync(path.join(app.fixture, 'unexpected')), false);
    assert.equal(fs.existsSync(path.join(app.fixture, 'downloads')), false);
});

test('legacy download files and records are left untouched and removed settings never create a directory', async t => {
    for (const records of ['[{"id":"old","status":"downloading"}]', '{broken legacy records']) {
        let oldDir;
        const app = loadApp(t, 'fixture-pass', { prepare(fixture) {
            oldDir = path.join(fixture, 'downloads');
            fs.mkdirSync(oldDir);
            fs.writeFileSync(path.join(oldDir, 'saved.bin'), 'old completed file');
            fs.writeFileSync(path.join(oldDir, 'pending.bin.part'), 'old partial file');
            fs.writeFileSync(path.join(fixture, 'downloads.json'), records);
            fs.writeFileSync(path.join(fixture, 'settings.json'), JSON.stringify({ downloadDir: oldDir, theme: 'dark' }));
        } });
        const server = http.createServer(app.requestHandler);
        const origin = await listen(server);
        t.after(() => close(server));
        const headers = { origin, 'x-aurora-token': 'fixture-pass', 'content-type': 'application/json' };
        const before = await request(origin + '/api/settings', { headers });
        assert.equal(before.status, 200);
        assert.equal(Object.hasOwn(JSON.parse(before.body), 'downloadDir'), false);
        assert.equal(JSON.parse(before.body).theme, 'dark');
        const unwantedDir = path.join(app.fixture, 'must-not-be-created');
        const saved = await request(origin + '/api/settings', {
            method: 'PUT', headers, body: JSON.stringify({ downloadDir: unwantedDir, theme: 'light' })
        });
        assert.equal(saved.status, 200);
        assert.equal(Object.hasOwn(JSON.parse(saved.body), 'downloadDir'), false);
        assert.equal(JSON.parse(saved.body).theme, 'light');
        assert.equal(fs.existsSync(unwantedDir), false);
        assert.equal(fs.readFileSync(path.join(app.fixture, 'downloads.json'), 'utf8'), records);
        assert.equal(fs.readFileSync(path.join(oldDir, 'saved.bin'), 'utf8'), 'old completed file');
        assert.equal(fs.readFileSync(path.join(oldDir, 'pending.bin.part'), 'utf8'), 'old partial file');
        assert.deepEqual(fs.readdirSync(oldDir).sort(), ['pending.bin.part', 'saved.bin']);
        assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(path.join(app.fixture, 'settings.json'))), 'downloadDir'), false);
    }
});

test('certificate downloads remain available before authentication', async t => {
    const app = loadApp(t, 'fixture-pass', { caDer: Buffer.from('fixture certificate') });
    const server = http.createServer(app.requestHandler);
    const origin = await listen(server);
    t.after(() => close(server));
    const certificate = await request(origin + '/aurora-ca.crt');
    assert.equal(certificate.status, 200);
    assert.equal(certificate.body, 'fixture certificate');
    assert.match(certificate.headers['content-disposition'], /aurora-ca\.crt/);
    const profile = await request(origin + '/aurora-ca.mobileconfig');
    assert.equal(profile.status, 200);
    assert.match(profile.body, /fixture certificate profile/);
    assert.match(profile.headers['content-disposition'], /aurora-ca\.mobileconfig/);
    assert.equal((await request(origin + '/api/settings', { headers: { origin } })).status, 401);
});

test('real WebSocket handler checks origin before invoking Wisp transport', t => {
    const app = loadApp(t);
    vm.runInContext('var transportCalls = 0; wispRouteRequest = () => { transportCalls++; };', app.context);
    for (const origin of [undefined, 'null', 'http://evil.test']) {
        let destroyed = false;
        const req = browserRequest(origin === undefined ? {} : { origin });
        req.url = '/wisp/';
        app.upgradeHandler(req, { destroy() { destroyed = true; } }, Buffer.alloc(0));
        assert.equal(destroyed, true);
    }
    const req = browserRequest({ origin: 'http://nas.local:18920' });
    req.url = '/wisp/';
    app.upgradeHandler(req, { destroy() { assert.fail('valid socket destroyed'); } }, Buffer.alloc(0));
    assert.equal(vm.runInContext('transportCalls', app.context), 1);
});

async function withProxy(t, upstreamHandler, options = {}) {
    const upstream = http.createServer(upstreamHandler);
    const target = await listen(upstream);
    const handler = createLiteProxy({ tokenParam: ['_', 'aurora', '_token'].join(''), allowPrivateNetworkProxy: true, ...options });
    const proxy = http.createServer((req, res) => {
        const parsed = new URL(req.url, 'http://localhost');
        handler(req, res, parsed.pathname.slice(1), parsed.search);
    });
    const origin = await listen(proxy);
    t.after(async () => { await close(proxy); await close(upstream); });
    return { target, url: pathSuffix => `${origin}/${Buffer.from(target + pathSuffix).toString('base64url')}` };
}

test('lite proxy removes management secrets in both directions and applies sandbox even on direct visits', async t => {
    let received;
    const proxy = await withProxy(t, (req, res) => {
        received = req;
        res.writeHead(200, {
            'content-type': 'text/html', 'set-cookie': 'aurora_session=attacker',
            'clear-site-data': '"*"', 'service-worker-allowed': '/',
            'content-security-policy': "default-src *", 'cache-control': 'public'
        });
        res.end('<html><head><title>fixture</title></head><body><a href="/next">next</a></body></html>');
    });
    const result = await request(proxy.url('/') + '?_aurora_token=fixture-secret', { headers: {
        cookie: 'aurora_session=fixture-cookie', authorization: 'Bearer fixture', 'x-aurora-token': 'fixture-secret',
        referer: 'http://nas.local/?_aurora_token=fixture-secret', origin: 'http://nas.local',
        'x-forwarded-host': 'nas.local', 'x-trim-userid': '1234'
    } });
    assert.equal(result.status, 200);
    for (const header of ['cookie', 'authorization', 'x-aurora-token', 'referer', 'origin', 'x-forwarded-host', 'x-trim-userid']) {
        assert.equal(received.headers[header], undefined, header);
    }
    assert.equal(received.url, '/');
    for (const header of ['set-cookie', 'clear-site-data', 'service-worker-allowed']) assert.equal(result.headers[header], undefined);
    assert.equal(result.headers['content-security-policy'], 'sandbox allow-scripts allow-forms allow-downloads');
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.match(result.body, /\/lite-proxy\//);
});

test('lite redirect is rewritten, drained and rejects non-HTTP targets', async t => {
    const proxy = await withProxy(t, (req, res) => {
        res.writeHead(302, { location: req.url === '/bad' ? 'file:///etc/passwd' : '/next', 'content-length': '10' });
        res.end('0123456789');
    });
    const good = await request(proxy.url('/redirect'));
    assert.equal(good.status, 302);
    assert.match(good.headers.location, /^\/lite-proxy\//);
    assert.equal(good.headers['content-length'], undefined);
    assert.equal((await request(proxy.url('/bad'))).status, 502);
});

test('lite proxy bounds target DNS resolution time', async t => {
    const proxy = await withProxy(t, (_req, res) => res.end('must not be reached'), {
        dnsTimeoutMs: 20,
        resolveTarget: () => new Promise(() => {})
    });
    const result = await request(proxy.url('/'));
    assert.equal(result.status, 504);
    assert.match(result.body, /解析超时/);
});

test('lite buffering is bounded and upstream stalls have a terminal response', async t => {
    const proxy = await withProxy(t, (req, res) => {
        if (req.url === '/hang') return;
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('x'.repeat(512));
    }, { timeoutMs: 80, maxHtmlBytes: 128 });
    assert.equal((await request(proxy.url('/large'))).status, 502);
    assert.equal((await request(proxy.url('/hang'))).status, 504);
});

test('lite partial HTML fails cleanly and never renders a truncated document', async t => {
    const proxy = await withProxy(t, (req, res) => {
        res.writeHead(200, { 'content-type': 'text/html', 'content-length': '999' });
        res.write('<html>partial');
        setTimeout(() => res.destroy(), 10);
    });
    const result = await request(proxy.url('/'));
    assert.equal(result.status, 502);
    assert.doesNotMatch(result.body, /<html>partial/);
});

test('transport-fetch enforces private network SSRF guard and rejects malformed envelopes', async t => {
    const handler = createTransportFetchHandler({ allowPrivateNetworkProxy: false });
    const srv = http.createServer((req, res) => handler(req, res));
    const origin = await listen(srv);
    t.after(() => close(srv));

    const postEnvelope = (meta, body = '') => new Promise((resolve, reject) => {
        const frame = Buffer.concat([encodeMetaFrame(meta), Buffer.from(body, 'utf8')]);
        const req = http.request(`${origin}/api/transport-fetch`, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream', 'content-length': frame.length }
        }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end(frame);
    });

    const blocked = await postEnvelope({ url: 'http://127.0.0.1:80/', method: 'GET', headers: [] });
    assert.equal(blocked.status, 403);
    assert.equal(JSON.parse(blocked.buf.toString('utf8')).code, 'PRIVATE_NETWORK_DISABLED');

    const badProto = await postEnvelope({ url: 'file:///etc/passwd', method: 'GET', headers: [] });
    assert.equal(badProto.status, 400);
    assert.equal(JSON.parse(badProto.buf.toString('utf8')).code, 'UNSUPPORTED_PROTOCOL');
});

test('transport-fetch handles >24KB response headers, preserves multi-Set-Cookie/302, decompresses gzip, and forwards POST body', async t => {
    const zlib = require('node:zlib');
    let receivedPost = null;
    const upstream = http.createServer((req, res) => {
        if (req.url === '/large-headers') {
            const gz = zlib.gzipSync(Buffer.from('<h1>Gemini OK</h1>', 'utf8'));
            res.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                'content-encoding': 'gzip',
                'content-security-policy': "default-src 'self' " + 'https://a.example.com '.repeat(1200),
                'set-cookie': ['SID=one; Path=/', 'HSID=two; Path=/']
            });
            return res.end(gz);
        }
        if (req.url === '/redirect') {
            res.writeHead(302, { location: '/app', 'set-cookie': 'redir=1; Path=/' });
            return res.end('');
        }
        if (req.url === '/echo' && req.method === 'POST') {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                receivedPost = { body: Buffer.concat(chunks).toString('utf8'), ct: req.headers['content-type'], cl: req.headers['content-length'] };
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true, echoed: receivedPost.body }));
            });
            return;
        }
        res.writeHead(204);
        res.end();
    });
    const target = await listen(upstream);
    const handler = createTransportFetchHandler({ allowPrivateNetworkProxy: true });
    const srv = http.createServer((req, res) => handler(req, res));
    const origin = await listen(srv);
    t.after(async () => { await close(srv); await close(upstream); });

    const callFallback = (meta, body = '') => new Promise((resolve, reject) => {
        const frame = Buffer.concat([encodeMetaFrame(meta), Buffer.from(body, 'utf8')]);
        const req = http.request(`${origin}/api/transport-fetch`, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream', 'content-length': frame.length }
        }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const full = Buffer.concat(chunks);
                assert.equal(res.statusCode, 200);
                const metaLen = full.readUInt32BE(0);
                const respMeta = JSON.parse(full.subarray(4, 4 + metaLen).toString('utf8'));
                const respBody = full.subarray(4 + metaLen).toString('utf8');
                resolve({ meta: respMeta, body: respBody });
            });
        });
        req.on('error', reject);
        req.end(frame);
    });

    // 1) >24KB response headers + gzip decompression + multi Set-Cookie preserved
    const big = await callFallback({ url: `${target}/large-headers`, method: 'GET', headers: [] });
    assert.equal(big.meta.status, 200);
    assert.equal(big.body, '<h1>Gemini OK</h1>');
    const cookies = big.meta.headers.filter(([k]) => k.toLowerCase() === 'set-cookie').map(([, v]) => v);
    assert.deepEqual(cookies, ['SID=one; Path=/', 'HSID=two; Path=/']);
    const csp = big.meta.headers.find(([k]) => k.toLowerCase() === 'content-security-policy');
    assert.ok(csp && csp[1].length > 24000);
    assert.equal(big.meta.headers.some(([k]) => k.toLowerCase() === 'content-encoding'), false);

    // 2) Manual redirect (302 not auto-followed)
    const redir = await callFallback({ url: `${target}/redirect`, method: 'GET', headers: [] });
    assert.equal(redir.meta.status, 302);
    assert.equal(redir.meta.headers.find(([k]) => k.toLowerCase() === 'location')[1], '/app');

    // 3) POST body forwarded with exact Content-Length
    const echoed = await callFallback({
        url: `${target}/echo`,
        method: 'POST',
        headers: [['content-type', 'application/x-www-form-urlencoded']]
    }, 'a=1&b=2');
    assert.equal(echoed.meta.status, 200);
    assert.equal(receivedPost.body, 'a=1&b=2');
    assert.equal(receivedPost.cl, '7');
    assert.equal(JSON.parse(echoed.body).echoed, 'a=1&b=2');
});

// ---------------------------------------------------------------------------
// 上游代理（网络出口）
// ---------------------------------------------------------------------------

function freePort() {
    return new Promise((resolve) => {
        const probe = net.createServer();
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

test('upstream proxy opens a CONNECT tunnel, keeps private targets direct and fails closed', async t => {
    const { normalizeConfig, openTunnel, shouldBypass, toPublicJson } = require('../app/server/upstream-proxy');

    const target = net.createServer((socket) => {
        socket.once('data', () => {
            socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
        });
    });
    await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = target.address().port;

    const connects = [];
    const proxy = net.createServer((socket) => {
        let buffered = Buffer.alloc(0);
        const onData = (chunk) => {
            buffered = Buffer.concat([buffered, chunk]);
            const end = buffered.indexOf('\r\n\r\n');
            if (end === -1) return;
            socket.removeListener('data', onData);
            connects.push(buffered.subarray(0, end).toString('latin1').split('\r\n')[0]);
            socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            const rest = buffered.subarray(end + 4);
            const upstream = net.connect(targetPort, '127.0.0.1', () => {
                if (rest.length > 0) upstream.write(rest);
                upstream.pipe(socket);
                socket.pipe(upstream);
            });
            upstream.on('error', () => socket.destroy());
        };
        socket.on('data', onData);
        socket.on('error', () => {});
    });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = proxy.address().port;
    t.after(async () => {
        await new Promise((resolve) => proxy.close(resolve));
        await new Promise((resolve) => target.close(resolve));
    });

    const readAll = (socket) => new Promise((resolve) => {
        let out = '';
        socket.on('data', (chunk) => { out += chunk.toString('latin1'); });
        socket.on('end', () => resolve(out));
        socket.on('close', () => resolve(out));
    });

    // 1) 公网目标：默认（policy v2）把域名交给代理，代理可按域名规则分流，
    //    也不会出现「本地解析的 IP 在代理出口不可达」导致的 TLS 握手失败。
    const cfg = normalizeConfig({ enabled: true, mode: 'http', host: '127.0.0.1', port: proxyPort });
    assert.equal(cfg.targetForm, 'hostname');
    const tunnelled = await openTunnel('example.com', targetPort, '93.184.216.34', cfg);
    const bodyPromise = readAll(tunnelled);
    tunnelled.write('GET / HTTP/1.1\r\nHost: example.com\r\n\r\n');
    assert.match(await bodyPromise, /^HTTP\/1\.1 200 OK/);
    assert.equal(connects.length, 1);
    assert.equal(connects[0], `CONNECT example.com:${targetPort} HTTP/1.1`);

    // 1b) 只有显式 targetForm=ip 时才把已校验 IP 交给代理。
    const ipCfg = normalizeConfig({
        enabled: true, mode: 'http', host: '127.0.0.1', port: proxyPort,
        targetForm: 'ip', proxyPolicyVersion: 2
    });
    const byIp = await openTunnel('example.com', targetPort, '93.184.216.34', ipCfg);
    const ipBody = readAll(byIp);
    byIp.write('GET / HTTP/1.1\r\nHost: example.com\r\n\r\n');
    assert.match(await ipBody, /^HTTP\/1\.1 200 OK/);
    assert.equal(connects.at(-1), `CONNECT 93.184.216.34:${targetPort} HTTP/1.1`);

    // 2) 私有目标即使开了代理也直连，不进入隧道。
    const before = connects.length;
    const direct = await openTunnel('nas.lan', targetPort, '127.0.0.1', cfg);
    const directBody = readAll(direct);
    direct.write('GET / HTTP/1.1\r\nHost: nas.lan\r\n\r\n');
    assert.match(await directBody, /^HTTP\/1\.1 200 OK/);
    assert.equal(connects.length, before);

    // 3) 例外列表只影响域名/IP 判断，不改变私有目标策略。
    assert.equal(shouldBypass('nas.test', '93.184.216.34', { bypass: ['*.test'] }), true);
    assert.equal(shouldBypass('example.com', '93.184.216.34', { bypass: ['*.test'] }), false);
    assert.equal(shouldBypass('example.com', '10.1.1.1', { bypass: [] }), true);

    // 4) 代理不可达时报明确错误码，且默认不回退直连。
    const deadPort = await freePort();
    const deadCfg = normalizeConfig({ enabled: true, mode: 'http', host: '127.0.0.1', port: deadPort });
    await assert.rejects(
        openTunnel('example.com', 80, '93.184.216.34', deadCfg),
        (err) => err.code === 'PROXY_UNREACHABLE'
    );

    // 5) 对外序列化永不包含密码。
    const withSecret = normalizeConfig({
        enabled: true, host: '10.0.0.2', port: 3128, username: 'u', password: 'top-secret'
    });
    const published = JSON.stringify(toPublicJson(withSecret));
    assert.equal(published.includes('top-secret'), false);
    assert.equal(toPublicJson(withSecret).hasPassword, true);
});

test('lite proxy surfaces an upstream proxy failure instead of a generic error', async t => {
    const { normalizeConfig, createAgentSet, destroyAgentSet } = require('../app/server/upstream-proxy');
    // 固定用 1 号端口：普通用户无法 bind，连接必然 ECONNREFUSED，
    // 比 freePort() 更稳定（后者存在端口被复用的竞态）。
    const deadPort = 1;
    const agents = createAgentSet(normalizeConfig({ enabled: true, mode: 'http', host: '127.0.0.1', port: deadPort }));
    t.after(() => destroyAgentSet(agents));

    // 目标必须是「域名」而不是 127.0.0.1：回环地址是字面量 IP，新策略下会被
    // 正确判为直连（用户直接输入内网地址时不走代理），那样就测不到代理失败路径。
    const upstreamTarget = 'http://example.com/page';
    const handler = createLiteProxy({
        tokenParam: ['_', 'aurora', '_token'].join(''),
        allowPrivateNetworkProxy: false,
        resolveTarget: async () => ({
            addresses: [{ address: '93.184.216.34', family: 4 }],
            lookup: (_hostname, _options, callback) => callback(null, '93.184.216.34', 4)
        }),
        getAgent: (protocol) => agents[`${protocol}:`]
    });
    const front = http.createServer((req, res) => {
        const parsed = new URL(req.url, 'http://localhost');
        handler(req, res, parsed.pathname.slice(1), parsed.search);
    });
    const origin = await listen(front);
    t.after(() => close(front));

    const response = await request(`${origin}/${Buffer.from(upstreamTarget).toString('base64url')}`);
    assert.equal(response.status, 502);
    assert.match(response.body, /上游代理/);
});

test('fake-ip resolving from a local DNS proxy is routed through the upstream proxy', async t => {
    const { resolveTargetAddresses } = require('../app/server/network-policy');
    const { shouldBypass, normalizeConfig } = require('../app/server/upstream-proxy');

    // clash / mihomo 的 fake-ip：本地 DNS 对任何域名都回 198.18.0.0/15
    const fakeLookup = async () => [{ address: '198.18.0.5', family: 4 }, { address: '198.18.0.6', family: 4 }];
    const privateLookup = async () => [{ address: '192.168.1.10', family: 4 }];

    // 代理关闭时保持严格拦截
    await assert.rejects(
        resolveTargetAddresses('www.youtube.com', { allowPrivateNetworkProxy: false, lookup: fakeLookup }),
        (err) => err.code === 'PRIVATE_NETWORK_DISABLED'
    );
    // 代理开启时放行 fake-ip（本地结果不代表真实去向）
    const routed = await resolveTargetAddresses('www.youtube.com', {
        allowPrivateNetworkProxy: false, trustProxyDns: true, lookup: fakeLookup
    });
    assert.equal(routed.addresses.length, 2);
    // 真实内网域名仍然拒绝，防止把内网推给代理
    await assert.rejects(
        resolveTargetAddresses('nas.local', {
            allowPrivateNetworkProxy: false, trustProxyDns: true, lookup: privateLookup
        }),
        (err) => err.code === 'PRIVATE_NETWORK_DISABLED'
    );

    const cfg = normalizeConfig({ enabled: true, mode: 'http', host: '127.0.0.1', port: 7890 });
    assert.equal(shouldBypass('www.youtube.com', '198.18.0.5', cfg), false);
    assert.equal(shouldBypass('nas.local', '192.168.1.10', cfg), true);
    assert.equal(shouldBypass('192.168.1.1', null, cfg), true);
});

test('upstream proxy fails fast when the proxy drops before acknowledging CONNECT', async t => {
    const { normalizeConfig, openTunnel } = require('../app/server/upstream-proxy');
    // 代理接受 TCP 后立刻断开：没有 close 兜底时隧道建立会永久悬挂。
    const dropper = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => dropper.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => dropper.close(resolve)));

    const cfg = normalizeConfig({
        enabled: true, mode: 'http', host: '127.0.0.1', port: dropper.address().port
    });
    await assert.rejects(
        Promise.race([
            openTunnel('example.com', 80, '93.184.216.34', cfg),
            new Promise((_, reject) => setTimeout(
                () => reject(new Error('隧道建立没有在 3 秒内失败，可能已悬挂')),
                3000
            ))
        ]),
        // ECONNRESET 会先触发 error 分支，正常关闭则走 close 分支；
        // 关键是「快速以代理错误失败」，而不是悬挂后变成目标超时。
        (err) => typeof err.code === 'string' && err.code.startsWith('PROXY_')
    );
});

test('upstream proxy speaks SOCKS5 with optional username/password and honours remote DNS', async t => {
    const { normalizeConfig, openTunnel } = require('../app/server/upstream-proxy');
    const seen = [];
    let requireAuth = false;

    const live = [];
    const socks = net.createServer((socket) => {
        live.push(socket);
        socket.on('close', () => {
            const at = live.indexOf(socket);
            if (at !== -1) live.splice(at, 1);
        });
        let buf = Buffer.alloc(0);
        let phase = 'greeting';
        const onData = (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            if (phase === 'greeting') {
                if (buf.length < 2) return;
                const methods = buf.subarray(2, 2 + buf[1]);
                buf = buf.subarray(2 + buf[1]);
                const wantsAuth = requireAuth && methods.includes(0x02);
                socket.write(Buffer.from([0x05, wantsAuth ? 0x02 : 0x00]));
                phase = wantsAuth ? 'auth' : 'request';
                if (!wantsAuth) onData(Buffer.alloc(0));
                return;
            }
            if (phase === 'auth') {
                if (buf.length < 2) return;
                const ulen = buf[1];
                if (buf.length < 3 + ulen) return;
                const plen = buf[2 + ulen];
                if (buf.length < 3 + ulen + plen) return;
                const user = buf.subarray(2, 2 + ulen).toString();
                const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString();
                seen.push(`auth:${user}:${pass}`);
                socket.write(Buffer.from([0x01, 0x00]));
                buf = buf.subarray(3 + ulen + plen);
                phase = 'request';
                onData(Buffer.alloc(0));
                return;
            }
            if (phase === 'request') {
                if (buf.length < 5) return;
                const atyp = buf[3];
                let host;
                let headerLength;
                if (atyp === 0x01) {
                    host = [...buf.subarray(4, 8)].join('.');
                    headerLength = 4 + 4 + 2;
                } else if (atyp === 0x03) {
                    const len = buf[4];
                    if (buf.length < 5 + len + 2) return;
                    host = buf.subarray(5, 5 + len).toString();
                    headerLength = 5 + len + 2;
                } else if (atyp === 0x04) {
                    if (buf.length < 4 + 16 + 2) return;
                    host = 'ipv6';
                    headerLength = 4 + 16 + 2;
                } else {
                    socket.destroy();
                    return;
                }
                if (buf.length < headerLength) return;
                const port = buf.readUInt16BE(headerLength - 2);
                seen.push(`target:${atyp === 0x03 ? 'domain' : 'ip'}:${host}:${port}`);
                socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
                socket.write('HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\nsocks-ok');
                phase = 'done';
                socket.removeListener('data', onData);
            }
        };
        socket.on('data', onData);
        socket.on('error', () => {});
    });
    await new Promise((resolve) => socks.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => {
        // 隧道 socket 由 openTunnel 返回，测试里必须主动断开，
        // 否则 server.close() 会一直等待活跃连接。
        for (const socket of [...live]) socket.destroy();
        socks.close(resolve);
    }));
    const port = socks.address().port;

    const readOnce = (socket) => new Promise((resolve) => {
        let out = '';
        socket.on('data', (chunk) => {
            out += chunk.toString('latin1');
            if (out.includes('socks-ok')) resolve(out);
        });
        setTimeout(() => resolve(out), 3000);
    });

    // 1) socks5 + 显式 targetForm=ip：把已校验的 IP 交给代理，域名不出本地。
    const local = normalizeConfig({
        enabled: true, mode: 'socks5', host: '127.0.0.1', port,
        targetForm: 'ip', proxyPolicyVersion: 2
    });
    const first = await openTunnel('example.com', 443, '93.184.216.34', local);
    assert.match(await readOnce(first), /socks-ok/);
    first.destroy();
    assert.deepEqual(seen.at(-1), 'target:ip:93.184.216.34:443');

    // 1b) socks5 默认（policy v2）同样把域名交给代理。
    const defaultSocks = normalizeConfig({ enabled: true, mode: 'socks5', host: '127.0.0.1', port });
    const fallback = await openTunnel('example.com', 443, '93.184.216.34', defaultSocks);
    assert.match(await readOnce(fallback), /socks-ok/);
    fallback.destroy();
    assert.deepEqual(seen.at(-1), 'target:domain:example.com:443');


    // 2) socks5h：把域名交给代理解析。
    const remote = normalizeConfig({ enabled: true, mode: 'socks5h', host: '127.0.0.1', port });
    const second = await openTunnel('example.com', 443, '93.184.216.34', remote);
    assert.match(await readOnce(second), /socks-ok/);
    second.destroy();
    assert.deepEqual(seen.at(-1), 'target:domain:example.com:443');

    // 3) 用户名/密码认证。
    requireAuth = true;
    const withAuth = normalizeConfig({
        enabled: true, mode: 'socks5', host: '127.0.0.1', port, username: 'aurora', password: 'p@ss'
    });
    const third = await openTunnel('example.com', 80, '93.184.216.34', withAuth);
    assert.match(await readOnce(third), /socks-ok/);
    third.destroy();
    assert.ok(seen.includes('auth:aurora:p@ss'));
});
