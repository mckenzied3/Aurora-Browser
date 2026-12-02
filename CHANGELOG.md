# 更新日志

## [未发布]

### 首次访问与缓存优化（1.0.44）

- **修复首次打开回退轻量内核**：首次安装/升级后 Service Worker 常已 `activated` 但尚未接管当前页面（`controller` 为 `null`）。仅等 `controllerchange` 在慢链路上会超时并回退 lite —— 用户感知就是"第一次打开很卡"。现检测到未接管时主动重载一次页面让 SW 生效，用 `sessionStorage` 防止死循环。
- **导航时等待内核的时间从 4.5 秒放宽到 25 秒**：公网访问时内核首次要下载约 813 KB（br），4.5 秒必然不够，会直接判失败并回退。
- **静态资源加 `immutable`**：浏览器在 `max-age` 内跳过 revalidate，省掉每个资源一次 304 往返。

限速实测（1.5 Mbps / 200 ms RTT）：
| 场景 | 就绪耗时 | 传输量 |
|---|---|---|
| 首次（SW 冷启动） | 9.3 s | 813 KB |
| 再次访问（缓存命中） | **1.27 s** | **59 KB** |

### 修复内核脚本执行乱序（1.0.43）

- **修复 `globalThis.$scramjet is undefined` 导致 Scramjet 永远起不来**：动态插入的 `<script>` 默认 `async = true`，执行顺序取决于下载完成顺序而非插入顺序。并行加载时 `controller.api.js`、`scramjet-utils.js` 会跑在 `scramjet.js` 前面，解构 `globalThis.$scramjet` 直接抛 `TypeError: Cannot destructure property 'CookieJar' of ... as it is undefined`，`$scramjetController` 因此未定义，内核启动失败并回退轻量内核。
  - 给动态脚本设置 `script.async = false`：**下载仍然并行，执行严格按插入顺序**。
  - 连接自检里表现为「Service Worker: 异常」，但真正原因是上面的脚本乱序（SW 本身注册正常）。

限速实测（1.5 Mbps / 200 ms RTT）：`$scramjet`、`$scramjetController` 均为 object，零错误，`example.com` 正确走 Scramjet，就绪 8.7 秒。

### 启动超时链修正（1.0.42）

上一版的并行加载引入了两个被硬编码的短超时，在慢链路上会把内核启动直接打断：

- **`loadScriptTag` 内部单脚本上限仍是 4 秒**：并行加载时 683 KB 的环氧模块抢占带宽，小脚本实际下载时间被拉长，4 秒到点后被 `script.remove()` 摘掉，结果 `$scramjetController` 未定义，内核启动失败并回退轻量内核。上限提高到 20 秒。
- **`bootScramjet` 外层总超时仍是 12 秒**：小于单资源超时，资源没下完就被整体砍掉。提高到 45 秒。

限速实测（1.5 Mbps / 200 ms RTT，接近跨公网访问家庭 NAS）：就绪时间从「40 秒未就绪、回退 lite」变为 **8.7 秒正常就绪**，`example.com` 正确走 Scramjet。

### 启动与加载性能（1.0.41）

实测定位到卡顿的三个来源，全部修掉：

- **静态资源从未压缩**：外壳 `index.html` 207 KB、`scramjet.js` 227 KB、`epoxy/index.mjs` **1.7 MB**，首次访问要传约 2.2 MB。新增 brotli / gzip 协商压缩（带 mtime 缓存，只压一次），同一组资源降到 **813 KB（-63%）**：
  | 资源 | 原始 | br |
  |---|---|---|
  | index.html | 207 KB | 45.6 KB |
  | scramjet.js | 227 KB | 84.4 KB |
  | epoxy/index.mjs | 1.7 MB | 684 KB |
- **内核加载是四个串行 `await`**：`scramjet.js` → `controller.api.js` → `scramjet-utils.js` → `epoxy`，等于把 4 个网络往返叠起来。改为 `Promise.all` 并行，彼此无依赖。
- **Epoxy 模块 4 秒超时必然失败**：1.7 MB 的模块在慢链路上要 5–11 秒，导致首次 boot 抛「Epoxy 模块超时」再整体重试，用户感知到的就是"打开要等很久"。超时放宽到 20 秒，配合并行与压缩后不再触发。

本机实测 Scramjet 就绪：**9 s → 1.03 s**。

### 移除 Cloudflare 挑战拦截（1.0.40）

- **撤销上一版的挑战拦截**：把 `cf-mitigated: challenge` 直接替换成说明页是错的 —— 该响应头只表示"这是一次挑战"，不代表挑战会失败。IP 干净时 Managed Challenge 常在 1~2 秒内自动通过并 reload，拦截等于主动把本来能过的站点挡死。这是用「检测」冒充「判定」。
- 现在 **完全不干预**：挑战页与其子请求原样透传给浏览器，由 Cloudflare 自己完成验证。既不放行可疑内容，也不改写正常响应。
- 同步移除 Service Worker 的挑战识别、外壳页的提示条与相关 DOM/CSS（之前依赖 `tab.loading` 判定，而挑战页加载完成后该值即为 false，提示实际上永远不会触发，属无效代码）。
- 基础代理通道同样移除了服务端的挑战替换逻辑。

### 代理模式下的 DNS 误判修复（1.0.39）

- **修复「访问 YouTube 等站点直接卡死/页面空白」**：根因不是崩溃，而是目标域名被误判为内网。当本地 DNS 由代理接管（clash / mihomo 的 **fake-ip**，默认返回 `198.18.0.0/15`）或被污染时，解析结果会落进 Aurora 的「非公网」名单，于是请求要么被直接拒绝（提示「局域网目标访问已关闭」），要么被强制直连到错误地址 —— 页面永远加载不出来。
  - `shouldBypass` 现在区分三种情况：字面量 IP 目标维持严格私网直连；解析结果为 fake-ip 段时交给上游代理；解析结果为真实内网地址时仍然直连。
  - `resolveTargetAddresses` 新增 `trustProxyDns`：启用上游代理且解析结果全部落在 fake-ip 段时跳过 IP 级拦截，其余情况保持原有防护。
  - Wisp 的出站 DNS 在代理模式下改为返回公网占位地址，避免 `is_ip_blocked` 把 fake-ip 当成保留地址拒掉（真实连接用的是域名，占位地址不会发出）。
- 安全边界未削弱：代理关闭时 fake-ip 仍被拒绝；真实内网域名不会被推给代理；字面量私网 IP 仍然直连。

### 响应头修复（1.0.38）

- **修复 `content-encoding` 残留导致的二次解压失败**：Scramjet 交给外壳的响应体已经是解压后的明文，但 `content-encoding: br` 头被原样保留。浏览器看到该头会对明文再做一次 brotli 解压，直接失败 —— 表现为受保护站点的 XHR 报错（Turnstile 的 `xhrError`）、部分站点的 POST 响应解析不出来。现与 `content-length` 一并从响应中剥离。

### Cloudflare 挑战提示修复（1.0.37）

- **修复挑战提示页本身被白屏**：外壳页带 `COEP: credentialless`，子框架的响应必须带匹配的 `COEP`/`CORP` 才会被加载。上一版返回的说明页没带这两个头，浏览器直接拒绝渲染 —— 用户看到的既不是提示、也不是挑战页，而是空白/拒绝访问。现补齐隔离头。
- **基础代理通道同样识别挑战**：`/lite-proxy` 服务端在 `cf-mitigated: challenge` 时也返回说明页，不再把上游 403 挑战页原样回显。
- 说明页统一提供「在系统浏览器中打开」按钮与目标 URL，文案说明 `location.ancestorOrigins` 是 `[LegacyUnforgeable]` 只读属性、代理架构下无法伪造。

### 稳定性修复（1.0.36）

- **修复经上游代理使用一段时间后整体卡死**，三个独立成因一起处理：
  1. Wisp 路径原本复用了给 `http.Agent` 设计的「pause → 延迟 resume」交接方式。`removeListener('data')` 会让 Readable 在 nextTick 里 pause，而消费方在 microtask 里才注册监听，此时 `flowing` 已是 `false`，`on('data')` 不会自动 resume，socket 永久停在 paused 上，`recv()` 再也拿不到数据。现区分两条消费路径：Wisp 直接把握手残留字节投递进自己的队列，完全不碰流动状态；只有 Agent 托管路径才走 pause + 延迟 resume。
  2. 经代理的 CONNECT 隧道容易出现半开连接（对端消失但本端收不到 FIN），`recv()` 会无限等待。新增 180 秒空闲超时，超时主动断开，让 Wisp 正常收尾。
  3. 每条 Wisp 流在服务端占一个 TCP 连接且原本无上限，代理链路下更容易堆积到文件描述符耗尽。新增 512 条并发流上限。
- **`http`/`https` Agent 连接池加固**：空闲连接 45 秒关闭，`maxSockets` 降到 32、`maxFreeSockets` 降到 4，避免 keep-alive 复用已失效的隧道导致请求挂起。
- **修复状态接口返回错误版本号**：`APP_VERSION` 原先只从 FPK 内一个固定相对路径读 `manifest`，读不到就退回硬编码的 `1.0.19`。现改为环境变量 → `app/server/package.json` → 多路径 manifest 依次兜底。
- **新增 Cloudflare 挑战识别与提示**：响应头带 `cf-mitigated: challenge` 时，直接把页面替换为说明卡片并给出「用系统浏览器打开」入口；命中 `challenges.cloudflare.com`、`cdn-cgi/challenge-platform` 时通过 `postMessage` 通知外壳页显示提示条。背景是 Turnstile 依赖 `location.ancestorOrigins` 判断嵌入位置，而该属性是浏览器 `[LegacyUnforgeable]` 只读属性，代理架构下无法伪造（已实测确认），因此改为如实告知而非让用户对着转圈等。

### 上游代理兼容性修复（1.0.35）

- **修复开启上游代理后访问 HTTPS 站点报 `tls handshake eof`**：`CONNECT` 默认改为携带**域名**（策略 v2），不再默认携带本地解析出的 IP。旧策略下代理只能看到 IP，无法按域名规则分流，被墙或被规则拒绝的 IP 会在隧道建立之后才由对端掐断，浏览器侧表现正是 TLS 握手期 EOF。旧配置在读取时自动迁移，无需手动改。
- **IPv6 目标强制回退为域名**：`CONNECT [2606:...]:443` 在多数 HTTP 代理上支持很差，即使显式选择 IP 模式，IPv6 目标也会改用域名。
- **自检同时验证 HTTP 与 HTTPS**：`/api/proxy-test` 与连接自检第 5 项现在依次探测 `:80` 与 `:443`（真实 TLS 握手），代理只放行 80 时不再显示"正常"，而是明确报出「隧道已建立但 TLS 握手失败」并给出排查方向。
- **设置页新增「CONNECT 目标」选项**：可在「域名（推荐）」与「IP（固定解析结果，兼容性较差）」之间切换。
- **修复浏览器把地址栏/搜索框误判为登录并弹「保存密码」**：页面内的密码输入改为 `type="text"` + `-webkit-text-security` 遮罩（不支持的内核自动回退 `type="password"`），Chrome 不再扫描到 password 字段；地址栏与首页搜索框补齐 `name="q"`、`role="searchbox"`、`enterkeyhint` 等搜索语义，抑制账号自动填充。

### 网络出口（上游代理）

- **新增可选上游代理，对齐桌面浏览器的“手动配置代理”**：设置中新增「网络出口（上游代理）」，支持 HTTP（`CONNECT` 隧道）、SOCKS5（本地解析）与 SOCKS5（远程解析），支持用户名/密码认证、域名通配与 CIDR 例外列表，并提供「测试连接」在一次点击内区分连通、认证失败、连接被拒与超时。保存即生效，无需重启或重载内核。
- **三条出站通道统一复用同一个隧道实现**：`/lite-proxy`、`/api/transport-fetch` 通过注入 `http.Agent` / `https.Agent` 生效，Scramjet 的 Wisp 主路径通过 `wisp-js` 官方 `routeRequest(request, socket, head, conn_options)` 的 `TCPSocket` 注入点生效，**未修改任何依赖包**，升级 `wisp-js` 不受影响。
- **安全模型不降级**：目标 IP 仍由原有 `pinnedLookup` / `lookup_ip` 先行校验，隧道建立时复用同一批已校验地址（`targetForm=ip` 默认值），代理侧无法通过重新解析被 DNS 污染带偏；局域网与私有目标始终直连，不进入代理。
- **自动关闭 UDP 流**：启用上游代理后 `allow_udp_streams` 置为 `false`，Wisp v2 握手不再宣告 UDP 扩展，避免 UDP 类流量（WebRTC）静默失败；关闭代理后自动恢复。
- **修复隧道建立后的首包丢失**：`CONNECT` / SOCKS5 握手完成时若代理已开始转发目标数据，此前 `unshift` 会被 flowing 状态的 Readable 立即消费而静默丢弃（表现为隧道成功但页面一直空白）；现改为握手结束时暂停、由消费方注册监听后再恢复。
- **修复上游代理在应答 `CONNECT` 前断开时请求永久悬挂**：新增 `close` 兜底，改为快速失败并返回明确错误码（`PROXY_CLOSED` / `PROXY_UNREACHABLE`），不再等到请求超时。
- 新增 `OUTBOUND_PROXY` 环境变量（支持 `http://user:pass@host:port`、`socks5://host:port` 与裸 `host:port`），设置后界面开关被锁定；代理口令不会通过任何 API 回显（仅返回 `hasPassword`）。
- 连接自检新增第 5 项「上游代理」，未启用时不参与失败判定。

## [1.0.33] - 2026-12-02

### 代理内核兼容性修复

- **修复 Gemini 等大响应头站点 HTTP/2 `PROTOCOL_ERROR` 报错**：新增服务端高上限（256 KB）流式二进制帧回退通道 `POST /api/transport-fetch`（复用同源校验、鉴权与防 SSRF/DNS 重绑定策略），当 `epoxy-tls` 因 16 KB HTTP/2 头上限、HTTP/1.1 超大头或非 ASCII 头触发 `PROTOCOL_ERROR` / `Parse(TooLarge)` / `ToStrError` 时自动无缝回退并按 origin 记忆，保留多 `Set-Cookie`、手动 `302` 重定向、`gzip`/`br`/`deflate` 解压与实时流式输出。
- **修复 OpenWrt LuCI 25.12 登录后一直加载**：新增 `SelectorAttrCompatPlugin`（挂载于 Scramjet `frame.hooks.init.post`），在代理文档内自动改写 `querySelector` / `querySelectorAll` / `matches` / `closest` 对 `src`/`href`/`action` 等 URL 属性的值选择器，优先匹配 Scramjet 保留的 `scramjet-attr-*` 原始属性，解决 `script[src*="/luci.js"]` 匹配失败导致 LuCI 前端初始化中断的问题。

## [1.0.32] - 2026-12-02

### 代理内核兼容性修复

- **修复 OpenWrt LuCI 等路由器后台登录无反应**：在 Service Worker（`app/www/sw.js`）与 `EpoxyTransport` 封装层对带请求体的非 `GET`/`HEAD` 请求先缓冲为 `ArrayBuffer` 再传输，确保发出标准定长 `Content-Length`（不再走无长度的 `Transfer-Encoding: chunked`），解决 OpenWrt 25.12 CGI 读不到表单体及 Safari/WebKit 传流异常的问题。
- **修复 `SameSite=strict` 会话 Cookie 丢态与 HTTP/1.1 空闲连接卡死**：外壳发起的顶层 iframe 导航自动清理宿主来源，避免跨站误判拦截 OpenWrt 等内网后台的 `SameSite=strict` Cookie；对明文 `http:` 请求补齐 `Connection: close`，消除服务端空闲断连后复用陈旧 Wisp 连接导致的挂起。
- **修复 Gemini 等现代站点报 `ERR_BLOCKED_BY_RESPONSE`（被拒绝连接）**：在 Service Worker 侧统一剥离 `Document-Policy`、`Document-Isolation-Policy`、`Integrity-Policy`、`Origin-Agent-Cluster`、`Supports-Loading-Mode`、`X-Frame-Options`、`CSP` 等现代阻断响应头，并统一补齐与外壳一致的 `COEP: credentialless` 与 `CORP: same-origin`（含 500 错误页兜底）。
- **修复更新版本后 Service Worker 激活竞态**：`bootScramjet()` 新增显式 `registration.update()` 并等待新版 SW 激活与接管控制权后再初始化 Controller，避免升级 FPK 后首次打开页面触发 404。

## [1.0.31] - 2026-12-01

### 界面重构与移动端适配

- **Safari 极简双层毛玻璃顶栏**：桌面端（含窄窗分栏场景）顶部第一行为横向胶囊标签栏，第二行为导航控制、圆角地址胶囊与功能按钮，并将加载进度条内嵌于地址栏底部边缘，兼顾操作直觉与视野。
- **首页起始页与定制表单控件**：时钟下方新增动态「公历 + 星期 + 农历」日期显示；替换首页及设置/书签弹窗内的所有原生下拉框，升级为定制磨砂搜索栏与搜索引擎菜单、`界面主题` 三段式分段控制器及浮动毛玻璃选项菜单（`#auroraSelectMenu`），并实时双向同步。
- **Apple 质感与动效工程打磨**：引入 `color-scheme` 深浅色原生滚动条、自定义 `ease-out`/`ease-drawer` 缓动曲线、非对称进退场时长、`@starting-style` 弹窗入场及严格非布局属性过渡，修复遗留的无效 CSS 变量。
- **底部悬浮状态胶囊**：将原占满底部的 25px 状态栏重构为左下角无边框宽松毛玻璃胶囊，保留清晰蓝色内核文字；移动端静止时自动隐退，加载、提示或缩放时平滑浮现。
- **手机端深度适配**：新增 `viewport-fit=cover`、`100dvh` 视口自适应，仅针对真实触屏窄屏设备（`hover: none` 与 `pointer: coarse`）启用顶部滑动标签胶囊、底部拇指操作栏、`16px` 防 iOS 自动放大、向上弹出的地址候选框与底部抽屉弹窗，避免影响桌面窄窗口操作习惯。

## [1.0.30] - 2026-12-01

### 维护与规范

- 完整继承 `v1.0.29` 全部功能（Scramjet 满血内核、允许访问内网开关、标签页手动/自动休眠、连接自检与脱敏诊断报告）。
- 升级 GitHub Actions 构建工作流依赖（`actions/checkout`、`actions/setup-node`、`actions/cache`），提升自动构建稳定性。
- 补全标准 `AGPL-3.0` 开源协议文件，并优化发布工作流触发路径过滤。

## [1.0.29] - 2026-11-28

### 内网访问与标签页

- 设置中新增“允许访问内网”开关，启停后即时应用于轻量代理与 Wisp；环境变量可强制覆盖并锁定界面。
- 标签页上的快捷按钮和右键菜单支持手动休眠与恢复；可设置后台 15、30 或 60 分钟后自动休眠，恢复时重新加载页面并尽可能还原滚动位置。自动休眠默认关闭。
- 自动休眠跳过可识别的音视频播放页，并在设置中说明页面重新加载与未提交内容的影响。

### 验证

- 新增内网开关实时生效、环境变量锁定、标签页休眠/恢复与媒体保护回归检查。

## [1.0.28] - 2026-11-28

### 网络访问保护

- Wisp 与基础代理默认拒绝访问局域网、回环、链路本地及其他非公网目标；在 Aurora 页面中明确提示被阻止的局域网地址。
- 仅在可信网络且确实需要访问路由器、PVE 等设备时，可通过启动环境变量 `ALLOW_PRIVATE_NETWORK_PROXY=1` 显式启用，并在重启后生效。
- 基础代理检查域名解析的全部地址并固定实际连接地址，避免域名解析到内网或校验后地址变化绕过限制；DNS 查询设有超时。
- 更新开发和排障说明；未开启该选项时普通互联网网站不受影响，启用后 HTTPS 内网目标仍走轻量代理。

### 验证

- 47 项 Node 回归和 11 项 Python 发布版本测试通过；覆盖 IPv4/IPv6 特殊地址、DNS 私网解析、连接地址固定、默认阻止与显式开启。

## [1.0.27] - 2026-11-28

### 界面与诊断

- 优化浏览器工具栏、标签页、按钮、弹窗和连接自检的触控反馈；补充键盘焦点样式、浅色/深色材质适配和 `prefers-reduced-motion` 支持。
- 连接自检新增“复制诊断信息”，可手动复制脱敏后的状态摘要，便于排查 HTTPS、Service Worker、WebSocket 和代理连接问题。
- 修复网页中新窗口链接的处理：普通弹窗链接继续在 Aurora 新标签页打开，下载链接交回访问设备的浏览器处理。

### 验证与边界

- 新增 fnOS、iPhone/iPad Safari 和 Android 浏览器的实机验证清单，覆盖证书信任、连接自检、标签导航、下载行为、软键盘以及竖屏/横屏布局。
- 本版本的桌面回归测试已通过；上述 fnOS、iPhone/iPad 和 Android 项目仍需在对应真实设备上逐项确认，不能由自动化测试替代。

## [1.0.26] - 2026-11-28

### 功能收敛

- 移除 NAS 下载管理按钮、气泡、菜单、Ctrl+J 接管、下载目录设置和目录选择器。
- 移除服务端下载管理器、任务及文件接口、目录浏览与创建接口；启动时不再创建或恢复下载目录和任务记录。
- 网页下载链接交回访问设备的浏览器处理，保留根证书下载及现有网页代理。
- 升级不会主动删除旧下载文件与记录；旧版下载目录设置被忽略，不会再触发目录读写。
- 同步首页、排障、开发与实施记录，新增界面和功能优化建议；历史版本说明保留原有上下文。

网页下载仍受站点、代理和客户端限制；实际 fnOS 升级、手机体验与不同网站的下载行为需要真机确认。

## [1.0.25] - 2026-11-28

### 使用说明

- 将首次 HTTPS 连接和证书指引整理到安装包的应用介绍中；安装或升级后，可直接在 fnOS 应用中心查看。
- 补充不依赖应用界面的局域网证书下载地址，以及 Windows、Android、iPhone/iPad 的信任步骤；同步 FnDepot 应用源介绍。
- 说明 iOS 安装描述文件后还需开启根证书完全信任，飞牛 App 内置页面可能采用不同信任策略。
- 重写 README、实施与验证记录，新增连接排障、开发测试与自动发布指南；补记 v1.0.24 改动并修复历史日志中的本地文件链接。

本版本更新应用介绍与文档，不改变代理或下载行为。新介绍需要安装或升级新版 FPK；真机上的介绍排版、证书信任和手机兼容性仍待验证。

## [1.0.24] - 2026-11-27

### 修复

- 认证失败、超时或响应异常时提供错误提示和重试；书签、历史、设置或代理初始化失败不再阻断主页创建。
- 为连续导航绑定序号与帧归属，拒绝过时页面通知覆盖当前地址和加载状态；关闭标签、返回主页或切换代理时释放帧、监听和计时器。
- 下载增加连接/响应与无数据超时，处理半截响应、网络中断、取消和非法部分响应，任务终态只处理一次。
- 排他创建下载临时文件；启动恢复或结束写入遇到磁盘满、权限错误时，先在当前进程内保留终态，避免阻断应用启动。

### 安全与兼容变化

- 基础代理增加 iframe 与响应 CSP 沙箱，清理代理凭证及影响管理页面状态的上游头。
- 管理 API、WebSocket 与代理帧消息增加来源和归属检查；管理响应不缓存，畸形 Cookie 不再导致请求崩溃。
- 基础代理与 NAS 下载恢复 Node 默认目标 TLS 校验，取代旧版本跳过校验的行为。自签名目标需配置正确证书或受信 CA；详见[目标证书排障](docs/TROUBLESHOOTING.md#目标网站的-https-证书报错)。
- 访问密码在设置保存成功后生效。密码仍为可选，尚无强制首次设置或完整多用户隔离。

### 构建与验证

- 主分支代码推送支持自动计算版本、同步包内元数据、发布双架构 FPK，并校验写回 FnDepot 索引。
- 增加版本冲突和重跑检查，Markdown 或应用源单独更新不再触发新一轮发布。
- 66 项 Node 回归、11 项 Python 版本逻辑回归及双架构构建通过。完整证据与真机验证边界见[实施记录](IMPLEMENTATION-NOTES.md)。

下载失败重试仍为重新下载，不支持 Range 续传；手机白屏和实际 fnOS 安装效果尚未完成本轮真机验收。

## [1.0.23] - 2026-11-25

### 修复

- **彻底解决首次访问内核误跳轻量、刷新才恢复的 Bug**：
  - [sw.js](app/www/sw.js) 新增 `skipWaiting()` 与 `clients.claim()`，安装后免刷新立即接管页面；
  - `navigateTab()` 在安全上下文下会等待 Scramjet 启动完成再分流内核，杜绝抢跑回退。
- **修复地址栏交互 Bug 并新增桌面级行内自动补齐**：支持点击全选、Chrome 同款历史/书签行内自动补全、中文输入法组词防抖及方向键预览。

### 新增

- **标签页右键菜单与加载动画**：右键标签页支持刷新、复制、关闭其他/右侧标签与恢复关闭页；加载网页时标签图标位显示旋转动画。
- **地址栏左侧安全状态图标**：实时显示 HTTPS / Scramjet / 轻量内核状态，点击直达连接自检。

## [1.0.22] - 2026-11-25

### 修复

- **彻底修复轻量代理红 🚫 拦截**：在 `/lite-proxy/*` 响应头中补齐 `Cross-Origin-Embedder-Policy: credentialless`，解决 Edge/Chrome 下内嵌 `iframe` 被 `ERR_BLOCKED_BY_RESPONSE` 拦截的问题。
- **支持 `192.168.1.1` 等内网设备走 Scramjet 满血内核**：为 Wisp 开启 `allow_private_ips`，`http://` 内网设备（如路由器/爱快/OpenWrt）可直接使用 Scramjet 完整渲染与登录；`https://` 自签内网设备（如 PVE）保留走轻量直连跳过证书校验。

## [1.0.21] - 2026-11-25

### 优化

- **菜单二级化与独立「设置」中心**：精简右上角主菜单为常用高频操作，新增二级「设置」弹窗，将搜索引擎、界面主题（跟随系统/浅色/深色）、访问密码保护、NAS 下载目录设置、HTTPS 证书下载与连接自检统一收纳其中。

## [1.0.20] - 2026-11-25

### 新增

- **界面内设置访问密码**：在主菜单直接设置/关闭访问密码（持久化到 `settings.json`），开启后未登录访问自动弹出密码解锁界面，防止公网 DDNS IPv6 暴露时被未授权利用；同时保留 `AUTH_TOKEN` 环境变量最高优先级锁定。

## [1.0.19] - 2026-11-25

### 新增

- **连接自检面板与 `/healthz`**：主菜单新增「连接自检」，一键诊断安全上下文、Service Worker、HTTPS/证书连通性与 `/wisp/` WebSocket 通道。
- **鉴权安全加固**：访问携带的 `?_aurora_token=` 参数读取后立即从地址栏清除，并新增 `POST /api/auth/session` 交换 `HttpOnly` 会话 Cookie。

### 优化

- **服务端模块化重构**：将 `app/server/index.js` 拆分为 `storage.js`、`tls.js`、`downloads.js`、`lite-proxy.js`，提升可维护性。
- **fnOS 权限与日志加固**：权限不足返回明确错误码 `EACCES_SHARE_PATH`；`cmd/main` 启动前自动轮转超过 5 MB 的运行日志。
- **CI/CD 与开源规范**：`release.yml` 增加静态语法/JSON 校验与 `npm` 缓存，`extract_changelog.py` 未匹配段落时自动回退读取 `git log`；补充 `AGPL-3.0` `LICENSE` 与 `.github/dependabot.yml`。

## [1.0.18] - 2026-11-25

### 修复

- 同步提交 `COEP: credentialless` 与轻量代理响应头清洗修复，彻底解决 `ERR_BLOCKED_BY_RESPONSE` 红叉拦截问题。

## [1.0.17] - 2026-11-25

### 修复

- 修复轻量直连内核与部分站点在 `iframe` 内加载时触发 `ERR_BLOCKED_BY_RESPONSE`（页面显示红色禁止图标 🚫）的问题：将外壳 `Cross-Origin-Embedder-Policy` 调整为 `credentialless`，并在轻量代理响应中剥离上游 `cross-origin-*` 限制头、补充 `Cross-Origin-Resource-Policy: cross-origin`。

## [1.0.16] - 2026-11-25

### 新增

- Chrome 风格独立下载气泡浮窗：将下载管理从侧边栏拆出，支持文件类型图标、实时角标计数、一键「下载当前页链接」、失败重试与直接清理 NAS 文件。
- `Ctrl+Shift+T` 恢复最近关闭的标签页（菜单同步新增入口）。
- 适配 [EWEDLCM/FnDepot](https://github.com/EWEDLCM/FnDepot/) V2 外部应用源规范：根目录新增 `fnpack.json`，支持通过 GitHub 仓库或直链订阅更新。

## [1.0.15] - 2026-11-25

### 修复

- 飞牛桌面入口改为新标签页打开（`type: "url"`，`https` 端口 `18921`），彻底解决内嵌 `iframe` 导致的黑屏与红叉拦截。

## [1.0.14] - 2026-11-25

### 优化

- 图标增加平滑抗锯齿圆角遮罩，消除 90° 直角与白边。
- 工具栏按钮全面替换为统一的线性矢量 SVG 图标，主题按钮随深浅色实时切换日月图标。
- 修复飞牛 `/vol1` 根目录 `EACCES` 权限报错，支持手动输入路径与自动探测可访问子目录。
- 非安全 HTTP 上下文访问时顶部显示一键跳转 HTTPS 引导条。

## [1.0.13] - 2026-11-25

### 新增

- 新增应用内 NAS 服务端直下与飞牛存储目录选择器（支持 `/vol1`～`/vol9` 与 `TRIM_DATA_SHARE_PATHS`）。
- 裁剪图标外圈 23px 白边，生成满幅 RGBA 图标。

## [1.0.12] - 2026-11-25

### 变更

- 应用名称正式改为「极光浏览器」，移除 Rammerhead 精简为 Scramjet 主力内核 + 内置轻量直连。
- 支持加载自定义外部 TLS 证书（`TLS_CERT_PATH` / `TLS_KEY_PATH` 或 `DATA_DIR/tls/custom.{crt,key}.pem`）。
- 为 Scramjet 与轻量直连内核统一补充新窗口弹窗拦截，修复视频站点额外弹出独立窗口的问题。
- 主菜单新增「默认搜索引擎」切换与「额外域名」保存反馈。

## [1.0.11] - 2026-11-25

### 新增

- Rammerhead 内核（Ruby Network 维护版 1.3.6）：以 HTTP 方式打开时，外部网站改走服务端代理，视频与复杂页面的兼容性优于轻量直连；HTTPS 打开仍走 Scramjet，内网地址仍走轻量直连。
- 自带 HTTPS：首次启动时在数据目录生成本地根 CA，并为 NAS 的全部 IP 地址自动签发服务器证书，新增 18921 HTTPS 入口——用 IP 直连打开也能激活 Scramjet 内核。菜单「HTTPS 全功能」提供根证书下载（iPhone/iPad 描述文件、Windows/Android 证书）与附加证书域名设置，IP 变化后重启应用自动重签。

### 修复

- Rammerhead 页面中「新窗口打开」的链接会逃出外壳、弹出裸会话地址窗口：注入拦截脚本，此类链接改为在极光内打开新标签页。
- 应用中心图标显示为占位图：四处图标全部改为标准 PNG（补齐 sRGB/gAMA 数据块），图标生成脚本同步修正，后续构建不再复发。
- 打包层与已验证可安装的包对齐，修复 GitHub 构建的包在部分 fnOS 上提示「应用包不符合系统要求」无法安装：manifest 移除 `os_min_version`、`ctl_stop`、`maintainer_url`、`distributor_url`；`config/privilege` 恢复 `username`/`groupname`；`config/resource` 改回 `{}`；打包不再包含 `wizard/` 目录。

## [1.0.6] - 2026-11-24

### 新增

- 全新桌面级浏览器外壳：桌面浏览器式标签栏（真实网站图标、拖拽排序、中键关闭）、地址栏历史/书签补全下拉、历史/书签侧边栏、页内查找（命中计数与高亮跳转）、菜单与快捷键缩放、全套键盘快捷键，底部状态栏常驻内核状态角标。
- 默认书签改为六个常用站点：必应搜索、Bilibili、GitHub、OpenAI、Gemini、Muse（仅首次运行时写入，已有书签不受影响）。

### 优化

- 打包只带一份 Node 运行时（此前同一二进制在包里出现两次）：ARM64 包从约 79.6 MB 降至约 43 MB，x86_64 包同步瘦身。

## [1.0.5] - 2026-11-24

### 修复

- 二次修复 ARM 设备安装被拒：按飞牛官方文档与已可安装的参考包对齐包结构。
  - manifest 补充兼容性字段 `os_min_version = 1.0.0` 与 `checkport = false`（官方定义为兼容性检查字段，缺失会被判不符合系统要求）。
  - `config/resource` 改为官方模板格式：两个 share 仅声明 `name`，去掉上版误加的 `permission` 字段。
  - `wizard/` 补齐 `install` / `upgrade` / `uninstall` / `config` 四个文件（上版只有空的 `install`）。

## [1.0.4] - 2026-11-24

### 修复

- 修复 ARM 设备安装被拒（「应用包不符合系统要求」）：`config/resource` 从空 `{}` 改为含 `fn-browser` 和 `fn-browser/data` 两个 share 的合法 `data-share` 结构；`config/privilege` 改为飞牛模板要求的 4 空格缩进格式。
- 图标替换为定稿的「极光球」设计：四张 PNG 全部由 `assets/icon.svg` 内嵌的 256×256 原图生成，直角方形满幅、无圆角，且为带 alpha 通道的 RGBA（飞牛对 RGB 图标可能拒装）。
- 删除 manifest 中非标准字段 `checkport`，补充 `distributor_url`。
- `scripts/generate_icons.py` 改为直接读取 SVG 内嵌 PNG 并用纯标准库做高质量缩放，构建时不再重新绘制旧图案。

## [1.0.3] - 2026-11-24

### 修复

- 补齐 fnpack 强制校验所需的 `ICON.PNG` (64×64)、`ICON_256.PNG` (256×256) 与桌面图标 `app/ui/images/icon_64.png`、`icon_256.png`，构建不再在打包阶段失败。
- 补齐 `wizard/` 目录，满足 fnpack 预检要求。
- 修复构建脚本按目标架构下载 fnpack 导致 x86 主机无法构建 arm 包的问题；fnpack 现在按构建主机架构选择。
- 修复 npm 安装会带入 `bufferutil` 等 native optional 依赖、导致 arm 包在 x86 主机构建后无法运行的问题。
- 修复轻量代理内点击链接后地址栏不更新的问题。
- 修复 Scramjet 内核下页内导航不进入前进/后退历史的问题。

### 新增

- 支持 ARM64 与 x86_64 双架构构建：`./build.sh arm` / `./build.sh x86`。
- 新增 GitHub Actions：推送 `v*` 标签或在 Actions 手动触发，自动构建两个架构的 FPK 并发布 Release，更新日志从本文件对应版本段落自动提取。
- 服务端可选 `AUTH_TOKEN` 鉴权，用于避免代理端点被公网滥用。
- 新增图标生成脚本 `scripts/generate_icons.py`，图标可复现。

### 变更

- `manifest` 补齐 `ctl_stop`、`maintainer_url`，移除描述中未实现的“会话隔离”和“ARM64 专用”表述。
- 轻量代理默认不再向下游目标转发 `cookie` / `authorization` 等凭证头，错误信息不再回显内部细节。

## [1.0.2] - 2026-11-24

- 初始公开版本：Scramjet + 轻量直连双内核，多标签页、书签、历史记录。
