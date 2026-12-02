'use strict';

const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const { URL } = require('url');
const { resolveTargetAddresses } = require('./network-policy');

const MAX_META_BYTES = 1024 * 1024;
const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
const MAX_UPSTREAM_HEADER_SIZE = 256 * 1024;
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);
const VALID_METHOD_RE = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/;
const STRIP_REQUEST_HEADERS = new Set([
    'host',
    'connection',
    'keep-alive',
    'transfer-encoding',
    'upgrade',
    'proxy-connection',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'accept-encoding',
    'content-length'
]);
const STRIP_RESPONSE_HEADERS = new Set([
    'connection',
    'keep-alive',
    'transfer-encoding',
    'upgrade',
    'proxy-connection'
]);

function sendJsonError(res, status, error, code) {
    if (res.headersSent) return;
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify({ error, code }));
}

function readBinaryEnvelope(req, { maxMetaBytes = MAX_META_BYTES, maxBodyBytes = MAX_REQUEST_BODY_BYTES } = {}) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let totalBytes = 0;
        let settled = false;
        const fail = (status, code, message) => {
            if (settled) return;
            settled = true;
            const err = new Error(message);
            err.status = status;
            err.code = code;
            reject(err);
        };

        req.on('data', (chunk) => {
            if (settled) return;
            totalBytes += chunk.length;
            if (totalBytes > 4 + maxMetaBytes + maxBodyBytes) {
                fail(413, 'PAYLOAD_TOO_LARGE', '请求体过大');
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('error', (err) => fail(400, 'READ_ERROR', err.message || '读取请求失败'));
        req.on('aborted', () => fail(499, 'CLIENT_ABORTED', '客户端已取消请求'));
        req.on('end', () => {
            if (settled) return;
            const buf = Buffer.concat(chunks, totalBytes);
            if (buf.length < 4) {
                return fail(400, 'INVALID_ENVELOPE', '缺少请求头帧');
            }
            const metaLen = buf.readUInt32BE(0);
            if (metaLen <= 0 || metaLen > maxMetaBytes || buf.length < 4 + metaLen) {
                return fail(400, 'INVALID_ENVELOPE', '请求元信息格式无效');
            }
            let meta;
            try {
                meta = JSON.parse(buf.subarray(4, 4 + metaLen).toString('utf8'));
            } catch {
                return fail(400, 'INVALID_META_JSON', '请求元信息 JSON 解析失败');
            }
            const body = buf.subarray(4 + metaLen);
            if (body.length > maxBodyBytes) {
                return fail(413, 'PAYLOAD_TOO_LARGE', '请求体超过限制');
            }
            settled = true;
            resolve({ meta, body });
        });
    });
}

function buildUpstreamHeaders(rawHeaders, parsedUrl, bodyLen, method) {
    const out = {};
    const cookies = [];
    if (Array.isArray(rawHeaders)) {
        for (const pair of rawHeaders) {
            if (!Array.isArray(pair) || pair.length < 2) continue;
            const key = String(pair[0] || '').trim();
            if (!key || /[\r\n:]/.test(key)) continue;
            const lower = key.toLowerCase();
            if (STRIP_REQUEST_HEADERS.has(lower)) continue;
            const val = String(pair[1] == null ? '' : pair[1]).replace(/[\r\n]+/g, ' ');
            if (lower === 'cookie') {
                if (val) cookies.push(val);
                continue;
            }
            if (Object.prototype.hasOwnProperty.call(out, lower)) {
                out[lower] = Array.isArray(out[lower]) ? [...out[lower], val] : [out[lower], val];
            } else {
                out[lower] = val;
            }
        }
    }
    if (cookies.length > 0) {
        out.cookie = cookies.join('; ');
    }
    out.host = parsedUrl.host;
    out['accept-encoding'] = 'gzip, br, deflate';
    if (parsedUrl.protocol === 'http:') {
        out.connection = 'close';
    }
    if (!out['user-agent']) {
        out['user-agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    }
    if (bodyLen > 0 || method === 'POST' || method === 'PUT' || method === 'PATCH') {
        out['content-length'] = String(bodyLen);
    }
    return out;
}

function normalizeResponseHeaders(rawHeaders, decompressed) {
    const pairs = [];
    if (!Array.isArray(rawHeaders)) return pairs;
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
        const name = String(rawHeaders[i] || '');
        const value = String(rawHeaders[i + 1] == null ? '' : rawHeaders[i + 1]);
        const lower = name.toLowerCase();
        if (STRIP_RESPONSE_HEADERS.has(lower)) continue;
        if (decompressed && (lower === 'content-encoding' || lower === 'content-length')) continue;
        pairs.push([name, value]);
    }
    return pairs;
}

function createDecompressor(contentEncoding) {
    const enc = String(contentEncoding || '').trim().toLowerCase();
    if (!enc || enc === 'identity') return null;
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.createGunzip();
    if (enc === 'br') return zlib.createBrotliDecompress();
    if (enc === 'deflate') return zlib.createInflate();
    return null;
}

function encodeMetaFrame(meta) {
    const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
    const frame = Buffer.allocUnsafe(4 + metaBuf.length);
    frame.writeUInt32BE(metaBuf.length, 0);
    metaBuf.copy(frame, 4);
    return frame;
}

function createTransportFetchHandler({
    timeoutMs = 25000,
    dnsTimeoutMs = 5000,
    allowPrivateNetworkProxy = false,
    resolveTarget = resolveTargetAddresses,
    getAgent = null
} = {}) {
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
        return `上游代理访问失败：${err.message || code}${detail}。请检查「设置 → 网络出口」中的代理地址。`;
    };
    return async function handleTransportFetch(req, res) {
        if (req.method !== 'POST') {
            return sendJsonError(res, 405, 'Method Not Allowed', 'METHOD_NOT_ALLOWED');
        }

        let envelope;
        try {
            envelope = await readBinaryEnvelope(req);
        } catch (err) {
            return sendJsonError(res, err.status || 400, err.message || '请求解析失败', err.code || 'BAD_REQUEST');
        }

        const { meta, body } = envelope;
        if (!meta || typeof meta !== 'object' || typeof meta.url !== 'string') {
            return sendJsonError(res, 400, '缺少目标地址', 'INVALID_URL');
        }

        let parsed;
        try {
            parsed = new URL(meta.url);
        } catch {
            return sendJsonError(res, 400, '目标地址格式无效', 'INVALID_URL');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return sendJsonError(res, 400, '仅支持 HTTP/HTTPS 目标地址', 'UNSUPPORTED_PROTOCOL');
        }

        const method = String(meta.method || 'GET').toUpperCase();
        if (!VALID_METHOD_RE.test(method) || method.length > 24) {
            return sendJsonError(res, 400, '不支持的 HTTP 方法', 'INVALID_METHOD');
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
                    dnsTimer = setTimeout(
                        () => reject(Object.assign(new Error('目标域名解析超时'), { code: 'TARGET_DNS_TIMEOUT' })),
                        dnsTimeoutMs
                    );
                })
            ]);
        } catch (err) {
            const privateTarget = err && err.code === 'PRIVATE_NETWORK_DISABLED';
            const timedOut = err && err.code === 'TARGET_DNS_TIMEOUT';
            return sendJsonError(
                res,
                privateTarget ? 403 : timedOut ? 504 : 502,
                privateTarget
                    ? '局域网目标访问已关闭。请在 Aurora 设置的“安全与访问控制”中开启后重试。'
                    : timedOut
                        ? '目标域名解析超时，请检查 DNS 或稍后重试。'
                        : '目标域名解析失败，请检查地址或 DNS。',
                err && err.code ? err.code : 'TARGET_DNS_FAILED'
            );
        } finally {
            clearTimeout(dnsTimer);
        }

        if (req.aborted || res.destroyed) return;

        const isHttps = parsed.protocol === 'https:';
        const client = isHttps ? https : http;
        const sendBody = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : body;
        const upstreamHeaders = buildUpstreamHeaders(meta.headers, parsed, sendBody.length, method);

        await new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (!done) {
                    done = true;
                    resolve();
                }
            };

            const requestOptions = {
                protocol: parsed.protocol,
                hostname: parsed.hostname,
                port: parsed.port || (isHttps ? 443 : 80),
                path: `${parsed.pathname}${parsed.search}`,
                method,
                headers: upstreamHeaders,
                lookup: targetResolution.lookup,
                // 交给自定义 agent 的目标 IP：与 lookup 用的是同一批已校验地址，
                // 使「上游代理」模式下 DNS pinning 语义保持一致。
                auroraTargetIp: targetResolution.addresses && targetResolution.addresses[0]
                    ? targetResolution.addresses[0].address
                    : undefined,
                agent: pickAgent(parsed.protocol),
                maxHeaderSize: MAX_UPSTREAM_HEADER_SIZE
            };
            if (isHttps) {
                const sniHost = parsed.hostname.replace(/^\[|\]$/g, '');
                if (net.isIP(sniHost) === 0) {
                    requestOptions.servername = sniHost;
                }
            }

            const upstreamReq = client.request(requestOptions, (upstreamRes) => {
                clearTimeout(headerTimer);
                const status = upstreamRes.statusCode || 502;
                const statusText = upstreamRes.statusMessage || '';
                const hasNoBody = method === 'HEAD' || NULL_BODY_STATUSES.has(status);
                const decompressor = hasNoBody ? null : createDecompressor(upstreamRes.headers['content-encoding']);
                const responseHeaders = normalizeResponseHeaders(upstreamRes.rawHeaders, Boolean(decompressor));

                res.writeHead(200, {
                    'Content-Type': 'application/octet-stream',
                    'Cache-Control': 'no-store',
                    'X-Accel-Buffering': 'no'
                });
                res.write(encodeMetaFrame({ status, statusText, headers: responseHeaders }));

                if (hasNoBody) {
                    upstreamRes.resume();
                    res.end();
                    finish();
                    return;
                }

                const stream = decompressor ? upstreamRes.pipe(decompressor) : upstreamRes;
                const onStreamError = () => {
                    if (!res.writableEnded) res.destroy();
                    finish();
                };
                upstreamRes.on('error', onStreamError);
                if (decompressor) decompressor.on('error', onStreamError);
                res.on('close', () => {
                    upstreamReq.destroy();
                    finish();
                });
                stream.on('end', finish);
                stream.pipe(res);
            });

            const headerTimer = setTimeout(() => {
                upstreamReq.destroy(Object.assign(new Error('上游响应超时'), { code: 'UPSTREAM_TIMEOUT' }));
            }, timeoutMs);

            upstreamReq.on('error', (err) => {
                clearTimeout(headerTimer);
                const timedOut = err && (err.code === 'UPSTREAM_TIMEOUT' || err.code === 'ETIMEDOUT');
                const upstreamFailure = describeUpstreamError(err);
                if (!res.headersSent) {
                    if (upstreamFailure) {
                        sendJsonError(res, 502, upstreamFailure, err.code || 'PROXY_ERROR');
                    } else {
                        sendJsonError(
                            res,
                            timedOut ? 504 : 502,
                            timedOut ? '上游服务响应超时' : `上游连接失败: ${err.message || 'unknown'}`,
                            timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR'
                        );
                    }
                } else if (!res.writableEnded) {
                    res.destroy();
                }
                finish();
            });

            req.on('close', () => {
                if (!res.writableEnded) {
                    clearTimeout(headerTimer);
                    upstreamReq.destroy();
                    finish();
                }
            });

            if (sendBody.length > 0) {
                upstreamReq.write(sendBody);
            }
            upstreamReq.end();
        });
    };
}

module.exports = {
    MAX_META_BYTES,
    MAX_UPSTREAM_HEADER_SIZE,
    buildUpstreamHeaders,
    normalizeResponseHeaders,
    encodeMetaFrame,
    createTransportFetchHandler
};
