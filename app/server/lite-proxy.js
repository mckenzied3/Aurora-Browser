const http = require('http');
const https = require('https');
const { resolveTargetAddresses } = require('./network-policy');
const { URL } = require('url');

function encodeLiteTarget(targetUrl) {
    return Buffer.from(targetUrl, 'utf8').toString('base64url');
}

function decodeLiteTarget(encoded) {
    return Buffer.from(encoded, 'base64url').toString('utf8');
}

function stripTokenFromSearch(search, tokenParam) {
    if (!search) return '';
    try {
        const params = new URLSearchParams(search);
        params.delete(tokenParam);
        const rest = params.toString();
        return rest ? `?${rest}` : '';
    } catch {
        return '';
    }
}

function rewriteHtmlForLiteProxy(html, baseUrl) {
    const base = new URL(baseUrl);
    const jsString = (value) => JSON.stringify(value).replace(/</g, '\\u003c');
    const wrapUrl = (raw) => {
        if (!raw || /^(data:|javascript:|mailto:|tel:|blob:|#)/i.test(raw.trim())) {
            return raw;
        }
        try {
            const resolved = new URL(raw.trim(), base).toString();
            return `/lite-proxy/${encodeLiteTarget(resolved)}`;
        } catch {
            return raw;
        }
    };

    const bridgeScript = `
<script>
(function() {
  try {
    var tabId = (window.name || '').replace(/^aurora-/, '');
    window.parent.postMessage({
      type: 'fn-browser-nav',
      tabId: tabId,
      url: ${jsString(baseUrl)},
      title: document.title || ${jsString(base.hostname)}
    }, window.location.origin);
    window.addEventListener('load', function() {
      window.parent.postMessage({
        type: 'fn-browser-nav',
        tabId: tabId,
        url: ${jsString(baseUrl)},
        title: document.title || ${jsString(base.hostname)}
      }, window.location.origin);
    });
  } catch (e) {}
})();
</script>`;

    let out = html
        .replace(/\b(href|src|action)\s*=\s*(["'])(.*?)\2/gi, (match, attr, quote, val) => {
            return `${attr}=${quote}${wrapUrl(val)}${quote}`;
        })
        .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, quote, val) => {
            return `url(${quote}${wrapUrl(val)}${quote})`;
        });

    if (/<\/head>/i.test(out)) {
        out = out.replace(/<\/head>/i, `${bridgeScript}</head>`);
    } else {
        out = bridgeScript + out;
    }
    return out;
}

const LITE_SANDBOX = 'sandbox allow-scripts allow-forms allow-downloads';

// 与 Service Worker 侧保持一致的说明页：Cloudflare 的托管挑战在代理架构下
// 过不去（挑战页依赖 location.ancestorOrigins，该属性是 [LegacyUnforgeable]，
// 脚本伪造不了），继续回显上游的挑战页只会得到白屏。
function challengeNoticeHtml(targetUrl) {
    const href = targetUrl ? String(targetUrl).replace(/["<>]/g, '') : '';
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>该站点需要人机验证</title>
<style>
html,body{margin:0;height:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
body{display:flex;align-items:center;justify-content:center;background:#f5f6f8;color:#1f2329;padding:24px;box-sizing:border-box}
.card{max-width:520px;background:#fff;border-radius:16px;padding:28px 26px;box-shadow:0 8px 32px rgba(15,23,42,.10);line-height:1.65}
h1{font-size:17px;margin:0 0 12px;font-weight:600}p{margin:0 0 10px;font-size:14px;color:#4b5563}
code{background:#f1f3f5;border-radius:4px;padding:1px 5px;font-size:12.5px}
.why{margin:16px 0;padding:12px 14px;background:#f7f8fa;border-left:3px solid #c9cdd4;border-radius:6px;font-size:13px;color:#5c6370}
a.btn{display:inline-block;margin-top:6px;padding:9px 18px;border-radius:9px;background:#165DFF;color:#fff;text-decoration:none;font-size:14px}
.url{word-break:break-all;font-size:12px;color:#8a919c;margin-top:14px}
</style></head><body><div class="card">
<h1>该站点启用了 Cloudflare 人机验证</h1>
<p>代理模式无法通过这类验证，所以页面会一直停留在检查状态。</p>
<div class="why">原因：挑战页面会读取 <code>location.ancestorOrigins</code> 确认自己的嵌入位置。这个属性是浏览器写死的只读属性（<code>[LegacyUnforgeable]</code>），脚本无法伪造，它读到的会是你 NAS 的域名 —— 于是验证永远不通过。</div>
<p>需要访问该站点时，请用设备上的系统浏览器直接打开。</p>
${href ? `<a class="btn" href="${href}" target="_blank" rel="noopener noreferrer">在系统浏览器中打开</a>` : ''}
<div class="url">${href}</div>
</div></body></html>`;
}

function createLiteProxy({ tokenParam, timeoutMs = 20000, dnsTimeoutMs = 5000, maxHtmlBytes = 8 * 1024 * 1024, allowPrivateNetworkProxy = false, resolveTarget = resolveTargetAddresses, getAgent = null }) {
    // 上游代理启用时返回对应协议的 Agent；未启用时返回 undefined，
    // Node 会退回默认直连行为，与改造前完全一致。
    const pickAgent = (protocol) => {
        if (typeof getAgent !== 'function') return undefined;
        try {
            return getAgent(protocol === 'https:' ? 'https' : 'http') || undefined;
        } catch {
            return undefined;
        }
    };
    const describeUpstreamError = (err) => {
        const code = err && err.code ? String(err.code) : '';
        if (!code.startsWith('PROXY_') && code !== 'TARGET_TIMEOUT') return null;
        const detail = err && err.detail ? `（${err.detail}）` : '';
        return `上游代理访问失败：${err.message || code}${detail}。` +
            '请检查「设置 → 网络出口」中的代理地址，或暂时关闭上游代理。';
    };

    return async function handleLiteProxy(req, res, encodedPart, extraSearch) {
        // Response-level sandbox also protects a directly opened proxy URL.
        // Omitting allow-same-origin separates page scripts from our management UI.
        res.setHeader('Content-Security-Policy', LITE_SANDBOX);
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        let targetUrl;
        try {
            targetUrl = decodeLiteTarget(encodedPart);
            const cleanSearch = stripTokenFromSearch(extraSearch, tokenParam);
            if (cleanSearch && !targetUrl.includes('?')) {
                targetUrl += cleanSearch;
            }
        } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Invalid proxy target URL');
        }

        let parsed;
        try {
            parsed = new URL(targetUrl);
        } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Malformed target URL');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Unsupported target protocol');
        }

        let targetResolution;
        let dnsTimer;
        try {
            targetResolution = await Promise.race([
                resolveTarget(parsed.hostname, {
                    allowPrivateNetworkProxy: typeof allowPrivateNetworkProxy === 'function'
                        ? Boolean(allowPrivateNetworkProxy())
                        : Boolean(allowPrivateNetworkProxy)
                }),
                new Promise((_, reject) => {
                    dnsTimer = setTimeout(() => reject(Object.assign(new Error('目标域名解析超时'), { code: 'TARGET_DNS_TIMEOUT' })), dnsTimeoutMs);
                })
            ]);
        } catch (err) {
            const privateTarget = err && err.code === 'PRIVATE_NETWORK_DISABLED';
            const timedOut = err && err.code === 'TARGET_DNS_TIMEOUT';
            res.writeHead(privateTarget ? 403 : timedOut ? 504 : 502, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end(privateTarget
                ? '局域网目标访问已关闭。请在 Aurora 设置的“安全与访问控制”中开启后重试。'
                : timedOut ? '目标域名解析超时，请检查 DNS 或稍后重试。'
                    : '目标域名解析失败，请检查地址或 DNS。');
        } finally {
            clearTimeout(dnsTimer);
        }
        if (req.aborted || res.destroyed) return;

        const client = parsed.protocol === 'https:' ? https : http;
        const headers = { ...req.headers };
        delete headers.host;
        delete headers['accept-encoding'];
        delete headers.cookie;
        delete headers.authorization;
        delete headers['proxy-authorization'];
        delete headers[tokenParam];
        delete headers['x-aurora-token'];
        delete headers.referer;
        delete headers.origin;
        delete headers.forwarded;
        for (const name of Object.keys(headers)) {
            if (name.startsWith('x-forwarded-') || name.startsWith('x-trim-')) delete headers[name];
        }
        headers['host'] = parsed.host;
        headers['user-agent'] =
            headers['user-agent'] ||
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36';

        let settled = false;
        let proxyResponse;
        const fail = (status, message) => {
            if (settled || res.writableEnded || res.destroyed) return;
            settled = true;
            proxyReq.destroy();
            if (proxyResponse) proxyResponse.destroy();
            if (res.headersSent) return res.destroy();
            res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(message);
        };
        const proxyReq = client.request(
            {
                protocol: parsed.protocol,
                hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
                port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
                path: parsed.pathname + parsed.search,
                method: req.method,
                headers,
                lookup: targetResolution.lookup,
                auroraTargetIp: targetResolution.addresses && targetResolution.addresses[0]
                    ? targetResolution.addresses[0].address
                    : undefined,
                agent: pickAgent(parsed.protocol),
                timeout: timeoutMs
            },
            (proxyRes) => {
                proxyResponse = proxyRes;
                if (settled || res.destroyed) return proxyRes.destroy();
                proxyRes.on('error', () => fail(502, '目标站点响应中断，请重试。'));
                proxyRes.on('aborted', () => fail(502, '目标站点响应不完整，请重试。'));
                const resHeaders = { ...proxyRes.headers };
                delete resHeaders['x-frame-options'];
                delete resHeaders['content-security-policy'];
                delete resHeaders['content-security-policy-report-only'];
                delete resHeaders['cross-origin-opener-policy'];
                delete resHeaders['cross-origin-embedder-policy'];
                delete resHeaders['cross-origin-resource-policy'];
                delete resHeaders['strict-transport-security'];
                for (const name of ['set-cookie', 'set-cookie2', 'clear-site-data', 'service-worker-allowed',
                    'refresh', 'report-to', 'nel', 'access-control-allow-credentials']) {
                    delete resHeaders[name];
                }
                // Cloudflare 托管挑战：直接换成说明页，别把挑战页回显成白屏。
                if (/challenge/i.test(String(proxyRes.headers['cf-mitigated'] || ''))) {
                    settled = true;
                    proxyRes.destroy();
                    const html = challengeNoticeHtml(parsed.toString());
                    res.writeHead(200, {
                        'Content-Type': 'text/html; charset=utf-8',
                        'Cache-Control': 'no-store',
                        'Referrer-Policy': 'no-referrer',
                        'Content-Security-Policy': LITE_SANDBOX
                    });
                    return res.end(html);
                }

                resHeaders['content-security-policy'] = LITE_SANDBOX;
                resHeaders['referrer-policy'] = 'no-referrer';
                resHeaders['cache-control'] = 'no-store';
                resHeaders['x-content-type-options'] = 'nosniff';
                resHeaders['access-control-allow-origin'] = '*';
                resHeaders['cross-origin-resource-policy'] = 'cross-origin';
                resHeaders['cross-origin-embedder-policy'] = 'credentialless';

                if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode) && resHeaders.location) {
                    try {
                        const next = new URL(resHeaders.location, parsed);
                        if (!['http:', 'https:'].includes(next.protocol)) throw new Error('Unsupported redirect');
                        resHeaders.location = `/lite-proxy/${encodeLiteTarget(next.toString())}`;
                    } catch {
                        return fail(502, '目标站点返回了无效的跳转地址。');
                    }
                    delete resHeaders['content-length'];
                    delete resHeaders['transfer-encoding'];
                    settled = true;
                    proxyRes.destroy();
                    res.writeHead(proxyRes.statusCode, resHeaders);
                    return res.end();
                }

                const contentType = (resHeaders['content-type'] || '').toLowerCase();
                if (contentType.includes('text/html')) {
                    delete resHeaders['content-length'];
                    const chunks = [];
                    let htmlBytes = 0;
                    proxyRes.on('data', (c) => {
                        if (settled) return;
                        htmlBytes += c.length;
                        if (htmlBytes > maxHtmlBytes) return fail(502, '页面内容过大，基础代理已停止加载。');
                        chunks.push(c);
                    });
                    proxyRes.on('end', () => {
                        if (settled || res.destroyed) return;
                        settled = true;
                        const rawHtml = Buffer.concat(chunks).toString('utf8');
                        const rewritten = rewriteHtmlForLiteProxy(rawHtml, parsed.toString());
                        resHeaders['content-type'] = 'text/html; charset=utf-8';
                        res.writeHead(proxyRes.statusCode || 200, resHeaders);
                        res.end(rewritten);
                    });
                } else {
                    res.writeHead(proxyRes.statusCode || 200, resHeaders);
                    proxyRes.pipe(res);
                }
            }
        );

        proxyReq.on('timeout', () => fail(504, '请求超时，请检查目标地址或稍后重试。'));
        proxyReq.on('error', (err) => {
            const upstream = describeUpstreamError(err);
            fail(upstream ? 502 : 502, upstream || '连接目标站点失败，请检查地址、网络或站点证书。');
        });
        req.on('aborted', () => proxyReq.destroy());
        res.on('close', () => {
            if (!res.writableEnded) {
                settled = true;
                proxyReq.destroy();
                if (proxyResponse) proxyResponse.destroy();
            }
        });

        if (req.method !== 'GET' && req.method !== 'HEAD') {
            req.pipe(proxyReq);
        } else {
            proxyReq.end();
        }
    };
}

module.exports = { createLiteProxy };
