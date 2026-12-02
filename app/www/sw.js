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

// ---------------------------------------------------------------------------
// Cloudflare 挑战识别
//
// 代理架构下 Turnstile 一定过不去：挑战页需要确认自己的嵌入上下文，
// 而 ancestorOrigins 是浏览器 [LegacyUnforgeable] 属性，JS 层伪造不了，
// 它读到的永远是 NAS 的域名。Managed Challenge（cf-mitigated）同理。
//
// 与其让用户对着转圈猜，不如直接说明原因。
// ---------------------------------------------------------------------------
const CHALLENGE_URL_RE = /challenges\.cloudflare\.com|cdn-cgi\/challenge-platform/i;

function decodeProxiedTarget(rawUrl) {
    try {
        const url = new URL(rawUrl, self.location.origin);
        const match = /^\/~\/[^/]+\/[^/]+\/[^/]+\/(.+)$/.exec(url.pathname);
        if (!match) return null;
        const decoded = decodeURIComponent(match[1]);
        return /^https?:\/\//i.test(decoded) ? decoded : null;
    } catch {
        return null;
    }
}

function isChallengeRequest(rawUrl) {
    const target = decodeProxiedTarget(rawUrl);
    return Boolean(target && CHALLENGE_URL_RE.test(target));
}

function challengeNoticeHtml(targetUrl) {
    const href = targetUrl ? String(targetUrl).replace(/"/g, '&quot;') : '';
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>该站点需要人机验证</title>
<style>
  html,body{margin:0;height:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei",sans-serif}
  body{display:flex;align-items:center;justify-content:center;background:#f5f6f8;color:#1f2329;padding:24px;box-sizing:border-box}
  .card{max-width:520px;background:#fff;border-radius:16px;padding:28px 26px;box-shadow:0 8px 32px rgba(15,23,42,.10);line-height:1.65}
  h1{font-size:17px;margin:0 0 12px;font-weight:600}
  p{margin:0 0 10px;font-size:14px;color:#4b5563}
  code{background:#f1f3f5;border-radius:4px;padding:1px 5px;font-size:12.5px}
  .why{margin:16px 0;padding:12px 14px;background:#f7f8fa;border-left:3px solid #c9cdd4;border-radius:6px;font-size:13px;color:#5c6370}
  a.btn{display:inline-block;margin-top:6px;padding:9px 18px;border-radius:9px;background:#165DFF;color:#fff;text-decoration:none;font-size:14px}
  a.btn:active{opacity:.85}
  .url{word-break:break-all;font-size:12px;color:#8a919c;margin-top:14px}
</style></head><body><div class="card">
  <h1>该站点启用了 Cloudflare 人机验证</h1>
  <p>代理模式无法通过这类验证，所以页面会一直停留在检查状态。</p>
  <div class="why">
    原因：Cloudflare 的挑战页面会读取 <code>location.ancestorOrigins</code> 来确认自己的嵌入位置。
    这个属性是浏览器写死的只读属性（<code>[LegacyUnforgeable]</code>），任何脚本都无法伪造，
    它读到的会是你 NAS 的域名，而不是目标站点 —— 于是验证永远不通过。
  </div>
  <p>需要访问该站点时，请用设备上的系统浏览器直接打开。</p>
  ${href ? `<a class="btn" href="${href}" target="_blank" rel="noopener noreferrer">在系统浏览器中打开</a>` : ''}
  <div class="url">${href || ''}</div>
</div></body></html>`;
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

    // 挑战页请求：通知外壳页给出说明，不再让用户对着转圈等。
    if (isChallengeRequest(req.url)) {
        try {
            const clients = await self.clients.matchAll({ includeUncontrolled: true });
            for (const client of clients) {
                client.postMessage({ type: 'aurora-cf-challenge', url: decodeProxiedTarget(req.url) });
            }
        } catch { /* 通知失败不影响主流程 */ }
    }

    // Managed Challenge：Cloudflare 在响应头里明确标注，直接换成说明页。
    const headers = routedResponse && routedResponse.headers;
    const mitigated = headers && typeof headers.get === 'function' ? headers.get('cf-mitigated') : null;
    if (mitigated && /challenge/i.test(mitigated)
        && (req.destination === 'document' || req.destination === 'iframe')) {
        // 外壳页带 COEP: credentialless，任何子框架的响应也必须带上匹配的
        // COEP/CORP，否则浏览器会直接拒绝加载 —— 表现就是白屏、连提示都看不到。
        return new Response(challengeNoticeHtml(decodeProxiedTarget(req.url)), {
            status: 200,
            headers: {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'Cross-Origin-Embedder-Policy': 'credentialless',
                'Cross-Origin-Resource-Policy': 'same-origin'
            }
        });
    }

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
