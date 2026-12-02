// 极光 Aurora · Scramjet 服务工作线程
// controller.sw.js 提供 $scramjetController.shouldRoute / route：
// 命中 Scramjet 标签页前缀的请求会被转发给页面侧 Controller 处理，
// 其余请求（外壳、API、轻量代理）一律放行给网络。
importScripts('/controller/controller.sw.js');

const SCRAMJET_PREFIX = '/~/sj/';
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const BLOCKING_RESPONSE_HEADERS = [
    // Scramjet 交给我们的 body 已经是解压后的明文，但 content-encoding 头
    // 会被原样保留。浏览器看到 `content-encoding: br` 就会拿明文再做一次
    // brotli 解压，直接失败 —— Turnstile 的 XHR 报错、部分站点的 POST
    // 响应解析不了都是这个原因。content-length 同理必须删掉。
    'content-encoding',
    'content-length',
    'x-frame-options',
    'content-security-policy',
    'content-security-policy-report-only',
    'cross-origin-resource-policy',
    'cross-origin-embedder-policy-report-only',
    'cross-origin-opener-policy-report-only',
    'document-policy',
    'document-policy-report-only',
    'document-isolation-policy',
    'document-isolation-policy-report-only',
    'integrity-policy',
    'integrity-policy-report-only',
    'origin-agent-cluster',
    'supports-loading-mode',
    'permissions-policy',
    'permissions-policy-report-only',
    'accept-ch',
    'critical-ch'
];

function isProxiedUrl(rawUrl) {
    if (!rawUrl) return false;
    try {
        return new URL(rawUrl, self.location.origin).pathname.startsWith(SCRAMJET_PREFIX);
    } catch {
        return false;
    }
}

// 清理 scramjet@2.1.0 尚未剥离的现代浏览器安全响应头（如 Gemini 等 Google 站点下发的
// Document-Policy / Document-Isolation-Policy / Integrity-Policy），并补齐与极光外壳
// 一致的 COEP/CORP 响应头，避免 Chromium 137+ 将代理页面或 500 错误拦成 ERR_BLOCKED_BY_RESPONSE。
function sanitizeProxyResponse(response, destination) {
    if (!response || response.type === 'error' || response.status < 200 || response.status > 599) {
        return response;
    }
    if (typeof Headers !== 'function' || typeof Response !== 'function') {
        return response;
    }
    const headers = new Headers(response.headers);
    for (const name of BLOCKING_RESPONSE_HEADERS) {
        headers.delete(name);
    }
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    if (destination === 'iframe') {
        headers.delete('cross-origin-opener-policy');
    }
    if (
        destination === 'iframe' ||
        destination === 'document' ||
        destination === 'worker' ||
        destination === 'sharedworker'
    ) {
        headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
    }
    const body = NULL_BODY_STATUSES.has(response.status) ? null : response.body;
    return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers
    });
}

async function routeProxyRequest(event) {
    const req = event.request;
    const method = (req.method || 'GET').toUpperCase();
    const needsBodyBuffer = method !== 'GET' && method !== 'HEAD' && Boolean(req.body);

    // 极光外壳页发出的 iframe 顶层导航（如地址栏输入、书签点击、刷新）不应把宿主 NAS
    // 地址当作来源站点传给 scramjet@2.1.0，否则会被误判跨站而拦截 OpenWrt 等站点的
    // SameSite=strict 会话 Cookie。
    let nextClientId = event.clientId;
    let nextReferrer = req.referrer;
    let modified = false;

    if (event.clientId && (req.destination === 'iframe' || req.destination === 'document')) {
        try {
            const client = await self.clients.get(event.clientId);
            if (client && !isProxiedUrl(client.url)) {
                nextClientId = '';
                modified = true;
            }
        } catch {}
    }

    if (nextReferrer && !isProxiedUrl(nextReferrer)) {
        try {
            if (new URL(nextReferrer).origin === self.location.origin) {
                nextReferrer = '';
                modified = true;
            }
        } catch {}
    }

    // 复刻 Scramjet 上游 PR #132 修复：将带请求体的非 GET/HEAD 请求先读为 ArrayBuffer，
    // 1) 避免 Safari/WebKit 等浏览器经 MessagePort 传输 ReadableStream 失败；
    // 2) 让 Epoxy 拿到定长字节并发送标准 Content-Length（而非 Transfer-Encoding: chunked），
    //    修复 OpenWrt LuCI CGI 等依赖 CONTENT_LENGTH 的路由器/设备后台无法登录的问题。
    let nextBody = req.body;
    if (needsBodyBuffer) {
        nextBody = await req.arrayBuffer();
        modified = true;
    }

    const routedResponse = !modified
        ? await $scramjetController.route(event)
        : await $scramjetController.route({
            clientId: nextClientId,
            resultingClientId: event.resultingClientId,
            request: {
                url: req.url,
                referrer: nextReferrer,
                destination: req.destination,
                mode: req.mode,
                method: req.method,
                cache: req.cache,
                headers: req.headers,
                body: nextBody
            }
        });

    // 注意：这里刻意【不】拦截 cf-mitigated: challenge。
    // 该响应头只表示"这是一次挑战"，不代表挑战会失败 —— IP 干净时
    // Managed Challenge 常在 1~2 秒内自动通过并 reload，替换内容等于
    // 把本来能过的站点挡死。挑战页原样放行，外壳页只在长时间无响应时
    // 给出非阻断式提示。
    return sanitizeProxyResponse(routedResponse, req.destination);
}

self.addEventListener('install', () => {
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
    if ($scramjetController.shouldRoute(event)) {
        event.respondWith(routeProxyRequest(event));
    }
});
