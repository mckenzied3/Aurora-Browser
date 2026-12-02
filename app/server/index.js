const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const https = require('https');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');

const { readJson, writeJson } = require('./storage');
const { createTlsManager } = require('./tls');
const { createLiteProxy } = require('./lite-proxy');
const { createTransportFetchHandler } = require('./transport-fetch');
const { configureWispPrivateNetwork, resolveTargetAddresses } = require('./network-policy');
const {
    normalizeConfig: normalizeProxyConfig,
    toPublicJson: proxyConfigToPublic,
    parseProxyUrl,
    createAgentSet,
    destroyAgentSet,
    makeProxiedSocketClass,
    testConnectivity
} = require('./upstream-proxy');
const { isTrustedBrowserRequest, safeCookieValue } = require('./request-security');

const APP_VERSION = (() => {
    // 环境变量优先（便于运维覆盖）。
    const fromEnv = process.env.APP_VERSION;
    if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();
    // 其次读 app/server/package.json：release 流程会用 stamp_version 把真实
    // 版本写进去，且它一定和代码在一起，不依赖 FPK 内部的目录层级。
    try {
        const pkg = require('./package.json');
        if (pkg && pkg.version) return String(pkg.version);
    } catch { /* 继续兜底 */ }
    // 最后才去猜 manifest 的位置（历史上 FPK 布局变化过，不能只认一条路径）。
    for (const candidate of [
        path.resolve(__dirname, '../../manifest'),
        path.resolve(__dirname, '../manifest'),
        path.resolve(__dirname, 'manifest')
    ]) {
        try {
            const manifest = fs.readFileSync(candidate, 'utf8');
            const line = manifest.split(/\r?\n/).find((l) => /^version\s*=/.test(l));
            const value = line ? line.split('=')[1].trim() : '';
            if (value) return value;
        } catch { /* 试下一个 */ }
    }
    return '0.0.0';
})();

const ENV_AUTH_TOKEN = process.env.AUTH_TOKEN || '';
const TOKEN_PARAM = '_aurora_token';
const ENV_PRIVATE_NETWORK_PROXY = process.env.ALLOW_PRIVATE_NETWORK_PROXY;
const ENV_PRIVATE_NETWORK_PROXY_LOCKED = typeof ENV_PRIVATE_NETWORK_PROXY === 'string' && ENV_PRIVATE_NETWORK_PROXY.trim() !== '';
const ENV_OUTBOUND_PROXY = process.env.OUTBOUND_PROXY;
const ENV_OUTBOUND_PROXY_LOCKED = typeof ENV_OUTBOUND_PROXY === 'string' && ENV_OUTBOUND_PROXY.trim() !== '';
let allowPrivateNetworkProxy = ENV_PRIVATE_NETWORK_PROXY === '1';
let wispServerInstance = null;
const SESSION_COOKIE_NAME = 'aurora_session';
let activeAuthToken = ENV_AUTH_TOKEN;

// ---------------------------------------------------------------------------
// 上游代理（网络出口）运行时状态
// 三条出站通道共用这一份配置：lite-proxy、transport-fetch、Wisp。
// ---------------------------------------------------------------------------
let outboundProxy = normalizeProxyConfig({});
let outboundProxyAgents = null;
let originalWispDnsMethod = undefined;

function currentProxyConfig() {
    return outboundProxy;
}

function applyOutboundProxy(nextConfig) {
    const previous = outboundProxy;
    outboundProxy = nextConfig;
    destroyAgentSet(outboundProxyAgents);
    outboundProxyAgents = nextConfig.enabled
        ? createAgentSet(nextConfig)
        : null;
    if (wispServerInstance && wispServerInstance.options) {
        // 上游代理一律是单条 TCP 隧道，不支持 UDP；
        // 关闭 allow_udp_streams 后 Wisp v2 握手不再宣告 UDP 扩展，
        // 客户端根本不会发起 UDP 流，比"连上再拒绝"干净得多。
        const allowUdp = !nextConfig.enabled;
        if (wispServerInstance.options.allow_udp_streams !== allowUdp) {
            wispServerInstance.options.allow_udp_streams = allowUdp;
            console.log(`[fn-browser] Wisp UDP 流: ${allowUdp ? '启用' : '已关闭（上游代理模式）'}`);
        }
        // 每条 Wisp 流在服务端占一个 TCP 连接。代理模式下链路更容易半开，
        // 不设上限时会一路堆到文件描述符耗尽，表现就是"用一会儿整体卡死"。
        if (!Number.isInteger(wispServerInstance.options.stream_limit_total)
            || wispServerInstance.options.stream_limit_total <= 0) {
            wispServerInstance.options.stream_limit_total = 512;
            console.log('[fn-browser] Wisp 并发流上限: 512');
        }
        // 代理模式下域名交给代理出口解析。本机 DNS 可能是 clash 的 fake-ip
        // （198.18.x.x）或被污染，Wisp 的 is_ip_blocked 会把它们当成内网/保留
        // 地址直接拒掉，表现就是"站点打不开"。这里给一个公网占位地址让校验
        // 通过 —— 真正的连接用的是域名，这个壳地址不会被发出去。
        if (nextConfig.enabled) {
            if (!originalWispDnsMethod) originalWispDnsMethod = wispServerInstance.options.dns_method;
            wispServerInstance.options.dns_method = async (hostname) => {
                const host = String(hostname || '');
                if (net.isIP(host) !== 0) return host;          // 字面量 IP 保持原样，仍然受限
                if (typeof originalWispDnsMethod === 'function') return originalWispDnsMethod(host);  // 自定义解析器优先
                return '1.1.1.1';
            };
        } else if (originalWispDnsMethod !== undefined) {
            wispServerInstance.options.dns_method = originalWispDnsMethod || 'lookup';
        }
    }
    if (previous.enabled !== nextConfig.enabled) {
        console.log(nextConfig.enabled
            ? `[fn-browser] 上游代理已启用: ${nextConfig.mode}://${nextConfig.host}:${nextConfig.port}`
            : '[fn-browser] 上游代理已关闭，恢复直连');
    }
}

function sessionCookieFor(secret) {
    if (!secret) return '';
    return crypto.createHmac('sha256', secret).update('aurora-session-v1').digest('hex');
}

function buildSessionCookieHeader(req, secret) {
    const isHttps = Boolean(req.socket && req.socket.encrypted) || req.headers['x-forwarded-proto'] === 'https';
    if (!secret) {
        return [`${SESSION_COOKIE_NAME}=`, 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0', isHttps ? 'Secure' : '']
            .filter(Boolean)
            .join('; ');
    }
    return [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionCookieFor(secret))}`,
        'HttpOnly',
        'SameSite=Lax',
        'Path=/',
        'Max-Age=2592000',
        isHttps ? 'Secure' : ''
    ]
        .filter(Boolean)
        .join('; ');
}

function getCookie(req, name) {
    return safeCookieValue(req.headers.cookie, name);
}

function isAuthorized(req, parsedUrl) {
    if (!activeAuthToken) return true;
    const headerToken = req.headers['x-aurora-token'];
    const queryToken = parsedUrl && parsedUrl.searchParams ? parsedUrl.searchParams.get(TOKEN_PARAM) : null;
    const cookieVal = getCookie(req, SESSION_COOKIE_NAME);
    const expected = sessionCookieFor(activeAuthToken);
    return (
        headerToken === activeAuthToken ||
        queryToken === activeAuthToken ||
        (expected && cookieVal === expected)
    );
}

const PORT = parseInt(process.env.PORT || '18920', 10);
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT || '18921', 10);
const HOST = process.env.HOST || '0.0.0.0';
const WWW_DIR = process.env.WWW_DIR || path.resolve(__dirname, '../www');
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, '../../data');
const CACHE_DIR = process.env.CACHE_DIR || path.join(DATA_DIR, 'sessions');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(CACHE_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// 1. 本地持久化与模块装配
// ---------------------------------------------------------------------------
const BOOKMARKS_FILE = path.join(DATA_DIR, 'bookmarks.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

const DEFAULT_BOOKMARKS = [
    { id: 'bm-1', title: '必应搜索', url: 'https://cn.bing.com', category: '常用网站', color: '#0FC6C2' },
    { id: 'bm-2', title: 'Bilibili', url: 'https://www.bilibili.com', category: '常用网站', color: '#FB7299' },
    { id: 'bm-3', title: 'GitHub', url: 'https://github.com', category: '常用网站', color: '#24292F' },
    { id: 'bm-4', title: 'OpenAI', url: 'https://openai.com', category: '常用网站', color: '#10A37F' },
    { id: 'bm-5', title: 'Gemini', url: 'https://gemini.google.com', category: '常用网站', color: '#4796E3' },
    { id: 'bm-6', title: 'Muse', url: 'https://muse.ai', category: '常用网站', color: '#7B61FF' }
];

const DEFAULT_SETTINGS = {
    searchEngine: 'bing',
    theme: 'system',
    homepageMode: 'dashboard',
    maxHistory: 200,
    allowPrivateNetworkProxy: false,
    autoSleepMinutes: 0,
    outboundProxy: {
        enabled: false,
        mode: 'http',
        host: '',
        port: 0,
        username: '',
        password: '',
        bypass: [],
        targetForm: 'ip',
        onFailure: 'fail'
    }
};

readJson(BOOKMARKS_FILE, DEFAULT_BOOKMARKS);
readJson(HISTORY_FILE, []);
const initSettings = readJson(SETTINGS_FILE, DEFAULT_SETTINGS);
if (!ENV_PRIVATE_NETWORK_PROXY_LOCKED) allowPrivateNetworkProxy = initSettings.allowPrivateNetworkProxy === true;
if (!ENV_AUTH_TOKEN && initSettings.authPassword) {
    activeAuthToken = String(initSettings.authPassword);
}
// 环境变量优先于界面配置，和 ALLOW_PRIVATE_NETWORK_PROXY 的锁定语义保持一致。
{
    const fromEnv = ENV_OUTBOUND_PROXY_LOCKED ? parseProxyUrl(ENV_OUTBOUND_PROXY) : null;
    outboundProxy = normalizeProxyConfig(fromEnv || initSettings.outboundProxy);
}
const tlsManager = createTlsManager({
    dataDir: DATA_DIR,
    settingsFile: SETTINGS_FILE,
    defaultSettings: DEFAULT_SETTINGS,
    httpsPort: HTTPS_PORT,
    readJson
});

// 启用上游代理时，域名由代理出口解析；本机 DNS 结果（fake-ip / 污染）
// 不能用来做 IP 级拦截，否则正常站点会被误判为内网。
const proxiedResolveTarget = (hostname, options) => resolveTargetAddresses(hostname, {
    ...(options || {}),
    trustProxyDns: outboundProxy.enabled
});

const handleLiteProxy = createLiteProxy({
    tokenParam: TOKEN_PARAM,
    allowPrivateNetworkProxy: () => allowPrivateNetworkProxy,
    resolveTarget: proxiedResolveTarget,
    getAgent: (protocol) => (outboundProxyAgents ? outboundProxyAgents[`${protocol}:`] : undefined)
});

const handleTransportFetch = createTransportFetchHandler({
    allowPrivateNetworkProxy: () => allowPrivateNetworkProxy,
    resolveTarget: proxiedResolveTarget,
    getAgent: (protocol) => (outboundProxyAgents ? outboundProxyAgents[`${protocol}:`] : undefined)
});

// ---------------------------------------------------------------------------
// 2. 加载代理内核：Scramjet（Mercury Workshop）+ Wisp 服务端
// ---------------------------------------------------------------------------
let engineMode = 'lite';
let sjAssetDirs = null;
let wispRouteRequest = null;

try {
    const { scramjetPath } = require('@mercuryworkshop/scramjet/path');
    const { controllerPath } = require('@mercuryworkshop/scramjet-controller/path');
    const utilsDir = path.dirname(require.resolve('@mercuryworkshop/scramjet-utils'));
    const epoxyDir = path.dirname(require.resolve('@mercuryworkshop/epoxy-transport'));
    wispServerInstance = require('@mercuryworkshop/wisp-js/server').server;
    if (typeof wispServerInstance.routeRequest !== 'function') {
        throw new Error('wisp-js server.routeRequest unavailable');
    }
    sjAssetDirs = {
        '/scramjet/': scramjetPath,
        '/controller/': controllerPath,
        '/utils/': utilsDir,
        '/epoxy/': epoxyDir
    };
    configureWispPrivateNetwork(wispServerInstance, allowPrivateNetworkProxy);
    // 官方注入点：routeRequest(request, socket, head, conn_options) 的第 4 个参数
    // 会原样传给 ServerConnection，其中 TCPSocket 是可替换的鸭子类型实现。
    // 这样上游代理就能覆盖 Wisp 的出站连接，而无需修改依赖包。
    const ProxiedTCPSocket = makeProxiedSocketClass(currentProxyConfig);
    wispRouteRequest = (req, socket, head) =>
        wispServerInstance.routeRequest(req, socket, head, { TCPSocket: ProxiedTCPSocket });
    engineMode = 'scramjet';
    // Wisp 就绪后再应用一次，确保 UDP 流开关与当前出口配置一致。
    applyOutboundProxy(outboundProxy);
    console.log('[fn-browser] Scramjet + Wisp 内核已就绪');
} catch (err) {
    console.log(`[fn-browser] 未检测到 Scramjet 依赖，启用内置零依赖轻量代理内核（${err.message}）`);
}

const SJ_MIME_TYPES = {
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.wasm': 'application/wasm',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8'
};

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2'
};

// ---------------------------------------------------------------------------
// 静态资源 gzip
//
// 外壳 index.html 207 KB、scramjet.js 227 KB，未压缩时每次加载要传约 450 KB，
// 在家庭宽带上行或跨运营商的链路上就是好几秒 —— 这是"卡顿"的主要来源。
// 压缩后分别降到 49 KB / 90 KB，且保留 mtime 缓存，避免重复压缩占 CPU。
// ---------------------------------------------------------------------------
const COMPRESSIBLE_EXT = /\.(?:js|mjs|css|html|json|svg|map)$/i;
const encodedCache = new Map();
const ENCODED_CACHE_LIMIT = 96;

// 优先 brotli：epoxy 的 index.mjs 有 1.7 MB，br 比 gzip 再省约 20%，
// 直接决定 Scramjet 能否在超时窗口内启动完成。
function pickEncoding(req) {
    const accept = String(req.headers['accept-encoding'] || '').toLowerCase();
    if (/\bbr\b/.test(accept)) return 'br';
    if (/\bgzip\b/.test(accept)) return 'gzip';
    return null;
}

function compressFor(encoding, raw) {
    if (encoding === 'br') {
        return zlib.brotliCompressSync(raw, {
            params: {
                [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
                [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length
            }
        });
    }
    return zlib.gzipSync(raw, { level: 6 });
}

function sendFileCompressed(req, res, filePath, headers) {
    const encoding = pickEncoding(req);
    if (!encoding || !COMPRESSIBLE_EXT.test(filePath)) return false;
    try {
        const stats = fs.statSync(filePath);
        if (!stats.isFile()) return false;
        const key = `${filePath}|${encoding}`;
        const cached = encodedCache.get(key);
        if (cached && cached.mtimeMs === stats.mtimeMs) {
            res.writeHead(200, {
                ...headers,
                'Content-Encoding': encoding,
                'Content-Length': cached.buf.length,
                Vary: 'Accept-Encoding'
            });
            res.end(cached.buf);
            return true;
        }
        const raw = fs.readFileSync(filePath);
        const buf = compressFor(encoding, raw);
        if (encodedCache.size >= ENCODED_CACHE_LIMIT) {
            const oldest = encodedCache.keys().next().value;
            if (oldest !== undefined) encodedCache.delete(oldest);
        }
        encodedCache.set(key, { mtimeMs: stats.mtimeMs, buf });
        res.writeHead(200, {
            ...headers,
            'Content-Encoding': encoding,
            'Content-Length': buf.length,
            Vary: 'Accept-Encoding'
        });
        res.end(buf);
        return true;
    } catch {
        return false;
    }
}

const CROSS_ORIGIN_ISOLATION_HEADERS = {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'credentialless'
};

function serveFileFromDir(req, res, baseDir, relPath, extraHeaders = {}) {
    const safeRel = path.normalize(relPath).replace(/^(\.\.[\/\\])+/, '');
    const filePath = path.join(baseDir, safeRel);
    if (!filePath.startsWith(baseDir)) {
        res.writeHead(403);
        res.end('Forbidden');
        return true;
    }
    try {
        const stats = fs.statSync(filePath);
        if (!stats.isFile()) return false;
        const ext = path.extname(filePath).toLowerCase();
        const headers = {
            'Content-Type': SJ_MIME_TYPES[ext] || MIME_TYPES[ext] || 'application/octet-stream',
            // immutable 让浏览器在有效期内跳过 revalidate，省掉一次 304 往返。
            'Cache-Control': 'public, max-age=3600, immutable',
            ...extraHeaders
        };
        if (sendFileCompressed(req, res, filePath, headers)) return true;
        res.writeHead(200, headers);
        fs.createReadStream(filePath).pipe(res);
        return true;
    } catch {
        return false;
    }
}

function serveScramjetAsset(req, res, pathname) {
    if (!sjAssetDirs) return false;
    for (const [prefix, dir] of Object.entries(sjAssetDirs)) {
        if (pathname.startsWith(prefix)) {
            return serveFileFromDir(req, res, dir, pathname.slice(prefix.length), CROSS_ORIGIN_ISOLATION_HEADERS);
        }
    }
    return false;
}

// ---------------------------------------------------------------------------
// 3. REST API 路由
// ---------------------------------------------------------------------------
function sendJson(res, status, data, extraHeaders = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
    res.end(JSON.stringify(data));
}

function parseBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', (chunk) => {
            body += chunk;
            if (body.length > 1024 * 1024) {
                reject(new Error('Payload too large'));
                req.destroy();
            }
        });
        req.on('end', () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch (e) {
                reject(e);
            }
        });
        req.on('error', reject);
    });
}

async function handleApi(req, res, pathname, parsedUrl) {
    // 查询是否开启了访问密码（免鉴权）
    if (pathname === '/api/auth/status' && req.method === 'GET') {
        return sendJson(res, 200, {
            authRequired: Boolean(activeAuthToken),
            envLocked: Boolean(ENV_AUTH_TOKEN),
            authenticated: isAuthorized(req, parsedUrl)
        });
    }

    // 鉴权交换 HttpOnly 会话 Cookie（支持请求头、URL 参数或表单密码）
    if (pathname === '/api/auth/session' && req.method === 'POST') {
        let bodyPass = '';
        try {
            const body = await parseBody(req);
            if (body && typeof body.password === 'string') bodyPass = body.password;
        } catch {}
        const ok = isAuthorized(req, parsedUrl) || (activeAuthToken && bodyPass === activeAuthToken);
        if (!ok) {
            return sendJson(res, 401, { error: '访问密码错误' });
        }
        if (!activeAuthToken) {
            return sendJson(res, 200, { ok: true, authEnabled: false });
        }
        return sendJson(
            res,
            200,
            { ok: true, authEnabled: true },
            { 'Set-Cookie': buildSessionCookieHeader(req, activeAuthToken) }
        );
    }

    if (!isAuthorized(req, parsedUrl)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (pathname === '/api/status' && req.method === 'GET') {
        const hs = tlsManager.httpsStatus;
        return sendJson(res, 200, {
            ok: true,
            engine: engineMode,
            privateNetworkProxy: allowPrivateNetworkProxy,
            privateNetworkProxyLocked: ENV_PRIVATE_NETWORK_PROXY_LOCKED,
            outboundProxy: proxyConfigToPublic(outboundProxy),
            outboundProxyLocked: ENV_OUTBOUND_PROXY_LOCKED,
            https: { enabled: hs.enabled, port: hs.port, mode: hs.mode },
            version: APP_VERSION,
            uptime: Math.floor(process.uptime()),
            memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024)
        });
    }

    if (pathname === '/api/proxy-test' && req.method === 'POST') {
        let body = {};
        try {
            body = await parseBody(req);
        } catch {
            body = {};
        }
        // 支持"测试尚未保存的表单"：表单里没填密码时沿用已保存的密码。
        let candidate;
        if (body && body.outboundProxy && typeof body.outboundProxy === 'object' && !Array.isArray(body.outboundProxy)) {
            const raw = { ...body.outboundProxy, enabled: true };
            if (!Object.prototype.hasOwnProperty.call(body.outboundProxy, 'password')) {
                raw.password = outboundProxy.password;
            }
            candidate = normalizeProxyConfig(raw);
        } else {
            candidate = outboundProxy;
        }
        // 固定探测目标，不接受调用方指定，避免这个接口变成 SSRF 探测器。
        const result = await testConnectivity(candidate);
        return sendJson(res, 200, result);
    }

    if (pathname === '/api/transport-fetch') {
        return await handleTransportFetch(req, res);
    }

    if (pathname === '/api/bookmarks') {
        if (req.method === 'GET') {
            return sendJson(res, 200, readJson(BOOKMARKS_FILE, DEFAULT_BOOKMARKS));
        }
        if (req.method === 'POST') {
            const data = await parseBody(req);
            const list = readJson(BOOKMARKS_FILE, DEFAULT_BOOKMARKS);
            const item = {
                id: `bm-${Date.now()}`,
                title: String(data.title || '未命名网页').slice(0, 40),
                url: String(data.url || '').trim(),
                category: String(data.category || '常用网站').slice(0, 20),
                color: String(data.color || '#165DFF')
            };
            if (!item.url) return sendJson(res, 400, { error: 'URL is required' });
            list.push(item);
            writeJson(BOOKMARKS_FILE, list);
            return sendJson(res, 201, item);
        }
    }

    if (pathname.startsWith('/api/bookmarks/') && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.slice('/api/bookmarks/'.length));
        const list = readJson(BOOKMARKS_FILE, DEFAULT_BOOKMARKS).filter((b) => b.id !== id);
        writeJson(BOOKMARKS_FILE, list);
        return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/history') {
        if (req.method === 'GET') {
            return sendJson(res, 200, readJson(HISTORY_FILE, []));
        }
        if (req.method === 'POST') {
            const data = await parseBody(req);
            if (!data.url || data.url.startsWith('fn://')) {
                return sendJson(res, 200, { ok: true });
            }
            const settings = readJson(SETTINGS_FILE, DEFAULT_SETTINGS);
            let list = readJson(HISTORY_FILE, []);
            list = list.filter((h) => h.url !== data.url);
            list.unshift({
                id: `his-${Date.now()}`,
                title: String(data.title || data.url).slice(0, 80),
                url: String(data.url),
                visitedAt: new Date().toISOString()
            });
            if (list.length > (settings.maxHistory || 200)) {
                list = list.slice(0, settings.maxHistory || 200);
            }
            writeJson(HISTORY_FILE, list);
            return sendJson(res, 201, { ok: true });
        }
        if (req.method === 'DELETE') {
            writeJson(HISTORY_FILE, []);
            return sendJson(res, 200, { ok: true });
        }
    }

    if (pathname === '/api/settings') {
        if (req.method === 'GET') {
            const { authPassword, downloadDir, outboundProxy: storedProxy, ...safe } =
                readJson(SETTINGS_FILE, DEFAULT_SETTINGS);
            void storedProxy;
            return sendJson(res, 200, {
                ...safe,
                allowPrivateNetworkProxy,
                privateNetworkProxyLocked: ENV_PRIVATE_NETWORK_PROXY_LOCKED,
                hasAuthPassword: Boolean(authPassword),
                envLocked: Boolean(ENV_AUTH_TOKEN),
                outboundProxy: proxyConfigToPublic(outboundProxy),
                outboundProxyLocked: ENV_OUTBOUND_PROXY_LOCKED
            });
        }
        if (req.method === 'PUT') {
            const patch = await parseBody(req);
            const hasPrivateNetworkPatch = Object.prototype.hasOwnProperty.call(patch, 'allowPrivateNetworkProxy');
            if (hasPrivateNetworkPatch && typeof patch.allowPrivateNetworkProxy !== 'boolean') {
                return sendJson(res, 400, { error: 'allowPrivateNetworkProxy must be a boolean' });
            }
            if (hasPrivateNetworkPatch && ENV_PRIVATE_NETWORK_PROXY_LOCKED) {
                return sendJson(res, 400, { error: 'ALLOW_PRIVATE_NETWORK_PROXY is fixed by the server environment' });
            }
            const hasTabSleepPatch = Object.prototype.hasOwnProperty.call(patch, 'autoSleepMinutes');
            if (hasTabSleepPatch && ![0, 15, 30, 60].includes(patch.autoSleepMinutes)) {
                return sendJson(res, 400, { error: 'autoSleepMinutes must be 0, 15, 30 or 60' });
            }
            const current = readJson(SETTINGS_FILE, DEFAULT_SETTINGS);

            // 上游代理：校验后归一化；password 不传则沿用旧值（前端不回显密码）。
            const hasOutboundProxyPatch = Object.prototype.hasOwnProperty.call(patch, 'outboundProxy');
            let nextOutboundProxy = null;
            if (hasOutboundProxyPatch) {
                if (ENV_OUTBOUND_PROXY_LOCKED) {
                    return sendJson(res, 400, { error: 'OUTBOUND_PROXY is fixed by the server environment' });
                }
                if (!patch.outboundProxy || typeof patch.outboundProxy !== 'object' || Array.isArray(patch.outboundProxy)) {
                    return sendJson(res, 400, { error: 'outboundProxy must be an object' });
                }
                const previous = current.outboundProxy && typeof current.outboundProxy === 'object'
                    ? current.outboundProxy
                    : {};
                const raw = { ...patch.outboundProxy };
                if (!Object.prototype.hasOwnProperty.call(raw, 'password')) {
                    raw.password = previous.password || '';
                }
                nextOutboundProxy = normalizeProxyConfig(raw);
                if (nextOutboundProxy.enabled) {
                    if (!nextOutboundProxy.host) {
                        return sendJson(res, 400, { error: '启用上游代理时必须填写代理地址' });
                    }
                    if (!nextOutboundProxy.port) {
                        return sendJson(res, 400, { error: '上游代理端口无效（应为 1-65535）' });
                    }
                }
                patch.outboundProxy = nextOutboundProxy;
            }
            // Ignore the removed download preference without touching its old directory.
            delete patch.downloadDir;
            delete current.downloadDir;
            const extraHeaders = {};
            if (typeof patch.authPassword === 'string') {
                if (ENV_AUTH_TOKEN) {
                    return sendJson(res, 400, { error: '已通过环境变量 AUTH_TOKEN 锁定，无法在界面修改' });
                }
                const nextPass = patch.authPassword.trim();
                patch.authPassword = nextPass;
                // Activate the new password only after the entire update is validated
                // and persisted, so a failed settings write cannot lock out the UI.
            }
            const updated = { ...current, ...patch };
            const previousPrivateNetworkPolicy = allowPrivateNetworkProxy;
            if (hasPrivateNetworkPatch && wispServerInstance) {
                configureWispPrivateNetwork(wispServerInstance, patch.allowPrivateNetworkProxy);
            }
            try {
                writeJson(SETTINGS_FILE, updated);
            } catch (err) {
                if (hasPrivateNetworkPatch && wispServerInstance) {
                    configureWispPrivateNetwork(wispServerInstance, previousPrivateNetworkPolicy);
                }
                throw err;
            }
            if (hasPrivateNetworkPatch) allowPrivateNetworkProxy = patch.allowPrivateNetworkProxy;
            // 配置落盘成功后才切换运行时出口，避免写盘失败却已改变出站路径。
            if (hasOutboundProxyPatch) applyOutboundProxy(nextOutboundProxy);
            if (typeof patch.authPassword === 'string') {
                activeAuthToken = patch.authPassword;
                extraHeaders['Set-Cookie'] = buildSessionCookieHeader(req, activeAuthToken);
            }
            const { authPassword, outboundProxy: updatedProxy, ...safe } = updated;
            void updatedProxy;
            return sendJson(
                res,
                200,
                {
                    ...safe,
                    allowPrivateNetworkProxy,
                    privateNetworkProxyLocked: ENV_PRIVATE_NETWORK_PROXY_LOCKED,
                    hasAuthPassword: Boolean(authPassword),
                    envLocked: Boolean(ENV_AUTH_TOKEN),
                    outboundProxy: proxyConfigToPublic(outboundProxy),
                    outboundProxyLocked: ENV_OUTBOUND_PROXY_LOCKED
                },
                extraHeaders
            );
        }
    }

    return sendJson(res, 404, { error: 'API route not found' });
}

function serveStatic(req, res, pathname) {
    let relPath = pathname === '/' ? '/index.html' : pathname;
    relPath = path.normalize(relPath).replace(/^(\.\.[\/\\])+/, '');
    const filePath = path.join(WWW_DIR, relPath);

    if (!filePath.startsWith(WWW_DIR)) {
        res.writeHead(403);
        return res.end('Forbidden');
    }

    fs.stat(filePath, (err, stats) => {
        if (err || !stats.isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('404 Not Found');
        }
        const ext = path.extname(filePath).toLowerCase();
        const headers = { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' };
        if (relPath.replace(/\\/g, '/') === '/index.html') {
            Object.assign(headers, CROSS_ORIGIN_ISOLATION_HEADERS);
        }
        if (sendFileCompressed(req, res, filePath, headers)) return;
        res.writeHead(200, headers);
        fs.createReadStream(filePath).pipe(res);
    });
}

// ---------------------------------------------------------------------------
// 4. 统一 HTTP & WebSocket 入口
// ---------------------------------------------------------------------------
const requestHandler = async (req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
        const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
        const pathname = parsedUrl.pathname;

        // 免鉴权健康检查端点
        if (pathname === '/healthz' && req.method === 'GET') {
            return sendJson(res, 200, {
                status: 'ok',
                version: APP_VERSION,
                engine: engineMode,
                https: tlsManager.httpsStatus.enabled,
                uptime: Math.floor(process.uptime())
            }, { 'Access-Control-Allow-Origin': '*' });
        }

        if (pathname === '/sw.js') {
            return serveFileFromDir(req, res, WWW_DIR, 'sw.js', {
                'Cache-Control': 'no-cache',
                ...CROSS_ORIGIN_ISOLATION_HEADERS
            });
        }

        const caDer = tlsManager.getCaCertDer();
        if (pathname === '/aurora-ca.crt' && caDer) {
            res.writeHead(200, {
                'Content-Type': 'application/x-x509-ca-cert',
                'Content-Disposition': 'attachment; filename="aurora-ca.crt"',
                'Cache-Control': 'no-cache'
            });
            return res.end(caDer);
        }
        if (pathname === '/aurora-ca.mobileconfig' && caDer) {
            res.writeHead(200, {
                'Content-Type': 'application/x-apple-aspen-config',
                'Content-Disposition': 'attachment; filename="aurora-ca.mobileconfig"',
                'Cache-Control': 'no-cache'
            });
            return res.end(tlsManager.buildCaMobileConfig());
        }

        if (serveScramjetAsset(req, res, pathname)) {
            return;
        }

        if (pathname.startsWith('/lite-proxy/')) {
            if (!isAuthorized(req, parsedUrl)) {
                res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
                return res.end('Unauthorized');
            }
            const encoded = pathname.slice('/lite-proxy/'.length);
            return handleLiteProxy(req, res, encoded, parsedUrl.search);
        }

        if (pathname.startsWith('/api/')) {
            res.setHeader('Cache-Control', 'no-store');
            if (!isTrustedBrowserRequest(req)) {
                return sendJson(res, 403, { error: '不允许来自其他页面的管理请求', code: 'UNTRUSTED_ORIGIN' });
            }
            return await handleApi(req, res, pathname, parsedUrl);
        }

        return serveStatic(req, res, pathname);
    } catch (err) {
        console.error('[fn-browser] Request error:', err);
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Internal Server Error');
        }
    }
};

const upgradeHandler = (req, socket, head) => {
    try {
        const parsed = new URL(req.url || '/', 'http://localhost');
        if (parsed.pathname === '/wisp/' && wispRouteRequest) {
            if (!isTrustedBrowserRequest(req, { requireOrigin: true }) || !isAuthorized(req, parsed)) {
                return socket.destroy();
            }
            req.url = parsed.pathname;
            return wispRouteRequest(req, socket, head);
        }
    } catch (err) {
        console.error('[fn-browser] WebSocket upgrade error:', err);
    }
    socket.destroy();
};

const server = http.createServer(requestHandler);
server.on('upgrade', upgradeHandler);

server.listen(PORT, HOST, () => {
    console.log(`[fn-browser] 飞牛原生浏览器已启动: http://${HOST}:${PORT} (内核: ${engineMode})`);
});

try {
    const tlsMaterials = tlsManager.initTlsMaterials();
    if (tlsMaterials) {
        const httpsServer = https.createServer(
            { key: tlsMaterials.keyPem, cert: tlsMaterials.certPem },
            requestHandler
        );
        httpsServer.on('upgrade', upgradeHandler);
        httpsServer.on('error', (err) => {
            tlsManager.httpsStatus.enabled = false;
            console.log(`[fn-browser] HTTPS 监听异常，HTTPS 入口不可用（${err.message}）`);
        });
        httpsServer.listen(HTTPS_PORT, HOST, () => {
            tlsManager.httpsStatus.enabled = true;
            const certHint = tlsManager.httpsStatus.mode === 'custom'
                ? '使用自定义外部证书'
                : '根证书下载: /aurora-ca.crt';
            console.log(`[fn-browser] HTTPS 入口已启动: https://${HOST}:${HTTPS_PORT}（${certHint}）`);
        });
    }
} catch (err) {
    console.log(`[fn-browser] HTTPS 初始化失败，继续仅提供 HTTP（${err.message}）`);
}
