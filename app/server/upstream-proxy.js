'use strict';

// ---------------------------------------------------------------------------
// 上游代理（网络出口）
//
// 目标：让 Aurora 的出站流量经过用户自己的 HTTP / SOCKS5 代理，
// 效果对齐桌面浏览器的"网络设置 → 手动配置代理"。
//
// 设计约束：
//   1. 零新增 npm 依赖，只用 Node 内置模块，避免影响 FPK 双架构打包；
//   2. 三条通道共用同一个 openTunnel 实现：
//        - lite-proxy      → 注入 http.Agent / https.Agent
//        - transport-fetch → 注入 http.Agent / https.Agent
//        - Scramjet(Wisp)  → 通过 wisp-js 官方的 TCPSocket 注入点
//   3. 安全模型不降级：目标 IP 仍由调用方（resolveTargetAddresses /
//      wisp 的 lookup_ip）先校验，openTunnel 只负责"怎么连过去"。
// ---------------------------------------------------------------------------

const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');

const { isNonPublicAddress, isFakeIpAddress } = require('./network-policy');

const MODES = new Set(['http', 'socks5', 'socks5h']);
const TARGET_FORMS = new Set(['ip', 'hostname']);
const FAILURE_POLICIES = new Set(['fail', 'direct']);
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_HEAD_BYTES = 16 * 1024;
const MAX_BYPASS_ENTRIES = 200;
// 出口策略版本：v2 起 CONNECT 默认使用域名而非 IP。
const PROXY_POLICY_VERSION = 2;

class ProxyError extends Error {
    constructor(message, code, detail) {
        super(message);
        this.name = 'ProxyError';
        this.code = code || 'PROXY_ERROR';
        this.detail = detail || null;
        this.isProxyError = true;
    }
}

// ---------------------------------------------------------------------------
// 1. 配置归一化
// ---------------------------------------------------------------------------
function normalizeConfig(raw) {
    const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const port = Number.parseInt(input.port, 10);
    const bypass = Array.isArray(input.bypass)
        ? input.bypass
            .map((entry) => String(entry == null ? '' : entry).trim())
            .filter(Boolean)
            .slice(0, MAX_BYPASS_ENTRIES)
        : [];
    return {
        enabled: input.enabled === true,
        mode: MODES.has(String(input.mode)) ? String(input.mode) : 'http',
        host: String(input.host == null ? '' : input.host).trim().slice(0, 253),
        port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
        username: String(input.username == null ? '' : input.username).slice(0, 200),
        password: String(input.password == null ? '' : input.password).slice(0, 200),
        bypass,
        targetForm: resolveTargetForm(input),
        onFailure: FAILURE_POLICIES.has(String(input.onFailure)) ? String(input.onFailure) : 'fail',
        proxyPolicyVersion: PROXY_POLICY_VERSION,
        connectTimeoutMs: DEFAULT_TIMEOUT_MS
    };
}

/**
 * CONNECT 里到底写域名还是写 IP。
 *
 * v1 默认写 IP（DNS pinning 最严格），但实测在真实代理环境下会大面积失败：
 * 代理只看到 IP，无法按域名规则分流；被墙或被规则拒绝的 IP 在隧道建立之后
 * 才由对端拒绝，前端看到的正是 `tls handshake eof` 这类握手期断开。
 *
 * v2 起默认写域名，与桌面浏览器配置代理时的行为一致；代理侧重新解析的
 * 风险由「本地先行校验 + 例外列表 + 私有目标直连」共同兜底。
 * 旧配置（v1 缺省）在读取时一次性迁移到 hostname，避免升级后又踩回旧坑。
 */
function resolveTargetForm(input) {
    const declared = TARGET_FORMS.has(String(input.targetForm)) ? String(input.targetForm) : '';
    const version = Number.isInteger(input.proxyPolicyVersion) ? input.proxyPolicyVersion : 1;
    if (version < PROXY_POLICY_VERSION) return 'hostname';
    return declared || 'hostname';
}

// 配置完整到可以真正使用
function isUsable(cfg) {
    return Boolean(cfg && cfg.enabled && cfg.host && cfg.port);
}

// 对外输出时永远不带密码
function toPublicJson(cfg) {
    if (!cfg) return null;
    return {
        enabled: cfg.enabled === true,
        mode: cfg.mode,
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        hasPassword: Boolean(cfg.password),
        bypass: cfg.bypass.slice(),
        targetForm: cfg.targetForm,
        proxyPolicyVersion: cfg.proxyPolicyVersion,
        onFailure: cfg.onFailure
    };
}

// 解析 OUTBOUND_PROXY 环境变量：
//   http://user:pass@192.168.1.2:7890
//   socks5://192.168.1.2:1080
//   192.168.1.2:7890
function parseProxyUrl(raw) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return null;
    let candidate = text;
    if (!/^[a-z0-9+.-]+:\/\//i.test(candidate)) candidate = `http://${candidate}`;
    try {
        const parsed = new URL(candidate);
        const mode = String(parsed.protocol || '').replace(/:$/, '').toLowerCase();
        return normalizeConfig({
            enabled: true,
            mode: mode === 'socks5h' || mode === 'socks' ? 'socks5h' : (mode === 'socks5' ? 'socks5' : 'http'),
            host: parsed.hostname.replace(/^\[|\]$/g, ''),
            port: Number.parseInt(parsed.port, 10),
            username: decodeURIComponent(parsed.username || ''),
            password: decodeURIComponent(parsed.password || '')
        });
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// 2. 例外列表（不走代理的目标）
// ---------------------------------------------------------------------------
function ipv4ToNumber(address) {
    const parts = String(address || '').split('.').map(Number);
    if (parts.length !== 4) return null;
    if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function matchesCidr(ip, cidr) {
    const [network, prefixText] = String(cidr).split('/');
    const prefix = Number.parseInt(prefixText, 10);
    const value = ipv4ToNumber(ip);
    const base = ipv4ToNumber(network);
    if (value === null || base === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
    if (prefix === 0) return true;
    return (value >>> (32 - prefix)) === (base >>> (32 - prefix));
}

function matchesWildcard(pattern, host) {
    // 只支持最简单的 * 通配，避免把用户输入当正则编译
    const parts = pattern.split('*');
    if (parts.length === 1) return pattern === host;
    if (!host.startsWith(parts[0])) return false;
    let cursor = parts[0].length;
    for (let i = 1; i < parts.length; i += 1) {
        const segment = parts[i];
        if (!segment) continue;
        const found = host.indexOf(segment, cursor);
        if (found === -1) return false;
        cursor = found + segment.length;
    }
    return parts[parts.length - 1] === '' || cursor === host.length;
}

function matchesBypass(hostname, ip, entries) {
    const host = String(hostname == null ? '' : hostname).toLowerCase().replace(/^\[|\]$/g, '');
    for (const raw of entries || []) {
        const entry = String(raw == null ? '' : raw).trim().toLowerCase();
        if (!entry) continue;
        if (entry.includes('/')) {
            if (ip && matchesCidr(String(ip), entry)) return true;
            continue;
        }
        if (entry.startsWith('*.')) {
            const suffix = entry.slice(1); // ".example.com"
            const bare = entry.slice(2);
            if (host === bare || host.endsWith(suffix)) return true;
            continue;
        }
        if (entry.includes('*')) {
            if (matchesWildcard(entry, host)) return true;
            continue;
        }
        if (host === entry) return true;
    }
    return false;
}

// 应当直连而不进代理的目标
function shouldBypass(hostname, ip, cfg) {
    const host = String(hostname == null ? '' : hostname).toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    // 目标是私有/环回地址时强制直连：代理通常到不了内网，
    // 强行转发只会把"内网设备打不开"变成"整站打不开"。
    // 只有真正的 IP 字面量才做这段判断：域名要交给调用方先解析校验
    // （lite-proxy / transport-fetch 的 pinnedLookup、wisp 的 lookup_ip），
    // 这里拿到域名时无从判断，不能当成内网处理。
    // 用户直接输入的 IP 字面量：保持严格的私网直连策略。
    if (net.isIP(host) !== 0) {
        if (isNonPublicAddress(host)) return true;
        return matchesBypass(host, ip, cfg && cfg.bypass);
    }
    // 域名解析结果落在 fake-ip 段（clash 默认 198.18.0.0/15）：本地 DNS 已被
    // 代理接管，这不是真实目标地址，必须交给代理，否则页面永远加载不出来。
    if (ip && isFakeIpAddress(ip)) return false;
    // 其余私网解析结果仍然直连，避免把内网域名推给代理。
    if (ip && net.isIP(ip) !== 0 && isNonPublicAddress(ip)) return true;
    return matchesBypass(host, ip, cfg && cfg.bypass);
}

// ---------------------------------------------------------------------------
// 3. 建连：直连 / HTTP CONNECT / SOCKS5
// ---------------------------------------------------------------------------
function connectDirect(host, port, timeoutMs) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port });
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            socket.destroy();
            reject(new ProxyError('连接目标超时', 'TARGET_TIMEOUT', `${host}:${port}`));
        }, timeoutMs || DEFAULT_TIMEOUT_MS);
        socket.once('connect', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.setTimeout(0);
            resolve(socket);
        });
        socket.once('error', (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
        });
    });
}

function authorityOf(host) {
    const text = String(host == null ? '' : host).replace(/^\[|\]$/g, '');
    return net.isIP(text) === 6 ? `[${text}]` : text;
}

/**
 * 握手结束后把已读到的字节交给消费方。
 *
 * 背景：握手期间 socket 处于 flowing 状态。直接 unshift 回 socket，
 * Readable 会立刻 emit，而此刻唯一的 data 监听器刚被移除、消费方还没接管，
 * 字节会被静默丢弃（表现为隧道建立成功但页面永远收不到第一个响应）。
 *
 * 另外，removeListener 会让 Readable 在 nextTick 里 pause，而消费方在
 * microtask 里才注册监听；此时 flowing 已是 false，`on('data')` 不会自动
 * resume，socket 就一直停在 paused 上 —— 这正是"用一会儿之后彻底卡死"的根因。
 *
 * 因此对 Wisp 这种自带取数据队列的消费方，直接把 leftover 交给它，
 * 完全不碰 socket 的流动状态；只有 http(s).Agent 这种托管式消费方
 * 才走"pause + 延迟 resume"。
 */
function deliverLeftover(socket, leftover, onLeftover) {
    if (typeof onLeftover === 'function') {
        if (leftover && leftover.length > 0) onLeftover(leftover);
        return;
    }
    if (socket.destroyed) return;
    socket.pause();
    if (leftover && leftover.length > 0) socket.unshift(leftover);
    setImmediate(() => {
        if (!socket.destroyed) socket.resume();
    });
}

function openHttpTunnel(authorityHost, port, cfg, onLeftover) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host: cfg.host, port: cfg.port });
        let settled = false;
        const fail = (err) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            reject(err);
        };
        const timer = setTimeout(
            () => fail(new ProxyError('上游代理连接超时', 'PROXY_TIMEOUT', `${cfg.host}:${cfg.port}`)),
            cfg.connectTimeoutMs || DEFAULT_TIMEOUT_MS
        );
        socket.once('error', (err) => {
            clearTimeout(timer);
            fail(new ProxyError(
                `无法连接上游代理: ${err.code || err.message}`,
                'PROXY_UNREACHABLE',
                `${cfg.host}:${cfg.port}`
            ));
        });
        // 代理可能在回复 CONNECT 之前就关闭连接（ACL 拒绝、进程退出、
        // 不支持该目标的地址族等）。没有这一条，Promise 会永久悬挂，
        // 请求只能等上游超时才失败。
        socket.once('close', () => {
            clearTimeout(timer);
            fail(new ProxyError(
                '上游代理在建立隧道前关闭了连接',
                'PROXY_CLOSED',
                `${cfg.host}:${cfg.port}`
            ));
        });
        socket.once('connect', () => {
            clearTimeout(timer);
            const authority = `${authorityOf(authorityHost)}:${port}`;
            let head = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n`;
            if (cfg.username) {
                const token = Buffer.from(`${cfg.username}:${cfg.password || ''}`, 'utf8').toString('base64');
                head += `Proxy-Authorization: Basic ${token}\r\n`;
            }
            socket.write(`${head}\r\n`);

            let buffered = Buffer.alloc(0);
            const onData = (chunk) => {
                buffered = Buffer.concat([buffered, chunk]);
                if (buffered.length > MAX_HEAD_BYTES) {
                    return fail(new ProxyError('上游代理响应头过大', 'PROXY_BAD_RESPONSE'));
                }
                const end = buffered.indexOf('\r\n\r\n');
                if (end === -1) return;
                socket.removeListener('data', onData);

                const statusLine = buffered.subarray(0, buffered.indexOf('\r\n')).toString('latin1');
                const code = Number.parseInt(String(statusLine).split(' ')[1], 10);
                const leftover = buffered.subarray(end + 4);
                // CONNECT 成功后代理可能已开始转发目标数据，必须原样塞回，
                // 否则会静默丢掉隧道里的前几个字节（TLS 握手直接失败）。
                if (leftover.length > 0) socket.unshift(leftover);

                if (code === 407) {
                    return fail(new ProxyError(
                        '上游代理要求认证（407），请填写用户名与密码',
                        'PROXY_AUTH_REQUIRED',
                        authority
                    ));
                }
                if (code !== 200) {
                    return fail(new ProxyError(
                        `上游代理拒绝连接到 ${authority}（HTTP ${code || '???'}）`,
                        'PROXY_CONNECT_REFUSED',
                        authority
                    ));
                }
                settled = true;
                socket.setTimeout(0);
                deliverLeftover(socket, leftover, onLeftover);
                resolve(socket);
            };
            socket.on('data', onData);
        });
    });
}

function ipv6Bytes(address) {
    const text = String(address).replace(/^\[|\]$/g, '').split('%')[0];
    const halves = text.split('::');
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    const words = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right]
        .map((part) => Number.parseInt(part || '0', 16) & 0xffff);
    const bytes = Buffer.alloc(16);
    for (let i = 0; i < 8; i += 1) {
        bytes.writeUInt16BE(words[i] || 0, i * 2);
    }
    return bytes;
}

function openSocks5Tunnel(targetHost, port, cfg, onLeftover) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host: cfg.host, port: cfg.port });
        let settled = false;
        let state = 'greeting';
        let buffered = Buffer.alloc(0);
        const fail = (err) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            reject(err);
        };
        const timer = setTimeout(
            () => fail(new ProxyError('SOCKS5 握手超时', 'PROXY_TIMEOUT', `${cfg.host}:${cfg.port}`)),
            cfg.connectTimeoutMs || DEFAULT_TIMEOUT_MS
        );
        socket.once('error', (err) => {
            clearTimeout(timer);
            fail(new ProxyError(
                `无法连接 SOCKS5 代理: ${err.code || err.message}`,
                'PROXY_UNREACHABLE',
                `${cfg.host}:${cfg.port}`
            ));
        });
        socket.once('close', () => {
            clearTimeout(timer);
            fail(new ProxyError(
                'SOCKS5 代理在握手完成前关闭了连接',
                'PROXY_CLOSED',
                `${cfg.host}:${cfg.port}`
            ));
        });

        const sendConnectRequest = () => {
            const host = String(targetHost).replace(/^\[|\]$/g, '');
            const family = net.isIP(host);
            let address;
            if (family === 4) {
                address = Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map(Number))]);
            } else if (family === 6) {
                address = Buffer.concat([Buffer.from([0x04]), ipv6Bytes(host)]);
            } else {
                const name = Buffer.from(host, 'utf8');
                address = Buffer.concat([Buffer.from([0x03, name.length]), name]);
            }
            const portBytes = Buffer.alloc(2);
            portBytes.writeUInt16BE(port, 0);
            socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBytes]));
        };

        socket.once('connect', () => {
            clearTimeout(timer);
            socket.write(Buffer.from(cfg.username ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
        });

        const onData = (chunk) => {
            buffered = Buffer.concat([buffered, chunk]);
            if (buffered.length > MAX_HEAD_BYTES) {
                return fail(new ProxyError('SOCKS5 响应异常', 'PROXY_BAD_RESPONSE'));
            }

            if (state === 'greeting') {
                if (buffered.length < 2) return;
                const method = buffered[1];
                buffered = buffered.subarray(2);
                if (method === 0xff) {
                    return fail(new ProxyError('SOCKS5 代理不接受任何可用的认证方式', 'PROXY_AUTH_REQUIRED'));
                }
                if (method === 0x02) {
                    const user = Buffer.from(cfg.username || '', 'utf8');
                    const pass = Buffer.from(cfg.password || '', 'utf8');
                    socket.write(Buffer.concat([
                        Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass
                    ]));
                    state = 'auth';
                    return;
                }
                state = 'connect';
                sendConnectRequest();
                return;
            }

            if (state === 'auth') {
                if (buffered.length < 2) return;
                if (buffered[1] !== 0x00) {
                    return fail(new ProxyError('SOCKS5 用户名或密码错误', 'PROXY_AUTH_REJECTED'));
                }
                buffered = buffered.subarray(2);
                state = 'connect';
                sendConnectRequest();
                return;
            }

            if (state === 'connect') {
                if (buffered.length < 5) return;
                const reply = buffered[1];
                if (reply !== 0x00) {
                    return fail(new ProxyError(
                        `SOCKS5 连接目标失败（code ${reply}）`,
                        'PROXY_CONNECT_REFUSED',
                        `${targetHost}:${port}`
                    ));
                }
                const addressType = buffered[3];
                let headerLength;
                if (addressType === 0x01) headerLength = 4 + 4 + 2;
                else if (addressType === 0x04) headerLength = 4 + 16 + 2;
                else if (addressType === 0x03) headerLength = 5 + buffered[4] + 2;
                else return fail(new ProxyError('SOCKS5 返回了未知地址类型', 'PROXY_BAD_RESPONSE'));
                if (buffered.length < headerLength) return;

                socket.removeListener('data', onData);
                const leftover = buffered.subarray(headerLength);
                settled = true;
                socket.setTimeout(0);
                deliverLeftover(socket, leftover, onLeftover);
                resolve(socket);
            }
        };
        socket.on('data', onData);
    });
}

/**
 * 计算写进 CONNECT / SOCKS5 请求里的目标。
 *
 * - hostname：把域名交给代理解析（v2 默认），代理可按域名规则分流，
 *   也避免本地解析出的 IP 在代理出口不可达。
 * - ip：只把已校验的 IP 交出去，代理无法被 DNS 污染带偏；但 IPv6 字面量
 *   在多数 HTTP 代理上支持很差（CONNECT [::1]:443 常被直接断开），
 *   因此 IPv6 目标自动回退成域名。
 */
function connectAuthority(host, targetIp, cfg) {
    if (!cfg || cfg.targetForm !== 'ip') return host;
    if (net.isIP(targetIp) === 6 && net.isIP(host) === 0) return host;
    return targetIp;
}

/**
 * 统一建连入口。三条代理通道都走这里。
 * @param {string} hostname  目标域名
 * @param {number} port      目标端口
 * @param {string|null} verifiedIp 调用方已经校验过的目标 IP（DNS pinning）
 * @param {object} cfg       normalizeConfig 的结果
 */
async function openTunnel(hostname, port, verifiedIp, cfg, onLeftover) {
    const host = String(hostname == null ? '' : hostname).replace(/^\[|\]$/g, '');
    const targetIp = verifiedIp || host;
    const numericPort = Number.parseInt(port, 10);

    if (!isUsable(cfg) || shouldBypass(host, targetIp, cfg)) {
        return connectDirect(targetIp, numericPort, cfg && cfg.connectTimeoutMs);
    }

    const authority = connectAuthority(host, targetIp, cfg);

    try {
        if (cfg.mode === 'http') {
            return await openHttpTunnel(authority, numericPort, cfg, onLeftover);
        }
        return await openSocks5Tunnel(cfg.mode === 'socks5h' ? host : authority, numericPort, cfg, onLeftover);
    } catch (err) {
        if (cfg.onFailure === 'direct') {
            return connectDirect(targetIp, numericPort, cfg.connectTimeoutMs);
        }
        throw err;
    }
}

// ---------------------------------------------------------------------------
// 4. 适配器 A：http.Agent / https.Agent（lite-proxy、transport-fetch 使用）
// ---------------------------------------------------------------------------
class ProxiedHttpAgent extends http.Agent {
    constructor(cfg) {
        super({
            keepAlive: true,
            keepAliveMsecs: 15000,
            maxSockets: 32,
            maxFreeSockets: 4,
            // 空闲连接 45s 后关闭：经代理的 CONNECT 隧道一旦半死，
            // keepAlive 复用会让请求一直挂着（表现为用一会儿就整体卡住）。
            timeout: 45000
        });
        this.proxyConfig = cfg;
    }

    createConnection(options, callback) {
        // auroraTargetIp 由 lite-proxy / transport-fetch 传入，已经过私网校验，
        // 与它们原本的 pinnedLookup 是同一批地址，避免代理侧重新解析。
        openTunnel(options.host, options.port, options.auroraTargetIp, this.proxyConfig)
            .then((socket) => callback(null, socket))
            .catch((err) => callback(err));
    }
}

class ProxiedHttpsAgent extends https.Agent {
    constructor(cfg) {
        super({
            keepAlive: true,
            keepAliveMsecs: 15000,
            maxSockets: 32,
            maxFreeSockets: 4,
            // 空闲连接 45s 后关闭：经代理的 CONNECT 隧道一旦半死，
            // keepAlive 复用会让请求一直挂着（表现为用一会儿就整体卡住）。
            timeout: 45000
        });
        this.proxyConfig = cfg;
    }

    createConnection(options, callback) {
        openTunnel(options.host, options.port, options.auroraTargetIp, this.proxyConfig)
            .then((raw) => {
                const servername = net.isIP(options.host) ? undefined : options.host;
                const secure = tls.connect(
                    { socket: raw, servername, rejectUnauthorized: true },
                    () => callback(null, secure)
                );
                secure.once('error', (err) => callback(err));
            })
            .catch((err) => callback(err));
    }
}

function createAgentSet(cfg) {
    return {
        'http:': new ProxiedHttpAgent(cfg),
        'https:': new ProxiedHttpsAgent(cfg)
    };
}

function destroyAgentSet(agents) {
    if (!agents) return;
    for (const agent of Object.values(agents)) {
        try { agent.destroy(); } catch { /* 关闭失败不影响主流程 */ }
    }
}

// ---------------------------------------------------------------------------
// 5. 适配器 B：wisp-js 的 TCPSocket 注入点
//
// wisp 的 create_stream 顺序是：
//   new SocketImpl(hostname, port)  →  lookup_ip()  →  filter 校验  →  connect(ip)
// 所以 connect() 拿到的 ip 一定是校验过的，DNS pinning 语义完全保留。
// ---------------------------------------------------------------------------
class ByteQueue {
    constructor(maxSize) {
        this.maxSize = maxSize;
        this.items = [];
        this.waiters = [];
        this.closed = false;
    }

    get size() {
        return this.items.length;
    }

    put(chunk) {
        if (this.closed) return;
        if (this.waiters.length > 0) {
            this.waiters.shift()(chunk);
            return;
        }
        this.items.push(chunk);
    }

    get() {
        if (this.items.length > 0) return Promise.resolve(this.items.shift());
        if (this.closed) return Promise.resolve(null);
        return new Promise((resolve) => this.waiters.push(resolve));
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        while (this.waiters.length > 0) this.waiters.shift()(null);
    }
}

function makeProxiedSocketClass(getConfig) {
    return class AuroraProxiedTCPSocket {
        constructor(hostname, port) {
            this.hostname = hostname;
            this.port = port;
            this.socket = null;
            this.paused = false;
            this.connected = false;
            this.recv_buffer_size = 128;
            this.data_queue = new ByteQueue(this.recv_buffer_size);
        }

        async connect(ipOverride = null) {
            // 每次建连都读当前配置，因此设置保存后无需重启、无需重载内核。
            const cfg = typeof getConfig === 'function' ? getConfig() : getConfig;

            // 握手期间已读到的字节直接进本流队列，完全不依赖 socket 的
            // paused/flowing 状态。走 Agent 那条路才会用到 pause + 延迟 resume，
            // 这里如果用同一套，会与 Wisp 自己的 pause()/resume() 抢状态，
            // 一旦 socket 停在 paused 上，recv() 就永远等不到数据 —— 页面直接卡死。
            const socket = await openTunnel(this.hostname, this.port, ipOverride, cfg, (bytes) => {
                this.data_queue.put(bytes);
            });
            this.socket = socket;
            this.connected = true;
            this.paused = false;
            try { socket.setNoDelay(true); } catch { /* 某些包装 socket 不支持 */ }

            // 经上游代理时链路多了一跳，容易出现半开连接：对端已经消失，
            // 本端却收不到 FIN，recv() 会一直等下去，整条 Wisp 流和页面一起卡住。
            // 空闲超过阈值就主动断开，让 recv() 返回 null，由 Wisp 正常收尾。
            const idleMs = Number(cfg && cfg.idleTimeoutMs) || 180000;
            try {
                socket.setTimeout(idleMs, () => {
                    this.data_queue.close();
                    try { socket.destroy(); } catch { /* 忽略 */ }
                    this.socket = null;
                });
            } catch { /* 忽略 */ }

            socket.on('data', (chunk) => {
                this.data_queue.put(chunk);
                if (this.data_queue.size >= this.recv_buffer_size && !this.paused) {
                    try { socket.pause(); } catch { /* 忽略 */ }
                    this.paused = true;
                }
            });
            socket.on('error', () => this.data_queue.close());
            socket.on('end', () => this.data_queue.close());
            socket.on('close', () => {
                this.data_queue.close();
                this.socket = null;
            });
            return socket;
        }

        recv() {
            return this.data_queue.get();
        }

        send(data) {
            return new Promise((resolve) => {
                if (!this.socket) return resolve();
                this.socket.write(data, () => resolve());
            });
        }

        close() {
            if (this.socket) {
                try { this.socket.setTimeout(0); } catch { /* 忽略 */ }
                try { this.socket.end(); this.socket.destroy(); } catch { /* 忽略 */ }
                this.socket = null;
            }
            this.paused = false;
            this.data_queue.close();
        }

        pause() {
            if (this.socket && !this.paused) {
                try { this.socket.pause(); } catch { /* 忽略 */ }
                this.paused = true;
            }
        }

        resume() {
            if (this.socket && this.paused) {
                try { this.socket.resume(); } catch { /* 忽略 */ }
                this.paused = false;
            }
        }
    };
}

// ---------------------------------------------------------------------------
// 6. 连通性自检
// ---------------------------------------------------------------------------
async function probeThroughTunnel(cfg, target) {
    const hostname = target.hostname;
    const port = target.port;
    const startedAt = Date.now();
    const socket = await openTunnel(hostname, port, null, cfg);
    return await new Promise((resolve, reject) => {
        let buffered = Buffer.alloc(0);
        const done = (err, result) => {
            try { socket.destroy(); } catch { /* 忽略 */ }
            clearTimeout(timer);
            if (err) reject(err);
            else resolve(result);
        };
        const timer = setTimeout(
            () => done(new ProxyError('目标无响应（隧道已建立但读不到响应）', 'TARGET_TIMEOUT', hostname)),
            5000
        );
        socket.once('error', (err) => done(err));
        socket.write(
            `HEAD ${target.path || '/'} HTTP/1.1\r\nHost: ${hostname}\r\n` +
            'User-Agent: Aurora-ProxyCheck/1.0\r\nConnection: close\r\n\r\n'
        );
        socket.on('data', (chunk) => {
            buffered = Buffer.concat([buffered, chunk]);
            const end = buffered.indexOf('\r\n');
            if (end === -1) {
                if (buffered.length > MAX_HEAD_BYTES) done(new ProxyError('响应异常', 'PROXY_BAD_RESPONSE'));
                return;
            }
            const statusLine = buffered.subarray(0, end).toString('latin1');
            const status = Number.parseInt(String(statusLine).split(' ')[1], 10);
            done(null, { status, elapsedMs: Date.now() - startedAt });
        });
    });
}

/**
 * 在隧道上真正做一次 TLS 握手。
 *
 * 只用 HTTP 探测无法覆盖 Scramjet 的实际路径：Epoxy 是在 Wisp 流上自己完成
 * TLS 握手的，代理只放行 80 而拦掉 443 时，自检会显示"正常"、浏览器却报
 * `tls handshake eof`。这里把 443 也算进自检。
 */
async function probeTlsThroughTunnel(cfg, target) {
    const startedAt = Date.now();
    const socket = await openTunnel(target.hostname, target.port, null, cfg);
    return await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err, result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { socket.destroy(); } catch { /* 忽略 */ }
            if (err) reject(err);
            else resolve(result);
        };
        const timer = setTimeout(
            () => finish(new ProxyError('TLS 握手超时（隧道已建立但握手中断）', 'TLS_TIMEOUT', target.hostname)),
            8000
        );
        socket.once('error', (err) => finish(new ProxyError(
            `TLS 握手前连接中断：${err.code || err.message}`,
            'TLS_EOF',
            target.hostname
        )));
        const secure = tls.connect(
            { socket, servername: target.hostname, rejectUnauthorized: true },
            () => finish(null, { protocol: secure.getProtocol(), elapsedMs: Date.now() - startedAt })
        );
        secure.once('error', (err) => finish(new ProxyError(
            `TLS 握手失败：${err.message}`,
            err.code === 'ECONNRESET' ? 'TLS_EOF' : 'TLS_FAILED',
            target.hostname
        )));
    });
}

async function testConnectivity(cfg, target) {
    const httpTarget = {
        hostname: (target && target.hostname) || 'cp.cloudflare.com',
        port: (target && target.port) || 80,
        path: (target && target.path) || '/'
    };
    const tlsTarget = { hostname: httpTarget.hostname, port: 443 };

    if (!isUsable(cfg)) {
        return { ok: false, code: 'PROXY_DISABLED', message: '上游代理未启用或地址不完整' };
    }
    let via = 'direct';
    if (!shouldBypass(httpTarget.hostname, null, cfg)) {
        via = cfg.mode === 'http' ? 'http' : cfg.mode;
    }

    let httpResult;
    try {
        httpResult = await probeThroughTunnel(cfg, httpTarget);
    } catch (err) {
        return {
            ok: false,
            code: err && err.code ? err.code : 'PROXY_ERROR',
            via,
            targetForm: cfg.targetForm,
            detail: err && err.detail ? err.detail : null,
            message: err && err.message ? err.message : '未知错误'
        };
    }

    let tlsResult;
    try {
        tlsResult = await probeTlsThroughTunnel(cfg, tlsTarget);
    } catch (err) {
        return {
            ok: false,
            code: (err && err.code) || 'TLS_FAILED',
            via,
            targetForm: cfg.targetForm,
            httpStatus: httpResult.status,
            httpElapsedMs: httpResult.elapsedMs,
            detail: err && err.detail ? err.detail : null,
            message:
                `隧道已建立（HTTP ${httpResult.status}），但 ${tlsTarget.hostname}:443 的 TLS 握手失败：` +
                `${err && err.message ? err.message : '未知错误'}。` +
                (cfg.targetForm === 'ip'
                    ? '当前 CONNECT 使用 IP，部分代理会拒绝或无法按域名分流，建议改用「域名解析」。'
                    : '请确认代理放行了 443 端口，且该目标在代理出口可达。')
        };
    }

    return {
        ok: true,
        code: 'OK',
        via,
        targetForm: cfg.targetForm,
        status: httpResult.status,
        elapsedMs: httpResult.elapsedMs + tlsResult.elapsedMs,
        httpStatus: httpResult.status,
        tlsProtocol: tlsResult.protocol,
        message:
            `连通：HTTP ${httpResult.status}（${httpResult.elapsedMs} ms）、` +
            `TLS ${tlsResult.protocol}（${tlsResult.elapsedMs} ms），CONNECT 使用${
                cfg.targetForm === 'ip' ? ' IP' : '域名'}`
    };
}

module.exports = {
    ProxyError,
    normalizeConfig,
    isUsable,
    toPublicJson,
    parseProxyUrl,
    matchesBypass,
    shouldBypass,
    openTunnel,
    createAgentSet,
    destroyAgentSet,
    makeProxiedSocketClass,
    testConnectivity
};
