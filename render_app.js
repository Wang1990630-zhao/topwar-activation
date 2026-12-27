// [SCRIPT_ASSET]
// 2026-09-15：不再内嵌脚本载荷。原做法把含 _actSecret() 密钥的完整明文脚本
// 内嵌后再经 /script/download 匿名分发，等价于公开分发激活码签发权。已移除。
const _MANIFEST = {
  "version": "1.3.141",
  "buildDate": "2026-12-26",
  "changelog": [
    "新增：活动页【深海】",
    "新增：日常任务【远征行动】",
    "新增：日常任务【金币收割】",
    "新增：开集结等级滑块",
    "优化：集结跟车与开集结界面排版",
    "优化：跟车筛选（提前判断行程与集结时间）",
    "优化：跟车执行记录精简显示",
    "优化：夺宝页启动与自动修理",
    "优化：卡兹自动报错提示与执行",
    "优化：采集报错提示与技能等级显示",
    "优化：一键购物套装领取自动检测"
  ],
  "fileSize": 467980
};
// [SCRIPT_ASSET_END]


// 进程启动时刻：每次部署/重启都会刷新，用于判断线上是否已加载最新代码
// 2026-09-16 回灌：该行原本只存在于仓库副本（ab89241），未同步回本文件，
// 被发版.bat 第 2 步「用本文件覆盖仓库副本」抹掉过一次。此处为单一真源。
const BOOTED_AT = new Date().toISOString();

// ═══ B 备服务状态自检（2026-11-30）═══
// 为什么需要：B 是「A 额度耗尽/异常时的接管方」。但它长期无流量会被 Render 休眠，
//  休眠期间 GitHub 部署凭据会过期，2026-11-30 因此卡了 33 小时没人发现
//  （B 停在 1.3.69，A 已是 1.3.72）。
// 设计取舍（德哥定）：**不常驻保活**（不烧 B 的免费实例小时），
//  只在 A 自身启动后探一次 B，把结果挂到 admin /health ⇒ 随时可问「B 能不能顶上」。
//   B 若在休眠，这一探会把它冷启动（30~50s）⇒ 超时给 60s、只探一次、失败不重试。
const BACKUP_BASE = 'https://topwar-activation-b.onrender.com';
const BACKUP_TIMEOUT_MS = 60000;
let BACKUP_STATUS = { checkedAt: null, ok: null, version: null, match: null, err: 'not-probed-yet' };

function probeBackupOnce() {
  const at = new Date().toISOString();
  let done = false;
  const settle = (v) => { if (!done) { done = true; BACKUP_STATUS = v; } };
  try {
    const req = https.get(BACKUP_BASE + '/payload/manifest', { timeout: BACKUP_TIMEOUT_MS }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return settle({ checkedAt: at, ok: false, version: null, match: false, err: 'http ' + res.statusCode });
        }
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString('utf8')).version || null;
          settle({ checkedAt: at, ok: !!v, version: v, match: v === _MANIFEST.version, err: v ? null : 'no version' });
        } catch (e) {
          settle({ checkedAt: at, ok: false, version: null, match: false, err: 'bad json' });
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      settle({ checkedAt: at, ok: false, version: null, match: false, err: 'timeout 60s（可能仍在冷启动）' });
    });
    req.on('error', (e) => {
      settle({ checkedAt: at, ok: false, version: null, match: false, err: String(e && e.message || e) });
    });
  } catch (e) {
    settle({ checkedAt: at, ok: false, version: null, match: false, err: String(e && e.message || e) });
  }
}




/**
 * Render 部署版 — 口袋奇兵 激活码在线校验 + 授权 token 签发
 *
 * ═══════════════════════════════════════════════════════════
 * 2026-09-15 Phase 2 改造要点
 * ═══════════════════════════════════════════════════════════
 * 1. 【密钥只在服务端】客户端不再持有 SHARED_SECRET，也不再自己验签。
 *    /verify 通过后签发一枚短期 opaque token，客户端只存这枚 token。
 *
 * 2. 【v5：机器席位制】授权维度的主体是 **mid（机器指纹，32 位 hex）**。
 *    激活码携带 `machines`（最多几台机器）与 `slots`（每台几个窗口）。
 *    服务端为每枚码维护一张**席位表**（key = ptp:act:<jti>）：
 *      mid 已在表     → 放行（重装 / 清缓存不吃席位）
 *      mid 不在且未满 → 占一席
 *      mid 不在且已满 → 拒绝（machineLimit）
 *    machines=1 即「首次激活绑机器」。uid 降级为**审计字段**（席位表 uidAlias）。
 *
 * 3. 【已废弃】白名单（wl）与「适用范围 mode / uids / max」在 v5 全部移除 ——
 *    原三模式 bound / wl / any 不再存在，授权只由 mid 席位决定（v5 §2.3 硬切）。
 *
 * 4. 【席位表持久化】上表存于内存（默认，**重启即丢 ⇒ 席位限制失效**）
 *    或 Upstash Redis（配置 UPSTASH_REDIS_REST_URL/TOKEN 后持久）。
 *    ⚠ 生产必须配 Redis，否则 machines 限制形同虚设（v5 §11 R1，P0 阻塞项）。
 *
 * 5. 【fail-closed】密钥未配置、服务端不可用 → 一律拒绝，绝不放行。
 *
 * 部署：render.com → New Web Service → 关联本目录 → 配置环境变量
 * ═══════════════════════════════════════════════════════════
 */

const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const https = require('node:https');

const app = express();
app.use(express.json({ limit: '32kb' }));

// ═══════════════════════════════════════════════════════════
// CORS
//
// 2026-09-15：不再用 app.options('*') —— 该写法在 Express 5 的
// path-to-regexp v8 下会直接抛 PathError 导致服务起不来（Express 4 无此问题）。
// 改用「全局中间件 + 方法判断」，前后两个大版本都安全。
// ═══════════════════════════════════════════════════════════
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, x-admin-pin',
  'Content-Type': 'application/json',
};

app.use((req, res, next) => {
  res.set(CORS_HEADERS);
  next();
});

// OPTIONS 预检兜底（不依赖路由匹配，避免 path-to-regexp 版本差异）
//
// 2026-10-16 修复（APK 内所有 JSON POST 全部 "Failed to fetch" 的根因）：
//   这里原本是 res.status(204).end() —— 0 字节 body；而上面的全局中间件给
//   **每一个**响应都打了 Content-Type: application/json。托管平台
//   （Render 边缘 / Cloudflare）的压缩层据此判定"可压缩"，于是给这个
//   0 字节的 204 挂上了 Content-Encoding（实测恒定 br，请求写 identity 也回 br）。
//   新版 Chromium 对无 body 状态码豁免压缩头，但 Chrome 91（MuMu 内置 WebView）
//   会去解码一个空压缩流 → net::ERR_CONTENT_DECODING_FAILED → **预检失败**
//   → 真正的 POST 被浏览器拦下 → fetch 抛 Failed to fetch。
//   实测连带 /verify（激活校验）、/renew（续期）在 APK 里全部失效。
//   改成 200 + 真实 body 后压缩头与内容自洽；CORS 规范接受任意 2xx 预检响应。
app.use((req, res, next) => {
  if (req.method === 'OPTIONS') return res.status(200).json({ ok: true });
  next();
});

// ═══════════════════════════════════════════════════════════
// 🔑 配置区
// ═══════════════════════════════════════════════════════════

// ── 共享密钥 ──
// 必须和 keygen_v2.js 里的 SHARED_SECRET 完全一致。
//
// 2026-09-15 轮换：旧值 bb7a…f0f1 已泄露，且泄露通道有两条，不只是 /script/download：
//   ① 该端点无鉴权分发含 _actSecret() 的完整明文脚本
//   ② 本仓库是 Public，render_app.js 里硬编码着该密钥
// 因此新密钥**只能**来自环境变量，绝不内嵌 —— 内嵌等于换个渠道再泄一次。
//
// 配置：Render → Environment → SHARED_SECRET
const SHARED_SECRET = process.env.SHARED_SECRET || '';

// ── 授权 token 有效期（小时）──
// 短期化是为了让「吊销」能在有限时间内生效：客户端每 30 分钟续期一次，
// 续期时服务端重新校验黑名单。token 越长，吊销生效越慢。
const TOKEN_TTL_HOURS = Number(process.env.TOKEN_TTL_HOURS) > 0
  ? Number(process.env.TOKEN_TTL_HOURS)
  : 24;

// ── 白名单 ──
// 逗号/分号/空格分隔的游戏 uid。只有名单内的账号能使用 mode='wl' 的激活码。
// 改名单 = 改环境变量（Render 会自动重新部署，约 1-2 分钟）。
const WHITELIST_UIDS = parseUidList(process.env.WHITELIST_UIDS);

// ── 激活次数上限的存储后端 ──
// 默认内存：重启后计数归零（软限制）。
// 配置 Upstash Redis REST 后自动切换为持久存储（免费额度足够）。
const UPSTASH_URL = String(process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const UPSTASH_TOKEN = String(process.env.UPSTASH_REDIS_REST_TOKEN || '');
const STATE_BACKEND = (UPSTASH_URL && UPSTASH_TOKEN) ? 'redis' : 'memory';

// ── 限流（每分钟每 IP 的 /verify 与 /renew 请求上限）──
// 防暴力试码。Render 免费版重启会清零，属预期。
const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN) > 0
  ? Number(process.env.RATE_LIMIT_PER_MIN)
  : 30;

// ── admin PIN ──
// 去硬编码：原值是一个 6 位固定口令，直接写在源码里。改读环境变量；未配置时
// admin 端点整体关闭（fail-closed），不设默认口令。
const ADMIN_PIN = process.env.ADMIN_PIN || '';

// ── 载荷分发（P6 / L1）──
// .enc 密文与签名清单放在这个目录里，由 /payload/* 端点静态读取。
//
// 为什么是这个目录：Render 从 git 仓库部署，静态文件必须随仓库一起推上去，
// 所以默认读 __dirname/pocket_data/（该目录需随代码提交）。
// 注意：仓库当前是 Public —— 提交上去等价于「密文公开可下载」。
// 这在设计上可接受（.enc 是 AES-256-GCM 密文，无密钥解不开），
// 但「仓库改 Private」会显著抬高门槛，建议尽快做（遗留待办第 2 条）。
//
// 覆盖方式：环境变量 PAYLOAD_DIR 指向别处（例如挂载的持久磁盘）。
const PAYLOAD_DIR = path.resolve(process.env.PAYLOAD_DIR || path.join(__dirname, 'pocket_data'));
const PAYLOAD_MANIFEST_FILE = path.join(PAYLOAD_DIR, 'manifest.json');
const PAYLOAD_ENC_FILE = path.join(PAYLOAD_DIR, 'code.enc');
// 0.5.1：外壳（控制台 EXE）自更新 —— 与载荷同一套 Ed25519 清单签名。
//   exe 约 71MB，放 pocket_data/app/，客户端按需下载（不进安装包）。
//   manifest 由作者侧 `_mk_app_manifest.js` 生成并签名，服务端只做分发（服务端无私钥）。
const APP_DIR = path.join(PAYLOAD_DIR, 'app');
const APP_MANIFEST_FILE = path.join(APP_DIR, 'app-manifest.json');
const APP_EXE_FILE = path.join(APP_DIR, 'PTP-Console.exe');

// ── 载荷端点是否要求 Bearer token（默认关）──
// 设 PAYLOAD_TOKEN_GATE=1 后，/payload/* 需要带 Authorization: Bearer <授权 token>，
// 即「未激活用户拿不到 .enc」。启用前需同步改客户端 main.js 的 checkUpdate（把
// 页面 localStorage 里的 ptp:session token 带上）—— 见 P6 报告「未决事项」。
const PAYLOAD_TOKEN_GATE = String(process.env.PAYLOAD_TOKEN_GATE || '') === '1';

// ── 强制升级（2026-09-16 新增，紧急手段）──
// 设 MIN_PAYLOAD_VERSION=1.0.10 后，所有低于该版本的载荷会在**下次续期**时
// （最长 5 分钟）被要求升级，并立即停止任务。默认空 = 不启用，正常发版不受影响。
//
// 为什么这是「对付破解版最有效的一招」：
//   破解者能删掉客户端里的任何判断，但**改不掉服务端的续期应答**。而他手上的
//   破解版要升级，就得走 /payload/* 下载 → 需要有效 token + 载荷 Ed25519 验签
//   → 他两样都过不了。所以这里下发一个 minVersion，就能让他的版本整体作废，
//   **而且不需要知道是谁在传播**（这是它比「封号」强的地方：封号得先定位到人）。
//
// 使用纪律：只在确有必要时开（旧版本被发现漏洞 / 破解版泛滥）。
//   一旦设置，所有付费用户也会在 5 分钟内被要求升级 —— 这是**刻意的**：
//   付费用户有 token，能正常下载新载荷，升级体验是顺的；只有破解版升不了。
const MIN_PAYLOAD_VERSION = String(process.env.MIN_PAYLOAD_VERSION || '').trim();

// ── 全服公告 ──
// 想在面板上给所有用户推一句话（维护通知、重要提醒）时设置。
// 与版本号无关，只是搭个便车随续期下发。
const PAYLOAD_NOTICE = String(process.env.PAYLOAD_NOTICE || '').trim();

// ═══════════════════════════════════════════════════════════
// 🚫 黑名单 — 泄露/倒卖的码，把它的 jti 填进来，立即作废
//
// 这是「按码」维度：吊销某一枚激活码。
// 另有「按人」维度见下面的 BLACKLIST_UIDS —— 两者独立，可单用也可叠用。
// ═══════════════════════════════════════════════════════════
const BLACKLIST = [
  // 示例：'e15095582bd4bc54',
];

// ═══════════════════════════════════════════════════════════
// 🚫 账号黑名单 — 按「人」封禁（2026-09-16 新增）
// ═══════════════════════════════════════════════════════════
// 为什么需要它：只按码封，遇到了「用别人的码 / 一码传多人」的情况就得整枚码作废，
// 会连累真正付过费的号。按 uid 封则能精确打到具体账号，不影响码本身。
//
// 命中后的效果（两条链路都已存在，本文件不需要碰客户端）：
//   · POST /verify → 拒绝激活
//   · POST /renew  → 返回 { revoked:true }
//     客户端 renewOnce() 收到 revoked 会立即 handleActivationExpired() —— 停任务、
//     停续期、清本地状态。续期周期是 5 分钟，所以**封禁最多 5 分钟生效**，
//     且这是服务端判定，用户改自己机器上的任何代码都绕不过去。
//
// 两级设计（对应两种使用场景）：
//   ⚠️ v5 起「按人封禁」的主维度是 **mid（机器指纹）**，不再是 uid。
//   · BLACKLIST_MIDS    —— 环境变量，永久封禁。改 Render → Environment 后
//                          自动重新部署（1-2 分钟）。名单不进 git 历史。
//   · runtimeBannedMids —— 运行时集合，通过 /__admin/ban 即时添加。
//                          **用于「发现泄露后立刻止血」，不必等部署**。
//                          代价是进程重启即清空（Render 免费版会不定期重启），
//                          所以止血之后要记得把 mid 补进环境变量做永久封禁。
//   · BLACKLIST_UIDS    —— 保留为**可选叠加维度**（v5 §6.2：uid 降级为审计字段）。
const BLACKLIST_MIDS = parseMidList(process.env.BLACKLIST_MIDS);
const BLACKLIST_UIDS = parseUidList(process.env.BLACKLIST_UIDS);
const runtimeBannedMids = new Set();

/** 该 mid 是否被封禁（两级任一命中即封）—— v5 主执法维度 */
function isMidBanned(mid) {
  const m = normMid(mid);
  if (!m) return false;
  if (BLACKLIST_MIDS.indexOf(m) >= 0) return true;
  return runtimeBannedMids.has(m);
}

/** uid 维度封禁 —— 可选叠加（v5 §6.2：uid 降级为审计字段，不再单独执法） */
function isUidBanned(uid) {
  const u = normUid(uid);
  if (!u) return false;
  return BLACKLIST_UIDS.indexOf(u) >= 0;
}

// ── 启动自检（把配置状态打在日志里，部署后一眼可见）──
if (!SHARED_SECRET) {
  console.error('[FATAL] 未配置环境变量 SHARED_SECRET。/verify 将拒绝全部激活码（fail-closed）。');
  console.error('        请在 Render → Environment 添加 SHARED_SECRET 后重新部署。');
}
console.log('[boot] 授权 token 有效期: ' + TOKEN_TTL_HOURS + ' 小时');
console.log('[boot] 授权模型: v5 机器席位制（白名单 wl 模式已废弃，WHITELIST_UIDS 不再参与判定）');
console.log('[boot] 激活计数存储: ' + STATE_BACKEND + (STATE_BACKEND === 'memory' ? '（重启会丢失计数 —— 如需持久请配置 UPSTASH_REDIS_REST_URL/TOKEN）' : ''));
console.log('[boot] admin 端点: ' + (ADMIN_PIN ? '已启用' : '未配置 ADMIN_PIN，已整体关闭'));
console.log('[boot] 载荷目录: ' + PAYLOAD_DIR +
  '（manifest=' + (fs.existsSync(PAYLOAD_MANIFEST_FILE) ? '有' : '缺失！') +
  ' enc=' + (fs.existsSync(PAYLOAD_ENC_FILE) ? '有' : '缺失！') + '）');
console.log('[boot] /payload/* token 门禁: ' + (PAYLOAD_TOKEN_GATE ? '已启用' : '关闭（公开可下载，.enc 本身不可读）'));
console.log('[boot] 机器黑名单(mid, 主维度): 环境变量 ' + BLACKLIST_MIDS.length + ' 个' +
  ' + 运行时 ' + runtimeBannedMids.size + ' 个');
console.log('[boot] 账号黑名单(uid, 审计维度): ' + BLACKLIST_UIDS.length + ' 个');
console.log('[boot] 激活码黑名单(按码): ' + BLACKLIST.length + ' 个');
console.log('[boot] 强制升级: ' + (MIN_PAYLOAD_VERSION ? '★已启用，最低载荷版本 v' + MIN_PAYLOAD_VERSION : '未启用（正常）'));
console.log('[boot] 全服公告: ' + (PAYLOAD_NOTICE ? '已设置（' + PAYLOAD_NOTICE.length + ' 字）' : '未设置'));

// ═══════════════════════════════════════════════════════════
// 工具函数
// ═══════════════════════════════════════════════════════════

// 规范化 uid：必须是 5-20 位纯数字，否则视为无效
// v5 起 uid 降级为**审计字段**（写进席位表 uidAlias），不再参与授权判定
function normUid(x) {
  const s = String(x == null ? '' : x).trim();
  return /^[0-9]{5,20}$/.test(s) ? s : '';
}

// 规范化 mid（机器指纹）：v5 新增，必须是 32 位小写 hex，否则视为无效
// 算法见《授权模型v5_机器绑定设计》§4.2：sha256(SALT|pickRaw()).slice(0,32)
function normMid(x) {
  const s = String(x == null ? '' : x).trim().toLowerCase();
  return /^[0-9a-f]{32}$/.test(s) ? s : '';
}

// 解析逗号/分号/空格分隔的 mid 列表（去重）
function parseMidList(raw) {
  const seen = Object.create(null);
  const out = [];
  String(raw || '').split(/[,;，；\s]+/).forEach((p) => {
    const s = normMid(p);
    if (!s) return;
    if (seen[s]) return;
    seen[s] = 1;
    out.push(s);
  });
  return out;
}

// 解析逗号/分号/空格分隔的 uid 列表（去重）
function parseUidList(raw) {
  const seen = Object.create(null);
  const out = [];
  String(raw || '').split(/[,;，；\s]+/).forEach((p) => {
    const s = p.trim();
    if (!/^[0-9]{5,20}$/.test(s)) return;
    if (seen[s]) return;
    seen[s] = 1;
    out.push(s);
  });
  return out;
}

// base64url 解码（Node.js Buffer 等价于 atob）
function base64urlDecode(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64').toString('utf-8');
}

function base64urlEncode(str) {
  return Buffer.from(str, 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

// HMAC-SHA256（返回完整 hex）
function hmacHex(data) {
  return crypto.createHmac('sha256', SHARED_SECRET).update(String(data), 'utf-8').digest('hex');
}

// ── 激活码签名数据 ──
// v2：exp|iat|jti|uids                    （旧格式，无 mode/max）
// v3：exp|iat|jti|uids|mode|max           （新增 mode 与 max，都进签名防篡改）
// v4：exp|iat|jti|uids|mode|max|slots     （新增 slots：授权的窗口数量上限）
// v5：exp|iat|jti|machines|slots|5        （★ 机器席位制；uids/mode/max 全部废弃）
//
// ⚠ 关键：所有影响授权的字段都必须进签名。若不进签名，
//   攻击者可以解出 payload、把 machines/slots 改成 999 再原样拼回去 —— 签名照样通过。
//
// slots 语义（v4 新增）：这枚码允许「同时开几个程序窗口」，与「哪些机器能用」正交。
//   · machines 决定「能用几台机器」，slots 决定「每台能用几个窗口」
//   · 0 = 不限（未指定），1..SLOT_MAX = 上限
//   · 执法靠服务端：客户端每个实例激活时上报自己的槽位号，超限即拒绝
//
// v5 末尾显式加 '|5'：将来 v6 若增加字段变成 7 段，machines=1/slots=0 的 v5 串
// 不会与某个 v6 串意外重合（见《授权模型v5》§2.2）。
function codeSignData(p) {
  // v7（2026-10-19 新增）：在 v6 的「允许端」之后再插一段「同时在线台数」，
  // 版本标记升级为 '7'。与 keygen_v5.js signPayload() 的 v>=7 分支逐字一致。
  // ⇒ v5（6 段）/v6（7 段）/v7（8 段）签名串互不重合，不会意外撞签名。
  if (Number(p.v) >= 7) {
    return [p.exp, p.iat, p.jti || '',
      String(Number(p.machines) || 0), String(Number(p.slots) || 0),
      normCodePlat(p.plat), String(Number(p.live) || 0), '7'].join('|');
  }
  // v6（2026-10-04 新增）：末尾多一段「允许端」（normCodePlat 归一后的 'exe'|'apk'|'any'），
  // 版本标记升级为 '6'。与 keygen_v5.js signPayload() 的 v>=6 分支逐字一致。
  // ⇒ v5 码（6 段）与 v6 码（7 段）签名串不同 ⇒ 不会意外撞签名。
  if (Number(p.v) >= 6) {
    return [p.exp, p.iat, p.jti || '',
      String(Number(p.machines) || 0), String(Number(p.slots) || 0),
      normCodePlat(p.plat), '6'].join('|');
  }
  if (Number(p.v) >= 5) {
    return [p.exp, p.iat, p.jti || '',
      String(Number(p.machines) || 0), String(Number(p.slots) || 0), '5'].join('|');
  }
  const uids = Array.isArray(p.uids) && p.uids.length
    ? p.uids.map(String)
    : (p.uid ? [String(p.uid)] : []);
  if (Number(p.v) >= 4) {
    return [p.exp, p.iat, p.jti || '', uids.join(','), p.mode || 'bound',
      String(Number(p.max) || 0), String(Number(p.slots) || 0)].join('|');
  }
  if (Number(p.v) >= 3) {
    return [p.exp, p.iat, p.jti || '', uids.join(','), p.mode || 'bound', String(Number(p.max) || 0)].join('|');
  }
  return p.exp + '|' + p.iat + '|' + (p.jti || '') + '|' + uids.join(',');
}

// ── 窗口额度（slots）──
// SLOT_MAX 必须与客户端 electron-app/slot-lock.js 的 DEFAULT_MAX_SLOTS 一致：
// 客户端物理上只能分配到 1..SLOT_MAX 号槽位，额度给再大也没意义。
const SLOT_MAX = Number(process.env.SLOT_MAX) > 0 ? Number(process.env.SLOT_MAX) : 8;

// 槽位号的「非法」哨兵 —— 必须与「未上报(0)」严格区分（2026-09-24 安全评估）。
// 旧实现把两者都算成 0，而 0 的语义是「不做额度判定」⇒ 越界值顺手领走了
// 「只该给无注入客户端的宽容」⇒ 一个 `--slot=9` 命令行参数即可无限开窗。
const SLOT_INVALID = -1;

// 是否收紧「有限额却未上报槽位」（默认收紧）。
// 客户端不会上报 0：_actSlot() 返回 0 时它干脆不把 slot 放进请求体
// （见 _p3_build.js L464 `if (slot > 0) reqBody.slot = slot;`），所以
// 「未上报」只可能来自「无注入的旧客户端」或「刻意不发字段的越界客户端」。
// 而 main.js 用 additionalArguments **同步**注入槽位（不依赖异步 executeJavaScript），
// 正规 EXE 一定带号 ⇒ 本项目至今从未对外分发 ⇒ 收紧零误伤。
// 要回退旧宽松语义：设环境变量 SLOT_STRICT=0。
const SLOT_STRICT = String(process.env.SLOT_STRICT || '1') !== '0';

// ── 在线权（live）总闸 ──
// 语义（2026-10-19 落地）：**码内 `live` 字段**决定「同一枚码同时允许几台机器在线」
// （跨端，不区分 exe/apk）。本常量只是**总闸**，用于出故障时一键全停执法。
//
//   · 码内 live = 0 / 缺失（**全部 v5/v6 老码**）⇒ 永不执法，行为与改造前逐字一致；
//   · 码内 live = 1 ⇒ 任意一端上线，另一端在下一次续期（≤15 分钟）被拒并停机；
//   · 码内 live = 2 ⇒ 允许 2 台同时在线。
//
// 总闸默认 **on**：新档位发码即生效，不需要再改 Render 环境变量（避免「发了码不生效」
// 的误判）。出问题改 LIVE_DIM=off 或 `_admin.js live-off` 即可（进程内立即生效）。
//
// 代价（已核过账）：带 live 的码，/renew 从 2 条 redis 命令变 3 条（多一次 stateSet 写心跳）
//   ⇒ 15 分钟周期下 8,640 条/月/窗口 ⇒ 500K 免费额度约 57 个在线窗口。
//   不带 live 的码**零增长**（走原来的只读路径）。
const LIVE_DIM_ENV = String(process.env.LIVE_DIM || 'on').trim().toLowerCase() === 'on';
// 运行时覆盖：null = 跟随环境变量；true/false = 管理命令强制（进程内，重启失效）
let _liveDimRuntime = null;
function liveDimOn() {
  return _liveDimRuntime === null ? LIVE_DIM_ENV : _liveDimRuntime;
}

/**
 * 归一化客户端上报的槽位号 —— **三态**，绝不能把「没报」和「乱报」压成一个值。
 *
 *   返回 0                = 「未上报」（客户端根本没带这个字段）
 *   返回 1..SLOT_MAX      = 合法槽位号
 *   返回 SLOT_INVALID(-1) = 「报了值但不合法」（0 / 非数字 / 越界）⇒ 调用方**必须拒绝**
 *
 * 为什么必须区分（2026-09-24 安全评估实测发现）：
 *   旧实现在第三态也返回 0，而 0 的语义是「不做额度判定」⇒ 越界值顺手领走了
 *   只该给无注入客户端的宽容。后果：`--slot=9`（在快捷方式后面加一个命令行参数，
 *   零技术门槛、不需要改任何代码）即可绕过窗口额度，991 个越界号每个都能免检开一个窗口。
 *   识别失败被当成了「缺席」而不是「可疑」—— 是归一化的方向本身错了。
 *
 * 为什么「未上报」仍宽松：老 EXE 没有槽位号注入（window.ptpNative.slot 不存在），
 *   若把「未上报」也当超限，一开额度就会把无注入的客户端全部打死。
 *   要收紧这一档请用 SLOT_STRICT（见常量定义处）。
 *
 * @param {*} v
 * @returns {number} 0、1..SLOT_MAX、或 SLOT_INVALID
 */
function normSlot(v) {
  const s = String(v == null ? '' : v).trim();
  if (s === '') return 0;                            // 真的没报 ⇒ 未上报（宽松）
  if (!/^[0-9]{1,3}$/.test(s)) return SLOT_INVALID;   // 报了非数字 ⇒ 可疑
  const n = parseInt(s, 10);
  if (n <= 0 || n > SLOT_MAX) return SLOT_INVALID;    // 0 / 越界 ⇒ 可疑
  return n;
}

// ── 客户端形态（端维度）── ★ 2026-09-26 新增
// 目的：让**一枚码可以同时在「电脑」和「手机」上激活**（两端各占各的席位额度）。
//   ⇒ machines 的语义随之变为「**每个端各**最多 N 台」：
//      machines=1 恰好 = 「1 台电脑 + 1 部手机」——这是产品定义，不是巧合。
//
// ⚠ 强度边界（必须如实说明，别当成"更强的绑定"）：
//   端标识是**客户端自报**的（EXE 由 preload 提供、APK 由 polyfill 提供）。在「客户端零密钥」
//   模型下服务端**无法强验证**它 —— 与现有的 `slot` 完全同级（slot 同样是自报）。
//   后果：愿意改客户端内存变量的人可以把「一台电脑伪装成手机」，多占一份额度
//   ⇒ machines=1 的实际机器上限 ≈ 2 台（与 `--machines 2` 相仿）。
//   它挡的是「随手把码转给朋友」（对方要伪装得会开 CDP / 改包），挡不住有心人。
//   真要加固只能给「端」引入**服务端可验证的凭据**，那要动「客户端零密钥」这个前提 ⇒ 未做。
//
// ⚠ 兜底必须归 'exe'，**不是拒绝**：老 EXE 的 preload 不提供该字段、老载荷也不上报。
//   把「缺失」当异常拒绝 ⇒ 一上线就把**全部存量客户**打死。归 'exe' 后它们的席位判定
//   与改造前**逐字一致**（改造前已绑的席位没有 plat 字段，同样按 exe 算，见 seatPlat）。
const PLAT_DEFAULT = 'exe';
const PLAT_APK = 'apk';

/**
 * 归一化客户端上报的端标识。只认 'apk'，其余（缺失 / 空串 / 大小写混乱 / 未知值）
 * **一律 'exe'**。刻意不做「非法即拒绝」：这不是权限维度（两端额度相同），
 * 拒绝对诚实客户零收益，却会把不上报的老客户端全部挡在门外。
 */
function normPlat(x) {
  return String(x == null ? '' : x).trim().toLowerCase() === PLAT_APK ? PLAT_APK : PLAT_DEFAULT;
}

/**
 * 归一化「**码内允许端**」（v6 端限定码，2026-10-04 新增）。
 * 与上面 normPlat() 的语义**刻意不同**，别混用：
 *   · normPlat()      = 归一客户端**上报**的端，兜底 'exe'（客户端只可能是 exe/apk）
 *   · normCodePlat()  = 归一码里**声明允许**的端，兜底 'any'（'any' = 两端都能用）
 * 返回 'exe' | 'apk' | 'any'。缺失 / 'any' / 未知一律 'any' ⇒ 全部 v5 码天然不限额。
 * ⚠ 必须与 keygen_v5.js 的 normPlat() **逐字一致**（那边默认也是 'any'）——
 *   两端口径一旦走偏，签出来的码服务端验签就会失配。
 */
function normCodePlat(x) {
  const s = String(x == null ? '' : x).trim().toLowerCase();
  return (s === 'exe' || s === 'apk') ? s : 'any';
}

/**
 * 一个席位属于哪个端。**旧席位没有 plat 字段 ⇒ 一律算 'exe'**。
 * 这是向后兼容的关键：改造前已绑的机器全部自然落在电脑档，
 * 不会因本次改动被踢掉，也不会重复占额。
 */
function seatPlat(s) {
  return (s && typeof s.plat === 'string' && s.plat.trim().toLowerCase() === PLAT_APK)
    ? PLAT_APK : PLAT_DEFAULT;
}

// ═══════════════════════════════════════════════════════════
// 授权 token（opaque、短期、可续期）
//
// 客户端只拿到这串 token，不含任何密钥。格式：
//   base64url(claims) + '.' + HMAC(claims).slice(0,16)
//
// claims = { uid, iat, exp, hardExp, jti, mode, v }
//   exp     — token 自身到期时间（= min(激活码剩余时间, 现在+TTL)）
//   hardExp — 激活码的绝对到期时间，续期不能越过它
//
// 不在服务端建映射表：Render 免费版没有持久存储，重启丢表会误锁付费用户。
// 全部状态压进 token 自身，服务端保持无状态。
// ═══════════════════════════════════════════════════════════

function signToken(claims) {
  const p = base64urlEncode(JSON.stringify(claims));
  return p + '.' + hmacHex(p).slice(0, 16);
}

function verifyToken(token) {
  const s = String(token || '').trim();
  const dot = s.lastIndexOf('.');
  if (dot <= 0) return null;
  const p = s.slice(0, dot);
  const sig = s.slice(dot + 1);
  if (hmacHex(p).slice(0, 16) !== sig) return null;
  let claims;
  try { claims = JSON.parse(base64urlDecode(p)); } catch (e) { return null; }
  // v5：token 主体是机器指纹 mid（不再是 uid）⇒ 旧 token 自然失效（硬切，见 v5 §2.3）
  if (!claims || !claims.mid || !claims.exp || !claims.hardExp) return null;
  return claims;
}

// ═══════════════════════════════════════════════════════════
// 状态存储（只用于"激活次数上限"）
//
// memory — 进程内 Map，重启即丢（软限制，够用于"防一码传遍全网"）
// redis  — Upstash REST API，持久
// 两种后端失败时都不抛错，退化为"不做次数限制"，不影响正常激活。
// ═══════════════════════════════════════════════════════════

const memStore = new Map();

async function stateGet(jti) {
  if (STATE_BACKEND === 'redis') {
    try {
      const r = await fetch(UPSTASH_URL + '/get/' + encodeURIComponent('ptp:act:' + jti), {
        headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN },
      });
      const j = await r.json();
      if (j && typeof j.result === 'string' && j.result) {
        const arr = JSON.parse(j.result);
        // ⚠ v5 修正：这里原为 arr.map(String)，会把席位**对象**数组毁成 "[object Object]"。
        //   现在原样返回，由调用方按元素类型判断（席位判定只认对象元素）。
        return Array.isArray(arr) ? arr : [];
      }
      return [];
    } catch (e) {
      console.warn('[state] redis get 失败，退化为不限制:', e.message);
      return [];
    }
  }
  return (memStore.get(jti) || []).slice();
}

async function stateSet(jti, arr) {
  if (STATE_BACKEND === 'redis') {
    try {
      const val = JSON.stringify(arr);
      await fetch(
        UPSTASH_URL + '/set/' + encodeURIComponent('ptp:act:' + jti) + '/' + encodeURIComponent(val),
        { headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN } }
      );
    } catch (e) {
      console.warn('[state] redis set 失败:', e.message);
    }
    return;
  }
  memStore.set(jti, arr.slice());
}

// ═══════════════════════════════════════════════════════════
// 登录凭据留存（v6）— 与授权判定**完全无关**
//
// 用途：客户游戏登录信息丢失时，由管理员按其激活码协助找回。
// 性质：这是「客户账号凭据托管」，不是授权数据 —— 所以：
//   · 任何失败都不得影响 /renew 的返回（授权绝不能被它拖累）
//   · 读不到 ≠ 没有（同席位表，用 ok 区分，免得「抓不到」被误读成「没存过」）
// key：ptp:lg:<jti>，值为 { "<slot>": { uid, token, mid8, at }, "__hist": [ … ] }
//   · 数字键（slot）→ **每窗口最新一条**：多开时一个窗口一个游戏账号，
//     不带 slot 存会互相覆盖，最后只剩最后一个窗口的。
//   · "__hist" → **该码登录过的全量历史**（2026-09-26 加）：
//     数字键是「覆盖写」，同窗口换号就丢旧凭据；历史是追加写，专门用来回答
//     「这枚码都用过哪些账号」⇒ `logins <jti>` 两段都打。
// ═══════════════════════════════════════════════════════════

const LG_PREFIX = 'ptp:lg:';
const memLg = new Map();

// ★ 2026-09-26 新增：**历史留存**。
// 老实现只有 `{ "<slot>": {…最新一条…} }` —— 同一个窗口换号登录（或同一台机先后登录
// 多个账号）时 `data[slotKey]` 被**整条覆盖**，旧凭据再也查不到：事后 `logins <jti>`
// 只剩最后一条，客户之前用过的账号找不回来（德哥 2026-09-26 报的现象）。
// 现在额外追加一份 append-only 历史：同 token 去重、超出条数丢最旧。
//   · 键名 `__hist`（非数字 ⇒ 与槽位键天然不冲突；老数据没有这个键，读端两种形态都吃）
//   · 只影响「能查到什么」，不影响任何授权判定（本段整体仍在 /renew 的 try/catch 里）
const LG_HIST_KEY = '__hist';
const LG_HIST_MAX = 60;   // 每枚码最多留最近 60 条 —— 别让人把 redis 当免费网盘

/**
 * 把存储对象拆成「每窗口最新」+「历史全量」两半。
 * 读端**只认这两块** ⇒ 内部保留键（`__hist`）永远不会被当成一个窗口吐给 CLI。
 * 未知键一律忽略（防上游改结构后误显示）。
 */
function lgSplit(data) {
  const slots = {};
  const hist = [];
  const d = (data && typeof data === 'object') ? data : {};
  Object.keys(d).forEach(function (k) {
    const v = d[k];
    if (k === LG_HIST_KEY) {
      if (Array.isArray(v)) v.forEach(function (h) { if (h && h.token) hist.push(h); });
      return;
    }
    if (!/^\d+$/.test(k)) return;
    if (v && typeof v === 'object' && v.token) slots[k] = v;
  });
  // 展示用：新 → 旧（存储顺序仍按追加先后，排序只作用于返回的副本）
  hist.sort(function (a, b) { return String(b.at || '').localeCompare(String(a.at || '')); });
  return { slots: slots, hist: hist };
}


/** 读一枚码的登录凭据表。ok=false ⇒ 信息不可信（调用方据此区分「抓不到」与「没有」） */
async function lgGet(jti) {
  if (STATE_BACKEND === 'redis') {
    try {
      const r = await fetch(UPSTASH_URL + '/get/' + encodeURIComponent(LG_PREFIX + jti), {
        headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN },
      });
      if (!r.ok) return { ok: false, data: {} };
      const j = await r.json();
      // result 为 null ⇒ key 不存在 ⇒ 确实没存过（可信，不是故障）
      if (!(j && typeof j.result === 'string' && j.result)) return { ok: true, data: {} };
      const o = JSON.parse(j.result);
      return { ok: true, data: (o && typeof o === 'object' && !Array.isArray(o)) ? o : {} };
    } catch (e) {
      console.warn('[lg] 登录凭据读取失败:', e.message);
      return { ok: false, data: {} };
    }
  }
  return { ok: true, data: memLg.get(jti) || {} };
}

/** 写一枚码的登录凭据表（整块覆盖写 —— 1 码 1 key，容量恒定） */
async function lgSet(jti, data) {
  if (STATE_BACKEND === 'redis') {
    try {
      await fetch(
        UPSTASH_URL + '/set/' + encodeURIComponent(LG_PREFIX + jti) + '/' + encodeURIComponent(JSON.stringify(data)),
        { headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN } }
      );
      return true;
    } catch (e) {
      console.warn('[lg] 登录凭据写入失败:', e.message);
      return false;
    }
  }
  memLg.set(jti, data);
  return true;
}

/** 列出所有存过登录凭据的 jti（只读运维用）。失败返回 null，与「扫到 0 个」区分 */
async function lgListJtis() {
  if (STATE_BACKEND === 'redis') {
    try {
      const r = await fetch(UPSTASH_URL + '/keys/' + encodeURIComponent(LG_PREFIX + '*'), {
        headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN },
      });
      if (!r.ok) return null;
      const j = await r.json();
      if (!j || !Array.isArray(j.result)) return null;
      return j.result.map((k) => String(k).replace(/^ptp:lg:/, ''));
    } catch (e) {
      console.warn('[lg] 登录凭据扫描失败:', e.message);
      return null;
    }
  }
  return Array.from(memLg.keys());
}

// ═══════════════════════════════════════════════════════════
// 服务端延期（v7，2026-09-24）— 让客户「不换码」就刷新到期时间
//
// 问题：到期时间写在激活码里、由签名保护，而服务端**没有码的台账**（码是离线签的）
//   ⇒ /renew 只能「用旧 token 换新 token」，推不动 hardExp
//   ⇒ 客户每次续费都必须换码 + 在面板粘一次（多开时每个窗口都要粘一遍）。
//
// 做法：按 jti 记一个延期值，/verify 与 /renew 取「延期值优先，否则回落码内 exp」。
//   客户零操作，最长一个续期周期（5 分钟）自动拿到新到期时间；
//   jti 不变 ⇒ 席位表 ptp:act:<jti>、凭据表 ptp:lg:<jti> 都不断链。
//
// key：ptp:ext:<jti>，值为**绝对毫秒时间戳**（不是「天数」—— 天数会叠加、改语义后有歧义）
//
// ★ 读端为什么是「存在即覆盖」而不是 max(码exp, ext)：
//   若取 max，则 `extend --set <过去时间>`（退款／即时停用）**永远不生效** —— max 会选中
//   码内那个更大的值。所以读端一律「ext > 0 就用 ext」，「只增不减」的防手抖保护放在**写端**。
// ★ 失败退化（安全）：redis 读不到／未设过 ⇒ ext = 0 ⇒ 回落码内 exp ⇒ **永不比原来短**，
//   不会误伤已付费客户。
// ★ 与授权判定链的关系：只改 hardExp 这一个取值来源，八道闸（验签／黑名单×2／mid 一致性／
//   席位 revoked／窗口额度）逐字不动 ⇒ 延期只让「时间变长」，不会让「不该用的人能用」。
// ═══════════════════════════════════════════════════════════

const EXT_PREFIX = 'ptp:ext:';
const memExt = new Map();

/** 读一枚码的延期值（绝对毫秒）。0 = 未设过／读不到 ⇒ 调用方回落码内 exp */
async function extGet(jti) {
  const key = normJti(jti);
  if (!key) return 0;
  if (STATE_BACKEND === 'redis') {
    try {
      const r = await fetch(UPSTASH_URL + '/get/' + encodeURIComponent(EXT_PREFIX + key), {
        headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN },
      });
      if (!r.ok) return 0;
      const j = await r.json();
      const n = Number(j && j.result);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch (e) {
      console.warn('[ext] 延期值读取失败，按「无延期」处理:', e.message);
      return 0;
    }
  }
  const n = Number(memExt.get(key));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 写延期值。ms <= 0 表示**清除**延期（删 key），让到期回落到码内 exp */
async function extSet(jti, ms) {
  const key = normJti(jti);
  if (!key) return false;
  const n = Number(ms);
  const clearing = !Number.isFinite(n) || n <= 0;
  if (STATE_BACKEND === 'redis') {
    try {
      if (clearing) {
        // Upstash REST：/del/<key> 删键。失败也不抛 —— 退化成「仍按原延期」，不影响授权。
        await fetch(UPSTASH_URL + '/del/' + encodeURIComponent(EXT_PREFIX + key), {
          headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN },
        });
        return true;
      }
      await fetch(
        UPSTASH_URL + '/set/' + encodeURIComponent(EXT_PREFIX + key) + '/' +
          encodeURIComponent(String(Math.round(n))),
        { headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN } }
      );
      return true;
    } catch (e) {
      console.warn('[ext] 延期值写入失败:', e.message);
      return false;
    }
  }
  if (clearing) memExt.delete(key);
  else memExt.set(key, Math.round(n));
  return true;
}

/**
 * 生效到期时间 —— /verify 与 /renew 的**唯一**取值口（两处各写一套必然走偏）。
 * ext 存在 ⇒ 用它（允许被显式写到过去 = 即时停用）；否则回落码内 exp。
 */
async function effHardExp(jti, codeExp) {
  const ext = await extGet(jti);
  return ext > 0 ? ext : (Number(codeExp) || 0);
}

// ═══════════════════════════════════════════════════════════
// 席位表读取（v5 席位执法专用）— 必须能区分「读不到」与「空表」
//
// stateGet() 读失败时返回 []，与「这枚码还没有任何席位」无法区分。执法点若把
// 两者混为一谈，redis 抖一下就会把全部用户判成「无席位」⇒ 误杀；反过来把空表
// 当成「读不到」又会放过解绑后的机器。所以执法一律走这里：
//   ok=false（信息不可信）⇒ **不执法**（放行）—— 宁可漏一次，不误杀一批。
// ═══════════════════════════════════════════════════════════

/** jti 规范化 —— 席位表的钥匙。keygen 用 randomBytes(8).toString('hex') ⇒ 16 位小写 hex */
function normJti(x) {
  const s = String(x == null ? '' : x).trim().toLowerCase();
  return /^[0-9a-f]{16}$/.test(s) ? s : '';
}

/** 席位元素判定：v5 席位是对象 { mid, ... }；旧格式（字符串数组）一律不算席位 */
function isSeatObj(s) {
  return !!(s && typeof s === 'object' && typeof s.mid === 'string' && s.mid);
}

/**
 * 有效席位（未撤销）。
 * revoked=true 是「已解绑」：不占名额，但仍留在表里 —— 因为要能匹配到这台机器
 * 并把它踢掉（见 /renew 的席位复核）。若直接删掉，老机器就会被当成「无席位」放行。
 */
function activeSeats(seats) {
  return (Array.isArray(seats) ? seats : []).filter((s) => isSeatObj(s) && !s.revoked);
}

async function stateGetSeats(jti) {
  if (STATE_BACKEND === 'redis') {
    try {
      const r = await fetch(UPSTASH_URL + '/get/' + encodeURIComponent('ptp:act:' + jti), {
        headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN },
      });
      if (!r.ok) return { ok: false, seats: [] };
      const j = await r.json();
      // result 为 null ⇒ key 不存在 ⇒ 确实没有席位（可信，不是故障）
      if (!(j && typeof j.result === 'string' && j.result)) return { ok: true, seats: [] };
      const arr = JSON.parse(j.result);
      return { ok: true, seats: (Array.isArray(arr) ? arr : []).filter(isSeatObj) };
    } catch (e) {
      console.warn('[state] 席位表读取失败，本轮不执法:', e.message);
      return { ok: false, seats: [] };
    }
  }
  const arr = memStore.get(jti);
  return { ok: true, seats: (Array.isArray(arr) ? arr : []).filter(isSeatObj) };
}

/**
 * 列出所有存在席位表的 jti（只读运维/统计用）。
 * **失败返回 null** —— 调用方据此区分「扫不到」与「扫到 0 个」。
 */
async function stateListJtis() {
  if (STATE_BACKEND === 'redis') {
    try {
      const r = await fetch(UPSTASH_URL + '/keys/' + encodeURIComponent('ptp:act:*'), {
        headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN },
      });
      if (!r.ok) return null;
      const j = await r.json();
      if (!j || !Array.isArray(j.result)) return null;
      return j.result.map((k) => String(k).replace(/^ptp:act:/, ''));
    } catch (e) {
      console.warn('[state] 席位表扫描失败:', e.message);
      return null;
    }
  }
  return Array.from(memStore.keys());
}

// 席位统计（/health 用）：redis 后端全扫成本高，故缓存 5 分钟 + 后台刷新。
// /health 只读缓存，绝不因统计变慢 —— Render 健康检查超时会被判成服务不可用。
let _seatStat = { at: 0, busy: false, machines: 0, codes: 0 };

function seatStatCached() {
  if (STATE_BACKEND !== 'redis') {
    let machines = 0;
    let codes = 0;
    for (const arr of memStore.values()) {
      const n = activeSeats(arr).length;
      if (n) { machines += n; codes += 1; }
    }
    return { machines: machines, codes: codes };
  }
  // 后台刷新**必须吞掉异常**：Node 22 里未处理的 Promise 拒绝会**直接终止进程**，
  // 而这个刷新是「顺手统计」，绝不能因为一次 redis 抖动把整个服务带下去。
  // （_refreshSeatStat 内部的两处 fetch 已有 try/catch，这里是第二道保险。）
  if (!_seatStat.busy && Date.now() - _seatStat.at > 5 * 60 * 1000) {
    _refreshSeatStat().catch((e) => {
      console.warn('[state] 席位统计刷新失败（不影响服务）:', e && e.message);
    });
  }
  return _seatStat.at ? { machines: _seatStat.machines, codes: _seatStat.codes } : null;
}

async function _refreshSeatStat() {
  _seatStat.busy = true;
  try {
    const jtis = await stateListJtis();
    if (!jtis) return;
    let machines = 0;
    let codes = 0;
    for (const jti of jtis) {
      const g = await stateGetSeats(jti);
      if (!g.ok) return;              // 有一次读不到就整体放弃，不写半截统计
      const n = activeSeats(g.seats).length;
      if (n) { machines += n; codes += 1; }
    }
    _seatStat.at = Date.now();
    _seatStat.machines = machines;
    _seatStat.codes = codes;
  } finally {
    _seatStat.busy = false;
  }
}

/**
 * 该机器是否已被**显式解绑**（revoked）。
 *
 * 只有「席位表读得到、且这台机器的席位存在并带 revoked 标记」才返回 true。
 * 读不到 / 表为空 / 席位缺失一律 false —— 执法只认确凿的解绑证据。
 * 这是刻意的不对称：漏掉一台已被解绑的老机器，代价是「换机期间旧机多跑一会儿」；
 * 而把不确定情况判成违规，代价是「一次 redis 抖动踢掉全部在线客户」。
 */
async function seatIsRevoked(jti, mid) {
  const j = normJti(jti);
  const m = normMid(mid);
  if (!j || !m) return false;
  const g = await stateGetSeats(j);
  if (!g.ok) return false;
  const mine = g.seats.filter((s) => s.mid === m)[0];
  return !!(mine && mine.revoked);
}

/**
 * 一次读同时给出「解绑」与「被顶替」两项判定（2026-10-19）。
 *
 * 为什么不直接用 seatIsRevoked：/renew 每 15 分钟被每个在线窗口各调一次，
 * 多读一次 redis 就是配额翻倍（500K/月 是硬天花板）。这里把两项判定并到同一次
 * stateGetSeats 上 ⇒ **命令数不增**。
 *
 * 返回：
 *   ok=false      ⇒ 席位表读不到（信息不可信）⇒ 调用方**不执法**（与 seatIsRevoked 同一原则）
 *   revoked=true  ⇒ 已解绑（原语义，逐字保留）
 *   kicked=true   ⇒ 被别的端顶替（在线权 live 执法）
 *   seats         ⇒ 原始席位数组（调用方要写回心跳时直接用，避免二次读）
 */
async function seatVerdict(jti, mid) {
  const j = normJti(jti);
  const m = normMid(mid);
  if (!j || !m) return { ok: false, revoked: false, kicked: false, seats: [] };
  const g = await stateGetSeats(j);
  if (!g.ok) return { ok: false, revoked: false, kicked: false, seats: [] };
  const mine = g.seats.filter((s) => s.mid === m)[0];
  return {
    ok: true,
    revoked: !!(mine && mine.revoked),
    // 被踢只在「没被解绑」时才算：解绑是更权威的判定，文案也该走解绑那条
    kicked: !!(mine && mine.kickedAt && !mine.revoked),
    seats: g.seats,
  };
}

/**
 * 在线权（live）执法 —— 一次调用完成「本人上线 + 超额席位被顶替」。
 *
 * 语义：liveMax = 同一枚码**同时在线的机器台数上限**（跨端，不区分 exe/apk）。
 * 规则（后上线者胜）：
 *   1. 本人刚激活 / 刚续期 ⇒ beatAt = now（宣示在线）；
 *   2. 其它活跃席位按 beatAt 降序，只有前 liveMax-1 个能保持在线，其余标 kickedAt。
 *
 * ⚠ 被顶替用**独立字段 kickedAt**，绝不复用 revoked：
 *   revoked 会释放名额（activeSeats 过滤掉它）⇒ 第 3 台能挤进来 ⇒ 买 2 台变无限台。
 *
 * @returns {number} 本次被顶替掉的台数
 */
function applyLiveWindow(seats, mid, liveMax, now) {
  const limit = Number(liveMax) || 0;
  if (limit <= 0) return 0;
  const mine = (Array.isArray(seats) ? seats : []).filter((s) => isSeatObj(s) && s.mid === mid)[0];
  if (!mine) return 0;
  // 本人在线（激活 / 续期都算一次心跳）
  mine.beatAt = now;
  mine.kickedAt = 0;
  mine.kickedBy = null;
  const others = (Array.isArray(seats) ? seats : [])
    .filter((s) => isSeatObj(s) && s.mid !== mid && !s.revoked)
    .sort((a, b) => (Number(b.beatAt) || 0) - (Number(a.beatAt) || 0));
  const keep = Math.max(0, limit - 1);   // 本机占一个名额
  let kicked = 0;
  others.forEach((s, i) => {
    if (i < keep) {
      // 额度允许它在线：若曾被踢过则复位（额度调大 / 名额腾出后自然复活）
      s.kickedAt = 0;
      s.kickedBy = null;
    } else if (!s.kickedAt) {
      s.kickedAt = now;
      s.kickedBy = String(mid).slice(0, 8);
      kicked++;
    }
  });
  return kicked;
}

// ═══════════════════════════════════════════════════════════
// 简易限流（内存，防暴力试码）
// 只按来源 IP 计数；重启清零。Render 免费版重启会丢，属预期。
// ═══════════════════════════════════════════════════════════

const rateBuckets = new Map();

function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  const b = rateBuckets.get(key);
  if (!b || now > b.reset) {
    rateBuckets.set(key, { n: 1, reset: now + windowMs });
    return false;
  }
  b.n += 1;
  return b.n > limit;
}

const _rateCleanup = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets) {
    if (now > v.reset) rateBuckets.delete(k);
  }
}, 60 * 1000);
if (_rateCleanup && typeof _rateCleanup.unref === 'function') _rateCleanup.unref();

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

// ═══════════════════════════════════════════════════════════
// 健康检查
// ═══════════════════════════════════════════════════════════

app.get(['/', '/health'], (req, res) => {
  // 机器席位统计（只读）—— memory 后端直接遍历；redis 后端走 5 分钟缓存 + 后台刷新。
  // 席位按 jti 分散存储，全扫成本高（Upstash 是按 key 取），所以这里绝不让 /health
  // 因为统计而变慢；首次调用可能返回 null（缓存未热），属正常。
  // 2026-11-29：统计仍在这里触发（公开访问也维持缓存热度），但**只有 admin 视图会返回数字**。
  const stat = seatStatCached();

  // ── 公开面（Render healthCheckPath:/health、客户端探测、外部监控）──
  // 只回答「服务活着 + 载荷版本」。⚠️ 不要往这里加任何商业 / 配置字段：
  // 此前 boundMachines=100 / boundCodes=78 是无鉴权公开的 ⇒ 等于把「一共卖了多少套」挂在网上。
  const base = {
    ok: true,
    service: 'topwar-activation',
    version: _MANIFEST.version,
    t: Date.now(),
  };

  // ── 运维视图：带正确 x-admin-pin 才给（与 /__admin/* 同一套 PIN）──
  // 刻意**不用** adminDenied()：它校验失败会回 401/403，而 Render 拿 /health 当健康检查，
  // 401 会被判成「服务不健康」并重启。这里 pin 不对 = 普通访客，静默降级成 base。
  // 只认 header、不认 query：`?pin=` 会进 Render 访问日志，等于没藏。
  // ADMIN_PIN 未配置时 ⇒ 永远只有 base（fail-closed，不会「没配 PIN 反而全公开」）。
  const isAdmin = !!ADMIN_PIN && req.headers['x-admin-pin'] === ADMIN_PIN;
  if (!isAdmin) return res.json(base);

  res.json(Object.assign(base, {
    secretConfigured: !!SHARED_SECRET,
    // ★ v5：授权模型标识 + 席位统计（远程确认改造是否生效）
    authModel: 'v5-machine-seats',
    stateBackend: STATE_BACKEND,
    // 已占用的有效机器席位数 / 有席位的激活码数（null = 缓存未热或后端不可读）
    boundMachines: stat ? stat.machines : null,
    boundCodes: stat ? stat.codes : null,
    bootedAt: BOOTED_AT,
    // ── 防护状态（2026-09-16 新增）──
    // 放在 admin 视图里是为了「不用翻 Render 日志也能远程确认配置是否生效」。
    // 只报数量不报具体 mid/uid —— 数量不敏感，名单才敏感。
    payloadGate: PAYLOAD_TOKEN_GATE ? 'on' : 'off',
    bannedMidCount: BLACKLIST_MIDS.length + runtimeBannedMids.size,
    bannedUidCount: BLACKLIST_UIDS.length,
    bannedCodeCount: BLACKLIST.length,
    minPayloadVersion: MIN_PAYLOAD_VERSION || null,
    // ★ 2026-11-30：B 备服务自检结果 —— 回答「A 挂了 B 能不能顶上、版本是否同步」。
    //   match=false 就是 2026-11-30 那次事故的指标（B 落后 3 个版本却无人知晓）。
    backup: BACKUP_STATUS,
    // 窗口额度：客户端槽位号上限（= 客户端 slot-lock 的 DEFAULT_MAX_SLOTS）
    slotMax: SLOT_MAX,
    // 「有限额却未上报槽位」是否收紧（2026-09-24 安全加固）。远程确认用，不必翻日志。
    slotStrict: SLOT_STRICT ? 'on' : 'off',
    // 在线权（每端同时几台在线）是否执法（2026-10-17）。
    liveDim: liveDimOn() ? 'on' : 'off',
    // ★ 端维度席位：'mid+plat' = 席位按「机器 + 端」分组，machines = 每个端各最多 N 台。
    // 字段缺失 = 改造前的旧代码（只按 mid 算）。
    seatDim: 'mid+plat',
  }));
});

// ═══════════════════════════════════════════════════════════
// 维护模式 —— 主动切换 A/B（2026-11-06）
//
// 为什么需要：客户端只在「域名不可达」时才切备用域名。等 A 真把额度耗尽再切，
//   客户要白等 8 秒超时；这里让 A 主动回 503（几十毫秒），客户端立刻切 B。
//   客户端侧无需任何改动：503 属于可重试错误（isRetryableErr 只排除 401/403/404）。
//
// 存储：Redis key `ptp:maint`，值 = 说明文字。缺失/空 = 正常服务。
// 缓存：10 秒内存缓存 —— 否则每个 /renew 都要多打一次 Redis。
// 范围：只拦 /verify、/renew、/payload/*；
//       /health 与 /__admin/* 必须放行，否则没法监控、也没法恢复。
// 失败策略：**Redis 读不到时放行**（fail-open）。宁可漏一次维护，
//   也不要因为 Redis 抖动把全部在线客户打成 503。
// ═══════════════════════════════════════════════════════════

const MAINT_CACHE_MS = 10 * 1000;
let _maintCache = { at: 0, v: null };
let _memMaint = null;   // memory 后端（本地自测用；生产恒走 redis）

async function maintGet(force) {
  if (!force && Date.now() - _maintCache.at < MAINT_CACHE_MS) return _maintCache.v;
  let v = null;
  if (STATE_BACKEND === 'redis') {
    try {
      const r = await fetch(UPSTASH_URL + '/get/' + encodeURIComponent('ptp:maint'), {
        headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN },
      });
      const j = await r.json();
      if (j && typeof j.result === 'string' && j.result) v = j.result;
    } catch (e) {
      console.warn('[maint] redis get 失败，按正常放行:', e.message);
      v = null;
    }
  } else {
    v = _memMaint;
  }
  _maintCache = { at: Date.now(), v: v };
  return v;
}

async function maintSet(note) {
  if (STATE_BACKEND !== 'redis') {
    _memMaint = note || null;
    _maintCache = { at: Date.now(), v: note || null };
    return true;
  }
  try {
    const url = note
      ? UPSTASH_URL + '/set/' + encodeURIComponent('ptp:maint') + '/' + encodeURIComponent(note)
      : UPSTASH_URL + '/del/' + encodeURIComponent('ptp:maint');
    await fetch(url, { headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN } });
    _maintCache = { at: Date.now(), v: note || null };
    return true;
  } catch (e) {
    console.warn('[maint] redis set 失败:', e.message);
    return false;
  }
}

const MAINT_PATHS = ['/verify', '/renew', '/payload/manifest', '/payload/enc'];
app.use(async (req, res, next) => {
  if (MAINT_PATHS.indexOf(req.path) < 0) return next();
  const note = await maintGet();
  if (!note) return next();
  res.setHeader('Retry-After', '60');
  return res.status(503).json({
    ok: false,
    maintenance: true,
    error: 'maintenance_mode',
    note: note,
  });
});

// ═══════════════════════════════════════════════════════════
// POST /verify — 激活码校验 + 签发授权 token（★ v5：机器席位制）
//
// 入参：{ mid: string, code: string, slot?: number, uid?: string, plat?: 'exe'|'apk' }
//       mid  = 32 位 hex 机器指纹（**必填**）
//       uid  = 可选审计字段（写进席位表 uidAlias，**不参与判定**）
//       plat = 端标识（2026-09-26 新增）：席位按端分组 ⇒ 一枚码可「电脑 + 手机」各占一席；
//              缺失 / 异常一律按 'exe'（老客户端不上报，行为与改造前逐字一致）
// 出参：{ ok:true, token, tokenExp, hardExp, expireUtc, mid, plat, maxSlots, machineCount }
//      或 { ok:false, error, expired?, revoked?, machineLimit?, slotLimit? }
//
// 判定顺序（顺序即安全）：
//   密钥就绪 → 限流 → 字段校验 → 解码 → 验签 → 码黑名单 → mid 黑名单 → 过期
//     → 窗口额度（slots）→ 机器席位（machines，**按 plat 分组**）→ 签发 token
//
// ⚠ 顺序不可换：窗口额度（6a）必须在机器席位（6b）**之前**，
//   否则超窗口额度被拒的那次会白吃一个机器席位（v5 §7 S8 注）。
// ═══════════════════════════════════════════════════════════

app.post('/verify', async (req, res) => {
  try {
    // fail-closed：未配置密钥时不做任何验签，直接拒绝。
    // 若放任空密钥往下走，HMAC 会退化成「任何人可签」，后果比不可用严重得多。
    if (!SHARED_SECRET) {
      return res.json({ ok: false, error: '服务端未配置 SHARED_SECRET，激活功能暂不可用' });
    }

    const ip = clientIp(req);
    if (rateLimited('verify:' + ip, RATE_LIMIT_PER_MIN, 60 * 1000)) {
      return res.status(429).json({ ok: false, error: '请求过于频繁，请稍后再试' });
    }

    const body = req.body || {};
    // v5：主维度是机器指纹 mid（必填）；uid 降级为可选审计字段（写进席位表 uidAlias）
    const mid = normMid(body.mid);
    const uid = normUid(body.uid);
    // 端标识（'exe' | 'apk'）：席位**按端分组**计名额 ⇒ 一枚码可「电脑 + 手机」各占一席。
    // 缺失 / 异常一律 'exe' ⇒ 老载荷（不上报该字段）的行为与改造前逐字一致。
    const plat = normPlat(body.plat);
    const code = String(body.code || '').trim();
    // 客户端实例的槽位号：0=未上报、1..SLOT_MAX=合法、SLOT_INVALID=非法（见 normSlot）
    const slot = normSlot(body.slot);

    if (!mid) return res.json({ ok: false, error: '缺少或无效的设备标识（mid）' });
    if (!code) return res.json({ ok: false, error: '请输入激活码' });

    // ⛔ 槽位号非法 ⇒ 立即拒绝，不进入解码 / 席位流程。
    // 这是「加一个 --slot 参数换无限窗口」的封堵点：越界值不再被归一成「未上报」而免检。
    // 正规客户端只可能上报 1..SLOT_MAX（客户端物理上限 DEFAULT_MAX_SLOTS），故零误伤。
    if (slot === SLOT_INVALID) {
      console.log('[verify] ⛔ 拒绝：槽位号非法 slot=' + JSON.stringify(body.slot) +
        ' mid=' + mid.slice(0, 8) + ' ip=' + ip);
      return res.json({
        ok: false, slotLimit: true, slot: 0, maxSlots: SLOT_MAX,
        error: '程序窗口标识非法（' + String(body.slot).slice(0, 12) +
          '）。请关闭多余的窗口，用正常方式（快捷方式）重新打开程序后重试。',
      });
    }

    // 1. 解码
    let payload;
    try {
      payload = JSON.parse(base64urlDecode(code));
    } catch (e) {
      return res.json({ ok: false, error: '激活码格式无效' });
    }

    if (!payload || !payload.v || !payload.exp || !payload.iat || !payload.sig) {
      return res.json({ ok: false, error: '激活码缺少必要字段' });
    }
    // v5/v6/v7：三种机器席位码都接受 —— v5 无端限定，v6 带端限定，
    // v7 在 v6 之上再加「同时在线台数」（2026-10-19）。
    // v2–v4 分支在 codeSignData 里保留但不再走到（见 v5 §2.3）。
    if (Number(payload.v) !== 5 && Number(payload.v) !== 6 && Number(payload.v) !== 7) {
      return res.json({ ok: false, error: '不支持的激活码版本（本服务仅接受 v5/v6/v7 机器席位码）' });
    }

    // 2. 验签（签名串见 codeSignData；v5 = exp|iat|jti|machines|slots|5，
    //    v6 = exp|iat|jti|machines|slots|plat|6）
    const expectedSig = hmacHex(codeSignData(payload)).slice(0, 16);
    if (payload.sig !== expectedSig) {
      return res.json({ ok: false, error: '签名校验失败：激活码无效或被篡改' });
    }

    // 2b. ★ 端限定（v6 码）—— 「这枚码允许在哪个端激活」
    //   allowPlat ∈ {'exe','apk','any'}：'any'/缺失 ⇒ 不限（两端都能用，兼容全部 v5 码）；
    //   'exe'/'apk' ⇒ 只准该端，与客户端上报端（plat）不一致即拒。
    //   ⚠ allowPlat 已含在签名串里（codeSignData v6）⇒ 客户改不动它；
    //     但 plat 是客户端自报值（可伪造）⇒ 挡的是「随手把码用到另一端的诚实客户」，
    //     挡不住刻意伪装端的有心人（与席位分端同一天花板，见 PLAT_DEFAULT 注释）。
    //   位置：在验签之后、黑名单之前 —— 先把「码无效/被篡改」报出来，再判端。
    const allowPlat = normCodePlat(payload.plat);
    if (allowPlat !== 'any' && allowPlat !== plat) {
      console.log('[verify] ⛔ 拒绝：端限定不匹配 码允许=' + allowPlat + ' 上报=' + plat +
        ' jti=' + (payload.jti || '-') + ' mid=' + mid.slice(0, 8) + ' ip=' + ip);
      return res.json({
        ok: false, platLimit: true,
        allowPlat: allowPlat, actualPlat: plat,
        error: '此激活码仅授权' + (allowPlat === PLAT_APK ? '手机端' : '电脑端') +
          '使用，当前为' + (plat === PLAT_APK ? '手机端' : '电脑端') +
          '。如需在' + (plat === PLAT_APK ? '手机端' : '电脑端') + '使用，请联系管理员。',
      });
    }

    // 3. 黑名单（吊销）
    if (payload.jti && BLACKLIST.indexOf(payload.jti) >= 0) {
      return res.json({ ok: false, error: '此激活码已被吊销' });
    }

    // 3b. 机器黑名单（按「机器」封禁）—— v5 主执法维度，与上面的 jti 相互独立
    // 放在这里而不是更早：先让「码本身无效」的错误优先报出来，
    // 免得被吊销的码在黑名单机器上试的时候，提示语误导成「设备被停用」。
    // uid 维度降级为可选叠加（v5 §6.2）：只在客户端显式上报了 uid 时才查。
    if (isMidBanned(mid) || (uid && isUidBanned(uid))) {
      console.log('[verify] ⛔ 拒绝：设备或账号已被封禁 mid=' + mid.slice(0, 8) +
        ' uid=' + (uid || '-') + ' ip=' + ip);
      return res.json({
        ok: false, revoked: true,
        error: '此设备已被停用，请联系管理员',
      });
    }

    // 4. 过期检查（用服务器时间）
    //    hardExp = **生效**到期：服务端延期值（若有）优先，否则用码内 exp（见 EXT 区注释）。
    //    ⇒ 管理员 `_admin.js extend` 之后，客户**不换码**也能在下次激活/续期拿到新时间。
    const codeExp = new Date(payload.exp).getTime();
    if (isNaN(codeExp)) {
      return res.json({ ok: false, error: '到期时间解析失败' });
    }
    const hardExp = await effHardExp(payload.jti, codeExp);
    const now = Date.now();
    if (now >= hardExp) {
      return res.json({ ok: false, expired: true, error: '激活码已过期' });
    }

    // 5. 适用范围 —— v5 整段删除（mode / uids / wl 全部废弃，见 v5 §7 S6）
    // 现在「谁能用」只由 mid 席位决定，不再有「账号绑定 / 白名单」两种模式。

    // 6a. 窗口额度（按「同时开几个程序窗口」授权）
    // 这是「卖几个窗口」的执法点：客户端每个实例激活时上报自己的槽位号，
    // 超出额度直接拒绝 —— 第 N+1 个窗口拿不到 token，任务起不来。
    // ⚠ 必须放在 6b 之前：否则超限被拒的那次激活会白白吃掉一个账号额度。
    const slots = Number(payload.slots) || 0;
    // ① 有额度却「未上报槽位」⇒ 收紧时直接拒绝。
    //    正规 EXE 一定带号（main.js 用 additionalArguments **同步**注入，不依赖异步
    //    executeJavaScript），未上报只可能来自「无注入的老客户端」或「刻意不带字段的
    //    越界客户端」（--slot>=100 时 _actSlot() 归 0 ⇒ 请求体里干脆没有 slot 字段）。
    //    本项目从未对外分发 ⇒ 不存在前一种 ⇒ 零误伤。要回退宽松：SLOT_STRICT=0。
    if (SLOT_STRICT && slots > 0 && slot === 0) {
      console.log('[verify] ⛔ 拒绝：有限额但未上报槽位 jti=' + (payload.jti || '-') +
        ' mid=' + mid.slice(0, 8) + ' ip=' + ip);
      return res.json({
        ok: false, slotLimit: true, slot: 0, maxSlots: slots,
        error: '无法确认程序窗口编号。请用正常方式（快捷方式）启动程序后重试。',
      });
    }
    // ② 超出额度 ⇒ 拒绝
    if (slots > 0 && slot > slots) {
      console.log('[verify] ⛔ 拒绝：超出窗口额度 slot=' + slot + '/' + slots +
        ' uid=' + uid + ' jti=' + (payload.jti || '-') + ' ip=' + ip);
      return res.json({
        ok: false, slotLimit: true,
        slot: slot, maxSlots: slots,
        error: '此激活码仅授权 ' + slots + ' 个程序窗口，当前已是第 ' + slot +
          ' 个。如需更多窗口，请联系管理员升级授权。',
      });
    }

    // 6b. 机器席位判定（v5；取代原「激活次数上限」）
    // 席位表 key 仍是 ptp:act:<jti>，但存的是**对象数组**（不再是 uid 数组）：
    //   [{ mid, firstSeen, lastSeen, lastIp, uidAlias }]
    // 三条路径（v5 §6.1）：
    //   mid 已在表     → 老机器，不占新席位（重装 / 清缓存都走这条 ⇒ 不吃席位）
    //   mid 不在且未满 → 占一席
    //   mid 不在且已满 → 拒绝（machineLimit）
    // machines=1 时自然退化成「首次激活绑机器」—— 不需要额外代码。
    const machines = Number(payload.machines) || 0;
    // ★ 在线权（v7 码）：同码同时在线台数上限。0 / 缺失（全部 v5/v6 老码）⇒ 不执法。
    const liveMax = Number(payload.live) || 0;
    let machineCount = 0;
    // 响应里回报的端 —— **不一定等于请求里的 plat**：换端请求可能被忽略（见下方分支）。
    // 单独用一个变量，是因为「客户端请求的端」与「本机实际所属的端」是两件事。
    let respPlat = plat;
    if (payload.jti) {
      const g = await stateGetSeats(payload.jti);
      if (!g.ok) {
        // 席位表不可读：既判不了限额，**更不能写回** —— 写回会用「只含本机」的新表
        // 覆盖真实表，把已绑的其它机器静默清空（老实现的真实缺陷）。
        // 处置：放行本次激活，席位表保持不动，并在日志里留痕。
        console.warn('[verify] 席位表不可读，本次跳过席位判定（不写回）jti=' + payload.jti +
          ' mid=' + mid.slice(0, 8));
      } else {
        const seats = g.seats;
        // ★ 2026-09-26 端维度：名额**按端分组**算 —— machines = 「每个端各最多 N 台」。
        //   电脑的席位不占手机的额度，反之亦然 ⇒ machines=1 即「1 台电脑 + 1 部手机」。
        //   必须用 seatPlat() 而不是裸 s.plat：改造前写入的老席位没有该字段，要按 'exe' 计
        //   （否则老客户的席位会被当成"不存在"，已绑机器被误判成新机器去抢名额）。
        const samePlat = activeSeats(seats).filter((s) => seatPlat(s) === plat);
        // hit 含**已撤销**的席位：解绑过的机器再激活时要能认出它（复用原席位、复位 revoked）
        const hit = seats.filter((s) => s.mid === mid)[0];
        const hitActive = !!(hit && !hit.revoked);
        // 本机**已经在目标端占着席** ⇒ 老机器（重装系统 / 清缓存 / 重复点激活），
        // 续用原席位、**不占新名额**。这一条就是「重装不吃自己席位」的保证。
        const alreadyHere = hitActive && seatPlat(hit) === plat;
        if (alreadyHere) {
          respPlat = seatPlat(hit);
          hit.lastSeen = now;
          hit.lastIp = ip;
          if (uid) hit.uidAlias = uid;
        } else if (hitActive) {
          // ── 本机已在【另一个端】占着席 ──
          // 正常客户不会发生（plat 由客户端壳硬编码）。它真实的用途是**旧席位自动归位**：
          // 改造前激活的席位没有 plat 字段（一律按 exe 计），客户装上带 plat 的新壳之后，
          // 手机端席位会自动从 exe 档挪进 apk 档、电脑端名额随之释放 —— 零人工干预。
          //
          // ⚠ 归位**必须查目标端额度**，而名额已满时**不换端、但仍放行**（不是拒绝）：
          //   · 不查额度 ⇒ 一台机器只要换个端上报，就能把原端名额"腾"出来，
          //     总上限被放大（machines=1 时实测能从 2 台涨到 3 台）；
          //   · 改成拒绝 ⇒ 一台**已付费授权**的机器会因为一次换端请求被锁在门外，
          //     而它的端本来就由壳硬编码、根本不该变 —— 拿客服事故去换一个不存在的场景。
          //   两种处置都**不增加任何端的席位数** ⇒ 不变量恒成立：
          //   ★ 每个端的**有效席位数 ≤ machines** ⇒ 总机器数 ≤ machines × 端数。
          const fromPlat = seatPlat(hit);
          if (machines === 0 || samePlat.length < machines) {
            hit.plat = plat;
            console.log('[verify] ↔️ 席位换端 mid=' + mid.slice(0, 8) + ' ' +
              fromPlat + '→' + plat + ' jti=' + payload.jti);
          } else {
            console.log('[verify] ⓘ 换端被忽略：' + plat + ' 端名额已满 ' +
              samePlat.length + '/' + machines + '，保持 ' + fromPlat +
              ' mid=' + mid.slice(0, 8) + ' jti=' + payload.jti);
          }
          respPlat = seatPlat(hit);
          hit.lastSeen = now;
          hit.lastIp = ip;
          if (uid) hit.uidAlias = uid;
        } else {
          // ── 本机不在有效席位里：全新机器，或解绑后重来 ⇒ 必须占一个目标端名额 ──
          if (machines > 0 && samePlat.length >= machines) {
            console.log('[verify] ⛔ 拒绝：机器席位已满 mid=' + mid.slice(0, 8) +
              ' plat=' + plat + ' jti=' + payload.jti +
              ' 本端席位=' + samePlat.length + '/' + machines + ' ip=' + ip);
            return res.json({
              ok: false, machineLimit: true,
              machineCount: samePlat.length, maxMachines: machines,
              error: '此激活码在' + (plat === PLAT_APK ? '手机端' : '电脑端') + '已绑定 ' +
                machines + ' 台设备，本机不在授权范围内。如需换机，请联系管理员解绑。',
            });
          }
          if (hit) {
            // 解绑后又被重新激活：复位该席位（firstSeen 重新计时，留痕便于对账）
            hit.revoked = false;
            hit.plat = plat;
            // ★ 2026-10-19：旧的「被顶替」标记必须一起清 —— 否则解绑换机后
            //   首次续期就被判 kicked（客户刚激活就掉线，且报错指向"另一端在用"）。
            hit.kickedAt = 0;
            hit.kickedBy = null;
            hit.firstSeen = now;
            hit.lastSeen = now;
            hit.lastIp = ip;
            hit.uidAlias = uid || null;
            console.log('[verify] ♻️ 复用已解绑的席位（重新激活）mid=' + mid.slice(0, 8) +
              ' plat=' + plat + ' jti=' + payload.jti);
          } else {
            seats.push({ mid: mid, plat: plat, firstSeen: now, lastSeen: now, lastIp: ip, uidAlias: uid || null });
            console.log('[verify] 新占机器席位 ' + (samePlat.length + 1) + '/' + (machines || '不限') +
              ' plat=' + plat + ' jti=' + payload.jti + ' mid=' + mid.slice(0, 8));
          }
          respPlat = plat;
        }
        // ★ 在线权（v7）：本人刚激活 ⇒ 宣示在线，同码其它端超额席位被顶替。
        //   · 必须放在名额判定**之后**、stateSet **之前** —— 名额不变量先成立，再看在线数；
        //   · 只改席位对象字段（beatAt / kickedAt / kickedBy），不增删数组元素 ⇒
        //     「每端有效席位 ≤ machines」这条不变量天然不受影响；
        //   · 必须整段包 try/catch 且异常**放行**：宁可这一次不执法，也不能因一个
        //     字段访问异常把正常客户拦在门外（/verify 的 catch 会返回 network:true，
        //     虽然不再清授权，但客户会看到"激活失败"）。
        if (liveMax > 0 && liveDimOn()) {
          try {
            const nKicked = applyLiveWindow(seats, mid, liveMax, now);
            if (nKicked > 0) {
              console.log('[verify] ⏫ 在线权抢占：本机上线，顶掉 ' + nKicked + ' 台 jti=' +
                payload.jti + ' live=' + liveMax + ' mid=' + mid.slice(0, 8) + ' plat=' + plat);
            }
          } catch (e) {
            console.warn('[verify] 在线权判定异常，本次不执法（放行）:', e.message);
          }
        }
        await stateSet(payload.jti, seats);
        // 对外计数 = **本机实际所属端**的席位（换端被忽略时仍是原端）。
        // 客户端拿它显示「第 N 台」；若给全局数，手机端会看到「2/1」这种自相矛盾的提示。
        machineCount = activeSeats(seats).filter((s) => seatPlat(s) === respPlat).length;
      }
    }

    // 7. 签发短期 token（claims 主体 = mid）
    const tokenExp = Math.min(hardExp, now + TOKEN_TTL_HOURS * 3600 * 1000);
    const claims = {
      mid: mid,                 // ★ v5：token 绑死这台机器的指纹（/renew 会比对该值）
      iat: now,
      exp: tokenExp,
      hardExp: hardExp,
      jti: payload.jti || '',
      // 窗口额度随 token 走：/renew 时用它复核客户端上报的槽位号
      maxSlots: slots,
      // ★ 2026-10-17 补：槽位号必须一起签进 token。
      //   历史缺陷：claims 只带 maxSlots、不带 slot ⇒ /renew 签发新 token 时
      //   `slot: slot` 也无从取，只能靠 body 现取 ⇒ 「token 属于第几号窗口」
      //   这件事在 token 里根本不存在，任何基于 claims.slot 的比对都会静默跳过
      //   （不报错、不告警，看起来一切正常）。
      //   ⚠ 仅签发、不在本批新增拒绝分支：窗口号可能因启动方式变化而变，
      //     直接比对会误杀正常客户。真正的「1 码 1 窗」由在线席位表执法。
      slot: slot,
      machineCount: machineCount,
      // ★ 2026-10-19：在线权额度必须随 token 走。
      //   /renew 只验 opaque token、不重解码激活码 ⇒ 拿不到码内 live
      //   ⇒ 不签进 token 就只能在 /verify 那一次执法，续期阶段完全失守。
      live: liveMax,
      v: 2,
    };
    const token = signToken(claims);

    // 审计日志（溯源）—— 万一日后发现载荷被转发、或有人倒卖，这行能圈出
    // 「哪个码、哪台机器、什么时候、从哪个 IP 激活的」。Render 日志可检索，
    // 所以即使没有持久存储，事后也查得到。uid 只作审计别名，**不参与判定**。
    console.log('[verify] ok mid=' + mid.slice(0, 8) + ' uid=' + (uid || '-') +
      ' plat=' + plat + ' jti=' + (payload.jti || '-') + ' ip=' + ip +
      ' 本端席位=' + machineCount + '/' + (machines || '不限') +
      ' 到期=' + new Date(hardExp).toISOString());

    return res.json({
      ok: true,
      mid: mid,
      uid: uid || null,
      // 端标识 —— **本机实际所属的端**（服务端归一化后的 'exe' | 'apk'）。
      // ⚠ 与请求里的 plat 可能不同：换端请求在目标端名额已满时会被忽略（见席位分支）。
      plat: respPlat,
      token: token,
      tokenExp: tokenExp,
      hardExp: hardExp,
      expireMs: hardExp,
      expireUtc: new Date(hardExp).toISOString(),
      // 窗口额度（0 = 不限）—— 客户端据此在启动时提示「本码只授权 N 个窗口」
      maxSlots: slots,
      slot: slot,
      machineCount: machineCount,
      maxMachines: machines,
      // 在线权上限（0 = 不执法）—— 客户端忽略，仅供排障对照
      liveMax: liveMax,
    });
  } catch (e) {
    // ⚠⚠ 这里的 network:true 是**必需品，不是可选优化**。
    // 客户端 _p3_build.js 的失败判定是 `invalid: !j.network`：
    //   · 有 network:true ⇒ 走「网络/服务端故障」分支 ⇒ 计数重试、保留本地授权
    //   · 没有          ⇒ invalid:true ⇒ 客户端把它当**权威拒绝** ⇒ 立即清授权 + 停机
    // 服务端自己抛异常（redis 结构性错误、JSON 异常、undefined 属性访问…）是
    // **基础设施故障**，与「这枚码无效」毫无关系。少了这个字段，一次 TypeError
    // 就会让当次所有激活请求的客户看到"激活码无效"，并清掉他们已有的授权状态。
    return res.json({
      ok: false, network: true,
      error: '服务器错误：' + (e && e.message ? e.message : String(e)),
    });
  }
});

// ═══════════════════════════════════════════════════════════
// POST /renew — 静默续期（滚动签发新 token）★ v5
//
// 入参：{ token, mid, slot? }
// 出参：{ ok:true, token, tokenExp, hardExp }
//      或 { ok:false, error, expired?, revoked?, invalid? }
//
// 判定顺序：验 token → 到期 → 码黑名单 → mid 黑名单 → ★mid 一致性 → 窗口额度 → 签新 token
//   · ★mid 一致性 = v5 的核心执法点（token 绑机器 ⇒ 转发 token 无效）
//   · 续期时重新校验黑名单 —— 这是「吊销」能在有限时间内生效的唯一机制。
//   · 续期不能越过 hardExp（激活码的绝对到期时间）。
// ═══════════════════════════════════════════════════════════

app.post('/renew', async (req, res) => {
  try {
    if (!SHARED_SECRET) {
      return res.json({ ok: false, error: '服务端未配置 SHARED_SECRET，激活功能暂不可用' });
    }

    const ip = clientIp(req);
    if (rateLimited('renew:' + ip, 60, 60 * 1000)) {
      return res.status(429).json({ ok: false, error: '请求过于频繁，请稍后再试' });
    }

    const body = req.body || {};
    const token = String(body.token || '').trim();
    if (!token) return res.json({ ok: false, error: '缺少 token' });

    // 客户端实例的槽位号：0=未上报、1..SLOT_MAX=合法、SLOT_INVALID=非法（见 normSlot）
    const slot = normSlot(body.slot);

    // ⛔ 槽位号非法 ⇒ 直接拒绝（与 /verify 同一把尺子）。
    // 拦的是「本地槽位缓存被改大」这类情形：越界值不再归一成 0 而绕过下方额度复核。
    if (slot === SLOT_INVALID) {
      console.log('[renew] ⛔ 拒绝：槽位号非法 slot=' + JSON.stringify(body.slot) +
        ' ip=' + ip);
      return res.json({
        ok: false, invalid: true, slotLimit: true, slot: 0, maxSlots: SLOT_MAX,
        error: '程序窗口标识非法（' + String(body.slot).slice(0, 12) +
          '）。请关闭多余的窗口，用正常方式（快捷方式）重新打开程序后重试。',
      });
    }

    const claims = verifyToken(token);
    if (!claims) {
      return res.json({ ok: false, error: 'token 无效', invalid: true });
    }

    const now = Date.now();
    // ★ 生效到期 = 服务端延期值（若有）优先，否则 token 里的 hardExp。
    //   这条让「管理员延期」无需换码就生效：客户下一个续期周期自动拿到新到期时间。
    //   ⚠ 下面 claims.exp（token 自身短期到期）**逐字不动** —— 断网兜底窗口必须保持 24h，
    //     把它一并拉长就是安全退化（见 render_app.js 顶部的短期化说明）。
    const effHard = await effHardExp(claims.jti, Number(claims.hardExp) || 0);
    if (now >= effHard) {
      return res.json({ ok: false, error: '授权已到期，请重新激活', expired: true });
    }
    if (now >= claims.exp) {
      return res.json({ ok: false, error: 'token 已过期，请重新连接', expired: true });
    }
    if (claims.jti && BLACKLIST.indexOf(claims.jti) >= 0) {
      return res.json({ ok: false, error: '此激活码已被吊销', revoked: true });
    }

    // 机器黑名单（按「机器」封禁）—— 这是「远程击杀」的执行点（v5 主维度）。
    // 返回 revoked 而不是 invalid：客户端把 revoked 当作「权威判定」，
    // 立即停机且不重试（invalid 也是权威判定，但语义上 revoked 更准确）。
    if (isMidBanned(claims.mid) || (claims.uid && isUidBanned(claims.uid))) {
      console.log('[renew] ⛔ 拒绝：设备或账号已被封禁 mid=' +
        String(claims.mid || '-').slice(0, 8) + ' ip=' + ip);
      return res.json({
        ok: false, revoked: true,
        error: '此设备已被停用，请联系管理员',
      });
    }

    // ── ★ v5 核心：mid 一致性复核（S12）──
    // token 里签了 mid，客户端续期时必须上报**同一台机器**的指纹。
    // 这一条让「客户 A 把自己的 token 复制给客户 B」直接失效：
    // B 的 mid 不同 ⇒ 比对失败 ⇒ 返回 invalid（权威判定，客户端停机）。
    // ⚠ 天花板：防不住「反编译 EXE 把 mid 硬编码成常量」——那种情况只能靠
    //   「同 mid 多网段」告警发现，不自动封（v5 §5.3）。
    const reqMid = normMid(body.mid);
    if (!reqMid || reqMid !== claims.mid) {
      console.log('[renew] ⛔ 拒绝：mid 不一致 req=' + String(reqMid || '-').slice(0, 8) +
        ' token=' + String(claims.mid || '-').slice(0, 8) + ' ip=' + ip);
      return res.json({
        ok: false, invalid: true,
        error: '设备标识与授权不一致，请重新激活',
      });
    }

    // ── ★ 席位复核（解绑 + 在线权，**一次读**）──
    // 解绑（/__admin/unbind*）把席位标成 revoked 而不是删掉，正是为了这里能踢人：
    // 老机器手里还握着未过期的 token，不做这一步它就能一直续期下去，「解绑」等于没解 ——
    // 客户把电脑卖掉之后，旧机器照样跑。
    // ⚠ 只认「确凿的证据」（seatVerdict.ok 为真才判）：redis 抖动或席位缺失时放行。
    //   把不确定的情况判成违规，会用一次基础设施抖动误杀全部在线客户。
    // ⚠ 合并成一次读的另一个原因：/renew 每 15 分钟被每个在线窗口各调一次，
    //   多读一条 redis = 配额直接翻倍（500K/月 是硬天花板）。
    let verdict = { ok: false, revoked: false, kicked: false, seats: [] };
    try {
      verdict = await seatVerdict(claims.jti, claims.mid);
    } catch (e) {
      console.warn('[renew] 席位表读取异常，本次不执法（放行）:', e.message);
    }
    if (verdict.ok && verdict.revoked) {
      console.log('[renew] ⛔ 拒绝：席位已被解绑 mid=' + String(claims.mid).slice(0, 8) +
        ' jti=' + claims.jti + ' ip=' + ip);
      return res.json({
        ok: false, invalid: true, unbind: true,
        error: '本机的授权席位已被释放（换机 / 解绑）。请在需要使用的电脑上重新激活；' +
          '若仍在本机使用，请联系管理员。',
      });
    }

    // ── ★ 在线权（v7 码）：被顶替 ⇒ 权威拒绝；仍在线 ⇒ 更新心跳并踢掉超额席位 ──
    // 码内 live = 0（全部 v5/v6 老码）⇒ 整段跳过 ⇒ 命令数与改造前逐字一致（2 条）。
    // live > 0 ⇒ 多一次 stateSet（心跳）⇒ 3 条。
    const liveMax = Number(claims.live) || 0;
    if (liveMax > 0 && liveDimOn() && verdict.ok) {
      try {
        if (verdict.kicked) {
          console.log('[renew] ⛔ 拒绝：已被另一端顶替 mid=' + String(claims.mid).slice(0, 8) +
            ' jti=' + claims.jti + ' live=' + liveMax + ' ip=' + ip);
          return res.json({
            ok: false, invalid: true, kicked: true,
            error: '此激活码同时只允许 ' + liveMax + ' 台设备在线，本机已被另一端顶替。' +
              '如要在这台设备继续使用，请点「重新激活」（激活码会自动回填）。',
          });
        }
        const nKicked = applyLiveWindow(verdict.seats, claims.mid, liveMax, now);
        await stateSet(claims.jti, verdict.seats);
        if (nKicked > 0) {
          console.log('[renew] ⏫ 在线权抢占：本机续期在线，顶掉 ' + nKicked + ' 台 jti=' +
            claims.jti + ' live=' + liveMax + ' mid=' + String(claims.mid).slice(0, 8));
        }
      } catch (e) {
        // 授权是主业，在线权是副业：写心跳失败**绝不能**让一次正常续期失败。
        console.warn('[renew] 在线权心跳写入失败，本次放行:', e.message);
      }
    }

    // ── 登录凭据留存（可选字段；**不是授权判定的一部分**）──
    // 客户端在 body 里带 lg = { uid, token }（游戏登录凭据，取自登录标签页的
    // accounts[i].data.serverInfoToken）。这里只做留存，不参与任何判定。
    // 整段 try/catch 吞掉所有异常：绝不能因为一次 redis 抖动，让一个授权
    // 完全正常的客户续期失败 —— 授权是主业，留存是副业。
    // 客户端只在凭据**变化时**才带这个字段 ⇒ 平时零额外 redis 命令。
    if (body.lg && typeof body.lg === 'object') {
      try {
        const lgToken = typeof body.lg.token === 'string' ? body.lg.token.trim() : '';
        // 长度闸门：正常凭据几百字节；超长一律当无效，防把 redis 当免费网盘
        if (lgToken && lgToken.length <= 4096) {
          const slotKey = String(slot || 0);
          // 角色名（可选，2026-09-26）：登录标签页里那个账号的显示名。
          //   ⚠ 它**不是**授权要素，纯台账展示；客户端可能不上报（老客户端 / 名字还没采到）
          //   ⇒ 一律缺省 null。取不到时**不要**回落成 uid —— 否则台账里分不清
          //     「没采到名字」与「这号真叫这个」。
          const lgName = typeof body.lg.name === 'string' ? body.lg.name.trim().slice(0, 64) : '';
          const g = await lgGet(claims.jti);
          // ★ 2026-09-26 修：**读失败必须跳过本次留存**，绝不能用空对象去整块覆盖。
          //   故障注入实测过：redis /get 抖一下（返 500）⇒ `g.data` 拿到 `{}` ⇒
          //   接着 `data[slotKey]=rec` 再整块写回，把**该码全部历史与其它窗口一起抹掉**
          //   （__hist 3 条 → 1 条、槽位 2 消失）。授权不受影响，但台账**永久**丢数据。
          //   代价仅是「这一次记不上」；客户端凭据变化时会再报，自愈。
          if (!g.ok) {
            console.warn('[renew] 登录凭据读取失败，本次跳过留存（不清空已有记录）jti=' + claims.jti);
          } else {
            const data = g.data || {};
            const rec = {
              uid: body.lg.uid ? String(body.lg.uid).slice(0, 32) : null,
              name: lgName || null,
              token: lgToken,
              mid8: String(claims.mid || '').slice(0, 8),
              at: new Date().toISOString(),
            };
            // ① 每窗口「最新一条」（老语义，逐字保留）
            data[slotKey] = rec;
            // ② 追加到全量历史（2026-09-26）—— 同窗口换号不再把旧凭据冲掉。
            //    去重：同一个 token 反复续期只留一条（客户端本就「变了才报」，双保险）。
            //    ★ 名字是**后到**的（首次上报时游戏还没进 Home）⇒ 它到的时候 token 没变，
            //      只靠 token 去重会把这次更新吃掉（历史里那条永远是没名字的）。
            //      所以额外开一条路：同 token 但「名字从空变非空」时就地回填。
            const hist = Array.isArray(data[LG_HIST_KEY]) ? data[LG_HIST_KEY] : [];
            const dup = hist.find(function (h) { return h && h.token === lgToken; });
            if (!dup) {
              hist.push({ slot: slot, uid: rec.uid, name: rec.name, token: lgToken, mid8: rec.mid8, at: rec.at });
              while (hist.length > LG_HIST_MAX) hist.shift();   // 追加序 ⇒ shift 掉的是最旧那条
            } else if (!dup.name && rec.name) {
              dup.name = rec.name;
            }
            // ★ 再按 **uid** 补齐一遍（2026-09-26，德哥要「每条 token 都带角色名」）：
            //   本改造之前存下的记录压根没有 name 字段，而客户端只在**凭据变化**时才上报 ——
            //   同一个号的旧 token 可能永远不会再被报一次，光靠 token 匹配补不回来。
            //   uid 就是游戏账号标识 ⇒ 同 uid 角色名必然相同，可以一次性补齐。
            //   只填空、不覆盖：用户在前端手改过名字的那条要保住。
            if (rec.name && rec.uid) {
              hist.forEach(function (h) {
                if (h && !h.name && String(h.uid || '') === String(rec.uid)) h.name = rec.name;
              });
              Object.keys(data).forEach(function (k) {
                if (!/^\d+$/.test(k)) return;
                const s = data[k];
                if (s && !s.name && String(s.uid || '') === String(rec.uid)) s.name = rec.name;
              });
            }
            data[LG_HIST_KEY] = hist;
            await lgSet(claims.jti, data);
          }
        }
      } catch (e) {
        console.warn('[renew] 登录凭据留存失败（不影响续期）:', e && e.message);
      }
    }

    // ── 窗口额度复核 ──
    // 纵深防御：激活时已卡过一道，正常情况走到这里必然在额度内。
    // 这一道拦的是「客户端本地缓存被改大后继续要 token」以及
    // 「管理员事后调小额度」两种场景。返回 invalid 是权威判定，客户端会停机。
    const maxSlots = Number(claims.maxSlots) || 0;
    // ① 有额度却「未上报槽位」⇒ 收紧时拒绝（理由同 /verify 的 6a）。
    if (SLOT_STRICT && maxSlots > 0 && slot === 0) {
      console.log('[renew] ⛔ 拒绝：有限额但未上报槽位 jti=' + (claims.jti || '-') +
        ' mid=' + String(claims.mid || '-').slice(0, 8) + ' ip=' + ip);
      return res.json({
        ok: false, invalid: true, slotLimit: true, slot: 0, maxSlots: maxSlots,
        error: '无法确认程序窗口编号。请用正常方式（快捷方式）启动程序后重试。',
      });
    }
    // ② 超出额度 ⇒ 拒绝
    if (maxSlots > 0 && slot > maxSlots) {
      console.log('[renew] ⛔ 拒绝：超出窗口额度 slot=' + slot + '/' + maxSlots +
        ' mid=' + String(claims.mid || '-').slice(0, 8) + ' ip=' + ip);
      return res.json({
        ok: false, invalid: true, slotLimit: true,
        slot: slot, maxSlots: maxSlots,
        error: '此激活码仅授权 ' + maxSlots + ' 个程序窗口，当前已是第 ' + slot +
          ' 个。如需更多窗口，请联系管理员升级授权。',
      });
    }

    const tokenExp = Math.min(effHard, now + TOKEN_TTL_HOURS * 3600 * 1000);
    const next = signToken({
      mid: claims.mid,                    // ★ v5：续期后 token 仍绑同一台机器
      iat: now,
      exp: tokenExp,
      hardExp: effHard,
      jti: claims.jti,
      maxSlots: maxSlots,
      // ★ 2026-10-17 补：续期必须把 slot 原样传下去。
      //   缺了它，第一次续期就把 claims.slot 洗成 undefined ⇒ 之后所有
      //   「这个 token 属于几号窗口」的判断全部静默失效（无报错、无告警）。
      slot: slot,
      machineCount: Number(claims.machineCount) || 0,
      // ★ 2026-10-19：续期必须把在线权额度原样传下去（同 slot 的道理）。
      //   缺了它，第一次续期就把 claims.live 洗成 undefined ⇒ 在线权静默失效。
      live: liveMax,
      v: 2,
    });

    return res.json({
      ok: true,
      mid: claims.mid,
      uid: claims.uid || null,
      token: next,
      tokenExp: tokenExp,
      hardExp: effHard,
      expireUtc: new Date(effHard).toISOString(),
      // 窗口额度（0 = 不限）—— 客户端每次续期都会刷新本地缓存的额度
      maxSlots: maxSlots,
      slot: slot,
      // 强制升级 + 公告（未配置时为 undefined，客户端会忽略）
      minVersion: MIN_PAYLOAD_VERSION || undefined,
      notice: PAYLOAD_NOTICE || undefined,
    });
  } catch (e) {
    // ⚠⚠ 同 /verify：缺 network:true ⇒ 客户端 invalid:true ⇒ 清授权停机。
    // 这个端点的爆炸半径比 /verify 更大 —— 它每 15 分钟被**全部在线窗口**各调一次。
    // 只要这里漏一个属性访问引发的 TypeError，就是「全网客户同时掉授权」，
    // 而且客户端会静默清掉本地 token，客户必须重新输码。
    return res.json({
      ok: false, network: true,
      error: '服务器错误：' + (e && e.message ? e.message : String(e)),
    });
  }
});

// ═══════════════════════════════════════════════════════════
// 更新清单
// ═══════════════════════════════════════════════════════════

app.get('/script/manifest', (req, res) => {
  res.json(_MANIFEST);
});

// [DOWNLOAD_ENDPOINT] — 2026-09-15 已下线（retired）
//
// 原实现：res.send(_SCRIPT_V15) —— 无任何鉴权、无任何凭据校验。
// 任何人一条 `GET /script/download` 即可取得 475346 字节的完整明文脚本，
// 其中第 26-29 行即 _actSecret() 的分段密钥 → 等价于公开分发激活码签发权。
//
// 处置：脚本载荷改由受控通道分发（EXE 三层防护方案的 L1 .enc 载荷）。
// 保留 410 而非 404，便于区分「刻意下线」与「路由丢失」。
app.get('/script/download', (req, res) => {
  res.status(410).json({ ok: false, error: 'endpoint_retired' });
});
// [DOWNLOAD_ENDPOINT_END]

// ═══════════════════════════════════════════════════════════
// 载荷分发端点（P6 / L1）— /payload/*
//
// 与上面那对 /script/* 端点**彻底隔离**，不复用任何旧变量：
//   · /script/manifest 是 09-05 时代的「无签名公告栏」，结构不同，且旧客户端在调它
//   · /script/download 已下线（410）
// 这里发的两个文件就是 P5 的 dist/ 产物，逐字节原样：
//   GET /payload/manifest → dist/manifest.json（含 Ed25519 签名，客户端验签后才采信）
//   GET /payload/enc      → dist/code.enc     （AES-256-GCM 密文）
//
// 安全性说明：.enc 本身就不可读（无 AES 密钥），清单篡改会被客户端验签拒绝。
// 因此这两个端点即使公开也「不会让攻击者多拿到什么」——
// 真正的门槛是 AES 密钥只在 EXE 里 + L2 服务端签发的授权 token。
// ═══════════════════════════════════════════════════════════

/**
 * /payload/* 的准入判定。返回 true = 放行。
 *
 * 2026-09-17 补两道（v5 §12 ⑤ 收尾），此前的实现只验 token 有效 + 黑名单：
 *   ① **上报 mid 一致性**（`X-PTP-Mid` 头）—— token 是 HMAC 签名的，claims.mid 改不了；
 *      转发者把 token 给朋友，朋友的 EXE 会带上**自己**的 mid ⇒ 对不上就拒。
 *      缺失不拦（老 EXE 不带这个头），**不能改成必填** —— 那会把老客户端全部挡在更新之外。
 *      代价是「改包删掉这个头」能绕过；但那种人本来也能改包绕过一切，属于已声明的天花板。
 *   ② **席位解绑复核** —— 解绑/换机后，旧机器的 token 在到期前仍能下载新载荷，
 *      不该留这个窗口（与 /renew 同一把尺子：只在确凿解绑时才拒）。
 */
async function payloadGatePass(req, res) {
  if (!PAYLOAD_TOKEN_GATE) return true;
  const ip = clientIp(req);
  if (rateLimited('payload:' + ip, 60, 60 * 1000)) {
    res.status(429).json({ ok: false, error: 'too_many_requests' });
    return false;
  }
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  if (!m) {
    res.status(401).json({ ok: false, error: 'missing_bearer_token' });
    return false;
  }
  const claims = verifyToken(m[1]);
  if (!claims) {
    res.status(401).json({ ok: false, error: 'invalid_token' });
    return false;
  }
  // 机器黑名单（2026-09-16 补充；v5 换主维度为 mid）：原实现只验 token 是否有效/未过期，
  // 于是被封禁的机器在 token 到期前（最长 TOKEN_TTL_HOURS）仍能下载新载荷。
  // 虽然他也用不了（续期会被拒），但不该留这个窗口 —— 封了就该哪儿都进不去。
  if (isMidBanned(claims.mid) || (claims.uid && isUidBanned(claims.uid))) {
    res.status(403).json({ ok: false, error: 'device_banned' });
    return false;
  }
  if (claims.exp && Date.now() > Number(claims.exp)) {
    res.status(401).json({ ok: false, error: 'token_expired' });
    return false;
  }
  // ① 上报 mid 与本 token 的主体是否一致（仅在上报时校验，见函数头注释）
  const hdrMid = normMid(req.headers['x-ptp-mid'] || '');
  if (hdrMid && claims.mid && hdrMid !== claims.mid) {
    console.log('[payload] ⛔ 拒绝：上报 mid 与 token 不符 报=' + hdrMid.slice(0, 8) +
      ' token=' + String(claims.mid).slice(0, 8) + ' ip=' + ip);
    res.status(403).json({ ok: false, error: 'device_mismatch' });
    return false;
  }
  // ② 席位是否已被解绑（换机后旧机不该还能更新）
  if (await seatIsRevoked(claims.jti, claims.mid)) {
    console.log('[payload] ⛔ 拒绝：席位已解绑 mid=' + String(claims.mid).slice(0, 8) +
      ' jti=' + claims.jti + ' ip=' + ip);
    res.status(403).json({ ok: false, error: 'seat_revoked' });
    return false;
  }
  return true;
}

app.get('/payload/manifest', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  // ★ 2026-09-24：**清单不纳入 token 门禁**（门禁只罩下面的 /payload/enc）。三条理由：
  //   ① 清单里没有一个字的脚本 —— 只有 version/changelog/fileSize/sha256/签名（可公开元数据）；
  //   ② legacy 端点 /script/manifest 不受门禁、且免费提供等价的版本信息
  //      ⇒ 罩住它也挡不住任何东西，只让 `/payload/*` 这个前缀看起来比实际更严；
  //   ③ 面板的「检查更新」是**页面自己的裸 XHR**（`update_panel_src.js` 的 ptpFetchManifest，
  //      跨域且不带 Authorization —— 服务端 CORS 白名单也没有 Authorization）
  //      ⇒ 罩住它只会让每次检查先白吃一个 401 再走 legacy 兜底。
  //   ⇒ 「门的语义 = 保护脚本本体」，故只罩 /payload/enc。**别顺手把这行加回来。**

  let raw;
  try {
    raw = fs.readFileSync(PAYLOAD_MANIFEST_FILE, 'utf8');
  } catch (e) {
    // 503 而不是 404：文件「应该有但读不到」是部署问题，与路由不存在是两回事
    return res.status(503).json({
      ok: false, error: 'payload_manifest_unavailable', dir: PAYLOAD_DIR,
      hint: '把 P5 的 dist/manifest.json 放到该目录并提交部署',
    });
  }
  try { JSON.parse(raw); }
  catch (e) { return res.status(500).json({ ok: false, error: 'payload_manifest_corrupt' }); }

  res.type('application/json').send(raw);
});

app.get('/payload/enc', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!(await payloadGatePass(req, res))) return;

  let buf;
  try {
    buf = fs.readFileSync(PAYLOAD_ENC_FILE);
  } catch (e) {
    return res.status(503).json({
      ok: false, error: 'payload_enc_unavailable', dir: PAYLOAD_DIR,
      hint: '把 P5 的 dist/code.enc 放到该目录并提交部署',
    });
  }

  // 发布前自检：不是 PTP1 容器就拒绝分发。
  // 防的是「把明文脚本或半截文件误传到这个目录」——那种事故没有任何提示，
  // 客户端会一直解密失败，排查成本极高。
  if (buf.length < 12 || buf.slice(0, 4).toString('ascii') !== 'PTP1') {
    console.error('[payload] 拒绝分发：' + PAYLOAD_ENC_FILE + ' 不是 PTP1 容器（' + buf.length + ' 字节）');
    return res.status(500).json({ ok: false, error: 'payload_enc_bad_magic' });
  }

  res.set('Content-Type', 'application/octet-stream');
  res.set('Content-Length', String(buf.length));
  res.send(buf);
});

// ── 外壳（控制台 EXE）自更新 ────────────────────────────────
// 清单公开：只有版本/大小/sha256/签名，没有业务数据；客户端验签后才采信。
// 本体走与 /payload/enc 同一道 token 门禁（未授权不给下载 71MB 的可执行文件）。
app.get('/payload/app-manifest', (req, res) => {
  res.set('Cache-Control', 'no-store');
  let buf;
  try {
    buf = fs.readFileSync(APP_MANIFEST_FILE);
  } catch (e) {
    return res.status(404).json({
      ok: false, error: 'app_manifest_unavailable', dir: APP_DIR,
      hint: '把 _mk_app_manifest.js 生成的 app-manifest.json + PTP-Console.exe 放到该目录',
    });
  }
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.send(buf);
});

app.get('/payload/app', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!(await payloadGatePass(req, res))) return;

  let st;
  try {
    st = fs.statSync(APP_EXE_FILE);
    if (!st.isFile() || st.size < 1024 * 1024) throw new Error('size suspicious');
  } catch (e) {
    return res.status(404).json({
      ok: false, error: 'app_exe_unavailable', dir: APP_DIR,
      hint: '把 PTP-Console.exe 放到该目录并提交部署',
    });
  }
  // sendFile 自带 Range/ETag：71MB 断点续传不必自己写
  res.sendFile(APP_EXE_FILE, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="PTP-Console.exe"',
    },
  }, err => {
    if (err && !res.headersSent) {
      console.error('[app] 分发失败：' + (err.message || err));
      try { res.status(500).json({ ok: false, error: 'app_send_failed' }); } catch (e) {}
    }
  });
});

// ═══════════════════════════════════════════════════════════
// admin 端点
//
// 2026-09-15：PIN 去硬编码，改读环境变量；未配置时整体 403（fail-closed）。
// ═══════════════════════════════════════════════════════════

function adminDenied(req, res) {
  if (!ADMIN_PIN) {
    res.status(403).json({ ok: false, err: 'admin disabled: ADMIN_PIN not configured' });
    return true;
  }
  const pin = req.headers['x-admin-pin'] || (req.body && req.body.pin);
  if (pin !== ADMIN_PIN) {
    res.status(401).json({ ok: false, err: 'Unauthorized: invalid PIN' });
    return true;
  }
  return false;
}

// ── 维护模式开关（主动切换 A/B 用）──
// GET  查当前状态；POST { on:true|false, note:"原因" } 设置 / 清除。
// 生效是**秒级**（10 秒内存缓存），不需要重新部署 —— 这正是它相对「暂停服务」的价值：
//   客户收到 503 立刻切备用域名，而不是干等 8 秒超时。
app.get('/__admin/maintenance', async (req, res) => {
  if (adminDenied(req, res)) return;
  const note = await maintGet(true);
  res.json({ ok: true, on: !!note, note: note || null, host: req.headers.host || '', bootedAt: BOOTED_AT });
});

app.post('/__admin/maintenance', async (req, res) => {
  if (adminDenied(req, res)) return;
  const on = !!(req.body && req.body.on);
  const raw = (req.body && req.body.note) ? String(req.body.note) : '';
  const note = on ? (raw.trim().slice(0, 200) || 'maintenance') : null;
  const done = await maintSet(note);
  if (!done) return res.status(503).json({ ok: false, err: 'redis unavailable（维护标志没写进去）' });
  console.log('[maint] ' + (on ? '进入维护' : '解除维护') + ' note=' + (note || '-') + ' by ' + clientIp(req));
  res.json({ ok: true, on: on, note: note, host: req.headers.host || '' });
});

app.post('/__admin/set-manifest', (req, res) => {
  if (adminDenied(req, res)) return;
  const { version, buildDate, changelog, fileSize } = req.body;
  if (version) _MANIFEST.version = String(version);
  if (buildDate) _MANIFEST.buildDate = String(buildDate);
  if (changelog) _MANIFEST.changelog = Array.isArray(changelog) ? changelog : [changelog];
  if (fileSize) _MANIFEST.fileSize = Number(fileSize);
  console.log('[admin] manifest updated:', JSON.stringify(_MANIFEST));
  res.json({ ok: true, manifest: _MANIFEST });
});

// 该路由此前无任何校验，属「admin 路由无守卫」。虽然内容与公开的
// /script/manifest 同源、危害有限，但命名即契约，不应裸奔。
app.get('/__admin/manifest', (req, res) => {
  if (adminDenied(req, res)) return;
  res.json({ manifest: _MANIFEST });
});

// 查看授权模型与存储后端（只读，便于确认配置是否生效）
// v5：白名单（wl 模式）已废弃，此端点保留为兼容壳，只回报模型标识（v5 §7 S16）
app.get('/__admin/whitelist', (req, res) => {
  if (adminDenied(req, res)) return;
  res.json({
    ok: true,
    authModel: 'v5-machine-seats',
    whitelistDeprecated: true,
    note: '白名单 wl 模式已废弃，授权维度改为 mid 机器席位',
    stateBackend: STATE_BACKEND,
  });
});

// ── 封禁管理（2026-09-16 新增）──
// 用途：发现某人在倒卖/转发时，**立刻**停机，不必等 Render 重新部署。
// 注意运行时封禁重启即清 —— 止血后请把 mid 补进环境变量 BLACKLIST_MIDS 做永久封禁，
// 否则一次进程重启就把他放回来了。
app.get('/__admin/banned', (req, res) => {
  if (adminDenied(req, res)) return;
  res.json({
    ok: true,
    permanentMids: BLACKLIST_MIDS,              // 环境变量，重启仍在（v5 主维度）
    runtimeMids: Array.from(runtimeBannedMids), // 运行时，重启即清
    permanentUids: BLACKLIST_UIDS,              // uid 维度（审计，可选叠加）
    bannedCodes: BLACKLIST,                     // 按码吊销
  });
});

app.post('/__admin/ban', (req, res) => {
  if (adminDenied(req, res)) return;
  // v5：主维度改为 mid（32 位 hex 机器指纹）
  const mid = normMid((req.body && req.body.mid) || '');
  if (!mid) return res.status(400).json({ ok: false, err: 'mid 无效（应为 32 位 hex 机器指纹）' });
  runtimeBannedMids.add(mid);
  console.log('[admin] ⛔ 运行时封禁 mid=' + mid.slice(0, 8) + '（重启即清，请同步进 BLACKLIST_MIDS）');
  res.json({ ok: true, mid: mid, runtimeCount: runtimeBannedMids.size });
});

app.post('/__admin/unban', (req, res) => {
  if (adminDenied(req, res)) return;
  const mid = normMid((req.body && req.body.mid) || '');
  if (!mid) return res.status(400).json({ ok: false, err: 'mid 无效（应为 32 位 hex 机器指纹）' });
  const had = runtimeBannedMids.delete(mid);
  const permanent = BLACKLIST_MIDS.indexOf(mid) >= 0;
  console.log('[admin] ♻️ 解除运行时封禁 mid=' + mid.slice(0, 8) + '（命中=' + had + '）');
  res.json({
    ok: true, mid: mid, removed: had,
    // 环境变量里的封禁解不掉 —— 必须去 Render 改，否则调用方会误以为解封成功
    permanentRemains: permanent,
    hint: permanent ? '该 mid 仍在环境变量 BLACKLIST_MIDS 中，需去 Render 删除后重新部署' : '',
  });
});

// ── 在线权开关（2026-10-17）—— 应急预案要求的「10 秒止血」通道 ──
//
// 为什么必须有：在线权（LIVE_DIM）一旦执法，判断出错的代价是「客户开不了第二个窗口」
// 或「正常换机被锁在门外」。修代码 → 构建 → 推送 Render → 重启，最快也要 3~5 分钟，
// 期间客户一直在报错。这个端点把止血变成一条命令、1 秒生效、无需重启。
//
// 语义：只改**进程内**开关，不动环境变量 ⇒ Render 重启后回到 LIVE_DIM 的默认值。
//   这是刻意的 —— 止血是临时的；永久变更应该落到环境变量里（可审计、可复查）。
app.post('/__admin/live-off', (req, res) => {
  if (adminDenied(req, res)) return;
  _liveDimRuntime = false;
  console.log('[admin] 🛑 在线权已关闭（运行时止血，重启后恢复默认）');
  res.json({ ok: true, liveDim: 'off', runtime: true, envDefault: LIVE_DIM_ENV ? 'on' : 'off' });
});

app.post('/__admin/live-on', (req, res) => {
  if (adminDenied(req, res)) return;
  _liveDimRuntime = true;
  console.log('[admin] ▶️ 在线权已开启（运行时，重启后恢复默认）');
  res.json({ ok: true, liveDim: 'on', runtime: true, envDefault: LIVE_DIM_ENV ? 'on' : 'off' });
});

app.post('/__admin/live-auto', (req, res) => {
  if (adminDenied(req, res)) return;
  _liveDimRuntime = null;
  console.log('[admin] ↺ 在线权恢复跟随环境变量：' + (LIVE_DIM_ENV ? 'on' : 'off'));
  res.json({ ok: true, liveDim: LIVE_DIM_ENV ? 'on' : 'off', runtime: false });
});

app.get('/__admin/live', (req, res) => {
  if (adminDenied(req, res)) return;
  res.json({
    ok: true,
    liveDim: liveDimOn() ? 'on' : 'off',
    envDefault: LIVE_DIM_ENV ? 'on' : 'off',
    runtimeOverride: _liveDimRuntime,
  });
});

// ── 机器席位运维（v5 §10）—— 换机的**唯一出口** ──
//
// 背景：v5 改成「按机器绑定」以后，必然会遇到「我要换电脑」。没有这几条命令，
// 第一个换机的客户就会把你堵在那 —— v5 §12 把 ⑥ 定为**上线前置条件**，不是优化项。
//
// ★ 解绑的语义是「标 revoked」，**不是删记录**：
//   · 删掉 ⇒ 老机器在席位表里查无此人 ⇒ 按 seatIsRevoked 的「信息缺失不执法」原则被放行 ⇒ 踢不掉；
//   · 标 revoked ⇒ 名额立刻释放（/verify 只按未撤销计数），老机器下次续期被拒 ⇒ 真的踢掉。
//   于是「客户在新机器上激活」与「旧机器失效」两件事同时成立，不需要第二条机制。

function fmtSeat(s) {
  return {
    mid: s.mid,
    mid8: String(s.mid).slice(0, 8),
    // 端标识（2026-09-26）：换机排障时要能一眼看出「这台是电脑还是手机」——
    // 否则客户说"我电脑激活不了"时，你看到的只是两串 hex，分不清哪个该解绑。
    plat: seatPlat(s),
    revoked: !!s.revoked,
    // 在线权（2026-10-19）：被顶替的席位**仍占绑定名额**（不是 revoked），
    // 所以必须单列出来，否则运维会把它当成「正常在线」。
    kicked: !!s.kickedAt,
    kickedAt: s.kickedAt ? new Date(s.kickedAt).toISOString() : null,
    kickedBy: s.kickedBy || null,
    // 最后一次「激活 / 续期」心跳时间（live 码才有；老席位为 null）
    onlineAt: s.beatAt ? new Date(s.beatAt).toISOString() : null,
    firstSeen: s.firstSeen ? new Date(s.firstSeen).toISOString() : null,
    lastSeen: s.lastSeen ? new Date(s.lastSeen).toISOString() : null,
    lastIp: s.lastIp || null,
    uidAlias: s.uidAlias || null,
  };
}

// 汇总：所有有席位表的码（对账用 —— 谁绑了几台、最近什么时候活跃）
app.get('/__admin/bindings', async (req, res) => {
  if (adminDenied(req, res)) return;
  const jtis = await stateListJtis();
  if (!jtis) return res.status(503).json({ ok: false, err: '席位表不可读（redis 未配置或不可达）' });
  if (jtis.length > 500) {
    return res.status(413).json({ ok: false, err: '席位表过大（' + jtis.length + ' 个），请用 list-bind <jti> 单查' });
  }
  const codes = [];
  let machines = 0;
  for (const jti of jtis) {
    const g = await stateGetSeats(jti);
    if (!g.ok) return res.status(503).json({ ok: false, err: '读取席位表失败：' + jti });
    if (!g.seats.length) continue;
    const seats = g.seats.map(fmtSeat);
    const active = seats.filter((s) => !s.revoked).length;
    machines += active;
    codes.push({ jti: jti, active: active, revoked: seats.length - active, seats: seats });
  }
  codes.sort((a, b) => b.active - a.active);
  res.json({
    ok: true, stateBackend: STATE_BACKEND,
    codeCount: codes.length, machineCount: machines, codes: codes,
  });
});

// 单码明细：这枚码绑了哪几台机器
app.get('/__admin/list-bind', async (req, res) => {
  if (adminDenied(req, res)) return;
  const jti = normJti((req.query && req.query.jti) || (req.body && req.body.jti));
  if (!jti) {
    return res.status(400).json({ ok: false, err: 'jti 无效（应为 16 位 hex；可用 keygen_v5.js info <激活码> 查）' });
  }
  const g = await stateGetSeats(jti);
  if (!g.ok) return res.status(503).json({ ok: false, err: '席位表不可读（redis 未配置或不可达）' });
  const seats = g.seats.map(fmtSeat)
    .sort((a, b) => String(b.lastSeen || '').localeCompare(String(a.lastSeen || '')));
  res.json({
    ok: true, jti: jti, stateBackend: STATE_BACKEND,
    active: seats.filter((s) => !s.revoked).length,
    revoked: seats.filter((s) => s.revoked).length,
    seats: seats,
  });
});

// 登录凭据查询（v6）—— 客户登录信息丢失时，按其激活码协助找回
//   不带 jti ⇒ 全表；带 jti ⇒ 单码。两者返回同一形状：
//     { slots: { "<窗口号>": { uid, token, mid8, at } },   ← 每窗口**最新一条**
//       hist:  [ { slot, uid, token, mid8, at }, … ] }     ← 该码登录过的**全部**（新 → 旧）
//   ★ 2026-09-26：带上 hist —— 数字槽位是覆盖写，同窗口换号会丢旧凭据，只有历史能回答
//     「这枚码都用过哪些账号」。老数据没有 hist（空数组），语义不变。
// 返回的 token 就是客户游戏登录凭据本身（能直接登录该账号），所以这个端点
// 只走 adminDenied 门禁（无 PIN 一律拒绝），绝不放进公开路径。
app.get('/__admin/logins', async (req, res) => {
  if (adminDenied(req, res)) return;
  const rawJti = String((req.query && req.query.jti) || '').trim();
  const only = rawJti ? normJti(rawJti) : '';
  // 传了 jti 但格式不对 ⇒ 明确报错，**不要**静默降级成全表：
  // 手误打错的 jti 拿到一份全表输出，比拿到一个 400 更容易让人做错判断。
  if (rawJti && !only) {
    return res.status(400).json({ ok: false, err: 'jti 无效（应为 16 位 hex；可用 keygen_v5.js info <激活码> 查）' });
  }
  if (only) {
    const g = await lgGet(only);
    if (!g.ok) return res.status(503).json({ ok: false, err: '登录凭据表不可读（redis 未配置或不可达）' });
    const parts = lgSplit(g.data);
    // `slots` = 每窗口最新一条；`hist` = 该码登录过的**全部**凭据（新 → 旧）。
    // ★ 2026-09-26：老实现直接把整块 `g.data` 当 slots 吐出去 ⇒ 只能看到每窗口最后一条；
    //   现在两段都给，且不再把内部保留键（`__hist`）混进 slots。
    return res.json({
      ok: true, stateBackend: STATE_BACKEND, jti: only,
      slots: parts.slots, hist: parts.hist,
    });
  }
  const jtis = await lgListJtis();
  if (!jtis) return res.status(503).json({ ok: false, err: '登录凭据表不可读（redis 未配置或不可达）' });
  if (jtis.length > 500) {
    return res.status(413).json({ ok: false, err: '记录过多（' + jtis.length + ' 个），请用 logins <jti> 单查' });
  }
  const codes = [];
  for (const jti of jtis) {
    const g = await lgGet(jti);
    if (!g.ok) return res.status(503).json({ ok: false, err: '读取登录凭据失败：' + jti });
    const parts = lgSplit(g.data);
    if (!Object.keys(parts.slots).length && !parts.hist.length) continue;
    codes.push({ jti: jti, slots: parts.slots, hist: parts.hist });
  }
  res.json({ ok: true, stateBackend: STATE_BACKEND, codeCount: codes.length, codes: codes });
});

// ── 服务端延期（v7）—— 客户**不换码**就能刷新到期时间 ──
//
// 语义与 keygen_v5.js 的 renew **对齐**（两处各写一套必然走偏）：
//   base   = max(now, 当前生效到期)
//   target = base + days（或 until 指定的绝对时间）
//   默认 mode='add' 只增不减（手抖不会把已付费客户写短）；
//   mode='set' 才允许写短 —— 那是「退款 / 即时停用」的手段，顺手补上了
//   「旧码在它自己的 exp 之前永远有效」那个洞（停用不必再去改 Render 环境变量 + 重启）。
//
// body: { jti, codeExp?, days?, until?, mode?, clear? }
//   · jti     必填（16 位 hex）
//   · codeExp 这枚码自身的到期毫秒，由 _admin.js 从激活码解析后传入；
//             传裸 jti 时为 0（未知）⇒ **默认模式下拒绝执行**，免得把长授权写短。
//   · days    增加天数（>0，可小数）—— 与 until 二选一
//   · until   绝对到期（ISO 时间串 或 毫秒时间戳）
//   · mode    'set' ⇒ 允许写短（含写到过去 = 立刻停用）；缺省 = 只增不减
//   · clear   true ⇒ 删掉延期值（撤销此前延期，到期回落码内 exp）
app.get('/__admin/extend', (req, res) => {
  // GET 只是**部署探测口**：无 PIN 返回 401 = 新代码已在跑；404 = 还没部署。
  // （本项目既有探测法就是「admin 端点无 PIN ⇒ 401」；而 POST-only 路由对 GET 会落 404，
  //   那种 404 与「未部署」无法区分，所以这里补一个 GET 壳。）
  if (adminDenied(req, res)) return;
  res.json({
    ok: true,
    usage: 'POST /__admin/extend { jti, codeExp?, days?|until?, mode?, clear? }',
    stateBackend: STATE_BACKEND,
  });
});

// ── 只读：查一枚码的**生效到期**（含服务端延期）──────────────────────────────
// 为什么需要它（2026-10-20）：
//   `keygen_v5.js info <激活码>` 只能读**码内 exp**（签名里写死的那一份）；
//   而 `_admin.js extend` 写的是 ptp:ext:<jti>，**不改码** ⇒ 延期之后 info 永远显示旧日期，
//   运维答不出「这枚码现在到底还剩几天」。
//   本端点把 /verify、/renew 的读端口径原样搬过来：ext 存在即覆盖，否则回落码内 exp。
//   ⚠ 纯读：extGet 只读 redis / 内存，不写任何 key、不碰席位、不占 slots 额度。
app.get('/__admin/expire', async (req, res) => {
  if (rateLimited('admin:' + clientIp(req), 30, 60 * 1000)) {
    return res.status(429).json({ ok: false, err: '请求过于频繁，请稍后再试' });
  }
  if (adminDenied(req, res)) return;

  const jti = normJti((req.query && req.query.jti) || '');
  if (!jti) {
    return res.status(400).json({ ok: false, err: 'jti 无效（应为 16 位 hex；可用 keygen_v5.js info <激活码> 查）' });
  }

  // codeExp 由 CLI 从激活码解析后带上来（服务端不验签、不解析码串 —— 与 /__admin/extend 同口径）
  const q = Number((req.query && req.query.codeExp) || 0);
  const codeExp = Number.isFinite(q) && q > 0 ? q : 0;
  const now = Date.now();
  const ext = await extGet(jti);         // 0 = 未设过延期
  const eff = ext > 0 ? ext : codeExp;   // ★ 生效到期：与 /verify、/renew 完全一致
  const remainMs = eff > 0 ? eff - now : null;

  res.json({
    ok: true,
    jti: jti,
    now: now,
    codeExp: codeExp || null,
    ext: ext || null,
    eff: eff || null,
    source: ext > 0 ? 'ext' : (codeExp > 0 ? 'codeExp' : 'unknown'),
    remainMs: remainMs,
    expireUtc: eff > 0 ? new Date(eff).toISOString() : null,
    active: eff > 0 ? eff > now : null,
    stateBackend: STATE_BACKEND,
  });
});

app.post('/__admin/extend', async (req, res) => {
  // ★ 限速放在 adminDenied **之前**：这道闸要防的正是「离线暴力试 PIN」，
  //   放在认证之后只剩「防已认证的滥用」，等于没防。
  //   （既有 admin 路由均无限速，属遗留问题 —— 本轮只给新增端点补，未扩面改其它路由。）
  if (rateLimited('admin:' + clientIp(req), 30, 60 * 1000)) {
    return res.status(429).json({ ok: false, err: '请求过于频繁，请稍后再试' });
  }
  if (adminDenied(req, res)) return;

  const body = req.body || {};
  const jti = normJti(body.jti);
  if (!jti) {
    return res.status(400).json({ ok: false, err: 'jti 无效（应为 16 位 hex；可用 keygen_v5.js info <激活码> 查）' });
  }

  const now = Date.now();
  const have = await extGet(jti);              // 已设过的延期值（0 = 没设过）
  const codeExp = Number(body.codeExp) || 0;   // 码内 exp（调用方解析；0 = 未知）
  const cur = Math.max(codeExp, have);         // 当前生效到期
  const base = Math.max(now, cur);

  // 清除延期
  const isClear = body.clear === true || body.clear === 1 ||
    body.clear === '1' || body.clear === 'true';
  if (isClear) {
    const okc = await extSet(jti, 0);
    if (!okc) return res.status(503).json({ ok: false, err: '延期清除失败（redis 不可达？）' });
    console.log('[admin] 🧹 清除延期 jti=' + jti + ' 原值=' +
      (have ? new Date(have).toISOString() : '无') + ' ip=' + clientIp(req));
    return res.json({
      ok: true, jti: jti, cleared: true, prev: have || null,
      stateBackend: STATE_BACKEND,
      hint: '该码的到期已回落到激活码自身的 exp。客户无需操作。',
    });
  }

  // 目标时间
  let target;
  if (body.until !== undefined && body.until !== null && body.until !== '') {
    target = (typeof body.until === 'number' || /^\d+$/.test(String(body.until).trim()))
      ? Number(body.until)
      : new Date(String(body.until)).getTime();
    if (!Number.isFinite(target)) {
      return res.status(400).json({
        ok: false,
        err: 'until 解析失败：应为 ISO 时间（2027-01-01T00:00:00Z）或毫秒时间戳',
      });
    }
  } else {
    const days = Number(body.days);
    if (!Number.isFinite(days) || days <= 0) {
      return res.status(400).json({ ok: false, err: '需要 days（>0，可为小数）或 until' });
    }
    target = base + days * 86400000;
  }

  const isSet = String(body.mode || '').toLowerCase() === 'set';

  // 默认模式（只增不减）在「当前到期未知」时必须拒绝：
  //   否则 base 只能取 now ⇒ 会把客户**还剩很久**的授权写短。传激活码即可解。
  if (!isSet && cur <= 0) {
    return res.status(409).json({
      ok: false,
      err: '当前生效到期未知：这枚 jti 既没设过延期，本次也没带码内 exp。' +
        '默认模式按 now 起算会把客户原有授权写短。请改传激活码（自动解析 jti+exp），' +
        '或加 --set 显式覆盖。',
    });
  }

  // 只增不减：绝不让「已被延过期」的码因为一次手抖而变短（--set 才绕过）
  let next = target;
  if (!isSet && have > 0 && target < have) next = have;

  const okw = await extSet(jti, next);
  if (!okw) return res.status(503).json({ ok: false, err: '延期写入失败（redis 不可达？）' });

  const addedDays = Math.round(((next - base) / 86400000) * 100) / 100;
  console.log('[admin] ⏱ 延期 jti=' + jti + ' mode=' + (isSet ? 'set' : 'add') +
    ' 原到期=' + (cur ? new Date(cur).toISOString() : '未知') +
    ' → ' + new Date(next).toISOString() + ' days=' + addedDays + ' ip=' + clientIp(req));
  return res.json({
    ok: true, jti: jti, mode: isSet ? 'set' : 'add',
    prevExt: have || null, codeExp: codeExp || null,
    base: base, target: next, addedDays: addedDays,
    expireUtc: new Date(next).toISOString(),
    stateBackend: STATE_BACKEND,
    hint: '客户无需任何操作 —— 最长一个续期周期（5 分钟）自动生效；jti 未变，席位与凭据不断链。',
  });
});

// ═══════════════════════════════════════════════════════════
// 清场：**真删** redis key（purge）
//
// ⚠ 与 unbind* 的本质区别（动这个端点之前必读）：
//   unbind* 是「软解绑」—— 把席位标成 revoked 而**保留记录**，唯一目的就是让 /renew 的
//     seatIsRevoked() 能认出这台老机器并把它踢掉（否则客户卖掉电脑，旧机照样跑）。
//   purge 是「真删」—— 记录一旦消失，seatIsRevoked() 一律返回 false（见该函数注释
//     「读不到 / 表为空 / 席位缺失一律 false」）⇒ **已解绑的机器会复活**。
//   ⇒ purge 只适用于「未开卖 / 没有在保客户」的清场。一旦有真实客户，
//     删掉席位痕迹就等于把「换机拦截」废掉。
//
// 另外两个同键前缀后果各不相同，所以必须**分别点名**，不给「一把梭」默认值：
//   · ptp:ext:<jti>  延期值 —— 删了 ⇒ 该码到期**缩水**回码内 exp（等于变相提前到期）
//   · ptp:lg:<jti>   登录凭据托管 —— 删了 ⇒ 客户登录信息找不回（这就是该功能唯一用途）
//   （黑名单不在 redis：BLACKLIST_MIDS 走环境变量、runtimeBannedMids 在内存，天然不受影响）
//
// 两道机械闸门（把「purge 危险」编码进系统，不靠运维记性）：
//   ① 默认 dry-run：不显式传 force 一律只报告、不删。
//   ② 存在**未撤销席位**（= 有机器正在用这枚码）时，必须再显式传 acceptActive 才肯删。
//      这就是「开卖之后误跑 purge」的拦截点。
// ═══════════════════════════════════════════════════════════

const PURGE_PREFIXES = { act: 'ptp:act:', lg: 'ptp:lg:', ext: 'ptp:ext:' };
const PURGE_MAX_KEYS = 2000;   // 单请求上限：防误触把 upstash 命令数额度打爆
const PURGE_BATCH = 40;        // 单次 DEL 的 key 数（Upstash REST 走 URL，key 一多会被拒）

/**
 * 列出某 scope 的全部 key —— **若给了 jti，就只扫这一枚码的 key**（2026-10-01 加）。
 *
 * ⚠ 为什么必须支持 jti：没有它就没有「只清某一枚码的历史」这个动作 ——
 *   purge 只能按 scope 全局清，而事实上运维天天要的是「这一枚码重来一次」。
 *   加 jti 后语义**收窄但不变**：仍然区分「扫不到(null)」与「扫到 0 个([])」。
 *
 * **失败返回 null** —— 调用方必须区分「扫不到」与「扫到 0 个」：
 * 把扫不到当没有，运维就会以为清干净了（本系统反复强调的那个坑）。
 */
async function purgeListKeys(scope, jti) {
  // ★ jti 模式：key 形态是固定的 `前缀 + jti`，**不需要 keys 扫描**。
  //   但**必须真的查一次存在性** —— 见下面 2026-10-01 的修正说明。
  if (jti) {
    if (STATE_BACKEND !== 'redis') {
      const map = scope === 'act' ? memStore : (scope === 'lg' ? memLg : memExt);
      return map.has(jti) ? [jti] : [];       // memory 后端存的是裸 jti
    }
    // 🔴 2026-10-01 修正（**上一版这里是 `return [前缀+jti]` 无条件返回，是个真 bug**）：
    //   无条件返回会让"复核"永远报「还剩 1 个」——因为复核走的就是本函数，
    //   删完再扫，它照样吐一个 key 出来 ⇒ 明明删干净了却一直提示「未完全清空」。
    //   实测：第一次 --force 删完（DEL 命中，bindings 里该码确实消失），
    //   紧接着再跑一次 ⇒ `已删 0 个 / 复核剩余 1 个` —— 数字自相矛盾，就是这个 bug。
    //   ⇒ 必须用 EXISTS 真查一次。查不到就返回空数组（= 已经没了，与全局模式的语义对齐）。
    const key = PURGE_PREFIXES[scope] + jti;
    try {
      const r = await fetch(UPSTASH_URL + '/exists/' + encodeURIComponent(key), {
        headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN },
      });
      // ⚠ 探不到（网络/权限）⇒ 返回 null（=「扫不到」，不是「没有」）——
      //   保持与全局模式同一条纪律：绝不把"读不到"当"已清空"。
      if (!r.ok) return null;
      const j = await r.json();
      const n = Number(j && j.result);
      if (!Number.isFinite(n)) return null;
      return n > 0 ? [key] : [];
    } catch (e) {
      console.warn('[purge] jti 存在性探测失败 scope=' + scope + ':', e.message);
      return null;
    }
  }
  if (STATE_BACKEND !== 'redis') {
    // memory 后端的三个 Map 存的都是**裸 jti**（无前缀），与 redis 的 key 形态不同。
    // 这里统一返回「Map 的原始 key」，由 purgeDropKeys 决定是删 Map 条目还是 DEL 完整 key。
    const map = scope === 'act' ? memStore : (scope === 'lg' ? memLg : memExt);
    return Array.from(map.keys());
  }
  try {
    const r = await fetch(UPSTASH_URL + '/keys/' + encodeURIComponent(PURGE_PREFIXES[scope] + '*'), {
      headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN },
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || !Array.isArray(j.result)) return null;
    return j.result.map(String);
  } catch (e) {
    console.warn('[purge] key 扫描失败 scope=' + scope + ':', e.message);
    return null;
  }
}

/** 删除一批 key（入参即 purgeListKeys 的返回值形态）。返回删掉的条数；**-1 = 出错** */
async function purgeDropKeys(scope, keys, jti) {
  if (!keys.length) return 0;
  if (STATE_BACKEND !== 'redis') {
    const map = scope === 'act' ? memStore : (scope === 'lg' ? memLg : memExt);
    keys.forEach((k) => map.delete(jti || k));
    return keys.length;
  }
  try {
    // Upstash REST：/del/<k1>/<k2>/... —— 逐个 encodeURIComponent（key 里的冒号不能裸传）
    const path = keys.map((k) => encodeURIComponent(k)).join('/');
    const r = await fetch(UPSTASH_URL + '/del/' + path, {
      headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN },
    });
    if (!r.ok) return -1;
    const j = await r.json();
    const n = Number(j && j.result);
    return Number.isFinite(n) ? n : keys.length;
  } catch (e) {
    console.warn('[purge] 删除失败 scope=' + scope + ':', e.message);
    return -1;
  }
}

/** jti 形态校验：一律 16 位小写 hex（= 激活码内的 jti，也是 redis key 的尾段）。 */
function isJti(v) {
  return typeof v === 'string' && /^[0-9a-f]{16}$/.test(v);
}

app.get('/__admin/purge', (req, res) => {
  // GET 只是**部署探测口**：无 PIN 返回 401 = 新代码已在跑；404 = 还没部署。
  if (adminDenied(req, res)) return;
  res.json({
    ok: true,
    usage: 'POST /__admin/purge { scopes:["act"|"lg"|"ext"], jti?, force?, acceptActive? }' +
      ' —— 给 jti 则只清该码（16 位小写 hex）；不给则按 scope 清全部',
    scopes: Object.keys(PURGE_PREFIXES),
    stateBackend: STATE_BACKEND,
  });
});

app.post('/__admin/purge', async (req, res) => {
  // 限速同样放在 adminDenied **之前**：要防的正是「离线暴力试 PIN」。
  if (rateLimited('admin:' + clientIp(req), 30, 60 * 1000)) {
    return res.status(429).json({ ok: false, err: '请求过于频繁，请稍后再试' });
  }
  if (adminDenied(req, res)) return;

  const body = req.body || {};
  const raw = Array.isArray(body.scopes) ? body.scopes : (body.scopes ? [body.scopes] : []);
  const scopes = [];
  for (const s of raw) {
    const k = String(s == null ? '' : s).trim().toLowerCase();
    if (!PURGE_PREFIXES[k]) {
      return res.status(400).json({
        ok: false,
        err: 'scopes 含非法值 "' + String(s) + '"；只接受 ' + Object.keys(PURGE_PREFIXES).join(' / '),
      });
    }
    if (scopes.indexOf(k) < 0) scopes.push(k);
  }
  if (!scopes.length) {
    return res.status(400).json({
      ok: false,
      err: '必须显式指定 scopes（' + Object.keys(PURGE_PREFIXES).join(' / ') + '）：' +
        '这三个前缀的后果完全不同，所以不提供「一把梭」的默认值。',
    });
  }

  const on = function (v) { return v === true || v === 1 || v === '1' || v === 'true'; };
  const force = on(body.force);
  const acceptActive = on(body.acceptActive);
  const ip = clientIp(req);

  // ★ 2026-10-01 加：可选 jti —— 只清**这一枚码**的历史（不传则维持原语义：按 scope 全局清）。
  //   校验从严：必须 16 位小写 hex，防止把 `*` / 空格 / 路径符塞进 key 拼接。
  //   ⚠ 不做 toLowerCase「容错」：jti 的权威写法就是小写（keygen 生成、redis key 尾部、
  //     所有只读命令的回显都是小写）。这里如果悄悄收下大写，运维就会以为大写可用，
  //     而 CLI 侧是明确拒绝大写的 ⇒ 两边口径必须**一致地严**，不能一个放一个拦。
  let jti = '';
  if (body.jti != null && String(body.jti).trim() !== '') {
    const raw = String(body.jti).trim();
    if (!isJti(raw)) {
      return res.status(400).json({
        ok: false,
        err: 'jti 格式非法："' + raw + '"；必须是 16 位十六进制（小写），例如 1ff042f084442d2c' +
          (/^[0-9a-f]{16}$/i.test(raw) ? '（你给的是大写 —— 请改成小写）' : ''),
      });
    }
    jti = raw;
  }
  const scopeDesc = jti ? '仅 jti ' + jti : '全部 jti';

  // ── 第一步：把事实拿全（扫三类 key）──
  const detail = {};
  let totalKeys = 0;
  for (const s of scopes) {
    const keys = await purgeListKeys(s, jti || undefined);
    if (keys === null) {
      return res.status(503).json({
        ok: false, err: '扫描失败：' + s + '（redis 未配置或不可达）—— 不继续，避免把「扫不到」当「已清空」',
      });
    }
    if (keys.length > PURGE_MAX_KEYS) {
      return res.status(413).json({
        ok: false,
        err: s + ' 有 ' + keys.length + ' 个 key，超过单次上限 ' + PURGE_MAX_KEYS + '；请分批清',
      });
    }
    detail[s] = { keys: keys.length, sample: keys.slice(0, 5) };
    totalKeys += keys.length;
  }

  // ── 第二步：闸门②「有机器正在占用」──
  // 只在要动 act 时才算（lg/ext 不影响授权执法）。判据用 activeSeats 而不是「是否在保」：
  // 服务端根本不存码内 exp（席位对象只有 mid / 时间戳 / revoked），而「有未撤销席位」
  // 恰恰是更保守、更直白的信号 —— 它意味着「有机器正拿这枚码在跑」。
  // ★ jti 模式下只查这一枚码的占用（其余码与本次清理无关，不该拦）。
  let activeSeatCount = 0;
  let activeCodes = 0;
  if (scopes.indexOf('act') >= 0) {
    const actKeys = jti ? ['ptp:act:' + jti] : await purgeListKeys('act');
    if (actKeys === null) {
      return res.status(503).json({ ok: false, err: '读取席位列表失败（redis 不可达）' });
    }
    for (const k of actKeys) {
      const g = await stateGetSeats(String(k).replace(/^ptp:act:/, ''));
      if (!g.ok) {
        return res.status(503).json({
          ok: false, err: '读取席位失败：' + k + ' —— 不继续，避免把「读不到」当「无占用」',
        });
      }
      const n = activeSeats(g.seats).length;
      if (n) { activeSeatCount += n; activeCodes += 1; }
    }
  }

  const base = {
    scopes: detail, totalKeys: totalKeys, jti: jti || null, scopeDesc: scopeDesc,
    activeSeats: activeSeatCount, activeCodes: activeCodes,
    stateBackend: STATE_BACKEND,
  };

  // ── 第三步：dry-run（**永远放行** —— 它一个字节都不删，没有理由挡）──
  // ⚠ 闸门②的判定刻意放在 dry-run **之后**：否则「有机器在用时连看一眼报告都不行」，
  //   运维必须先加 acceptActive 才看得到事实，属于本末倒置（2026-09-24 冒烟 T4 抓出）。
  const wouldBlock = activeSeatCount > 0 && !acceptActive;
  if (!force) {
    console.log('[admin] 🔍 purge dry-run scopes=' + scopes.join(',') + ' jti=' + (jti || '-') +
      ' keys=' + totalKeys + ' activeSeats=' + activeSeatCount + ' ip=' + ip);
    return res.json(Object.assign({}, base, {
      ok: true, dryRun: true, wouldBlock: wouldBlock,
      hint: '这是 dry-run（**没有删任何东西**）。确认无误后加 force:true 再跑。',
      warn: '⚠ 真删不可撤销：席位痕迹消失后，已解绑的机器会复活（换机拦截失效）。' +
        (wouldBlock ? ' 另：当前有 ' + activeSeatCount + ' 台机器正在占用，真删还需 acceptActive。' : ''),
    }));
  }

  // ── 第四步：闸门②（只拦**真要删**的动作）──
  if (wouldBlock) {
    console.log('[admin] ⛔ purge 被挡：有 ' + activeSeatCount + ' 台机器正在占用 ip=' + ip);
    return res.status(409).json(Object.assign({}, base, {
      ok: false, blocked: true,
      err: '检测到 ' + activeSeatCount + ' 台机器正在占用 ' + activeCodes + ' 枚码。' +
        'purge 会**真删**席位记录，使「已解绑的机器复活」（换机拦截随之失效）。' +
        '若确认这些都不是在保客户（未开卖 / 只有自己的测试机），加 acceptActive 再跑。',
    }));
  }

  // ── 第五步：真删（分批）──
  const deleted = {};
  const failed = {};
  for (const s of scopes) {
    const keys = await purgeListKeys(s, jti || undefined);
    if (keys === null) { failed[s] = 'rescan-failed'; continue; }
    let done = 0;
    for (let i = 0; i < keys.length; i += PURGE_BATCH) {
      const n = await purgeDropKeys(s, keys.slice(i, i + PURGE_BATCH), jti || undefined);
      if (n < 0) { failed[s] = 'del-failed'; break; }
      done += n;
    }
    deleted[s] = done;
  }

  // ── 第四步：复核（验证，而不是假定）──
  const left = {};
  for (const s of scopes) {
    const k = await purgeListKeys(s, jti || undefined);
    left[s] = k === null ? null : k.length;   // null 明确表示「复核不出来」，不与 0 混淆
  }

  try { await _refreshSeatStat(); } catch (e) {
    console.warn('[admin] purge 后席位统计刷新失败:', e && e.message);
  }

  const allGone = scopes.every((s) => left[s] === 0);
  console.log('[admin] 🧹 purge 完成 scopes=' + scopes.join(',') + ' jti=' + (jti || '-') +
    ' deleted=' + JSON.stringify(deleted) + ' left=' + JSON.stringify(left) +
    ' activeSeatsBefore=' + activeSeatCount + ' ip=' + ip);
  return res.json(Object.assign({}, base, {
    ok: allGone && !Object.keys(failed).length,
    dryRun: false, deleted: deleted, failed: failed, left: left, cleared: allGone,
    hint: (jti ? 'redis 已清空 jti ' + jti + ' 的所选 scope。' : 'redis 已按 scope 清空。') +
      '若还要恢复「换机拦截」，让客户在新机器上激活即可 —— ' +
      '空表按首次激活处理；额度（码内 machines）仍然生效。',
  }));
});

// 释放一个席位 —— 换机的唯一出口
app.post('/__admin/unbind', async (req, res) => {
  if (adminDenied(req, res)) return;
  const body = req.body || {};
  const jti = normJti(body.jti);
  if (!jti) return res.status(400).json({ ok: false, err: 'jti 无效（应为 16 位 hex）' });
  // mid 允许 8–32 位十六进制前缀：客户只会报「机器码前 8 位」，不该逼他给全
  const p = String(body.mid || '').trim().toLowerCase();
  if (!/^[0-9a-f]{8,32}$/.test(p)) {
    return res.status(400).json({ ok: false, err: 'mid 无效：至少 8 位十六进制（用 list-bind 看到的 mid8 即可）' });
  }
  const g = await stateGetSeats(jti);
  if (!g.ok) return res.status(503).json({ ok: false, err: '席位表不可读（redis 未配置或不可达）' });
  if (!g.seats.length) return res.status(404).json({ ok: false, err: '该码没有任何机器席位', jti: jti });

  const hits = g.seats.filter((s) => s.mid.indexOf(p) === 0);
  if (!hits.length) {
    return res.status(404).json({ ok: false, err: '没有匹配的机器', jti: jti, candidates: g.seats.map(fmtSeat) });
  }
  if (hits.length > 1) {
    // 前缀撞车必须让人工消歧 —— 猜错一次就是解绑了另一个客户
    return res.status(409).json({
      ok: false, err: '前缀匹配到 ' + hits.length + ' 台机器，请给更长的 mid',
      matches: hits.map(fmtSeat),
    });
  }
  const t = hits[0];
  if (t.revoked) {
    return res.json({
      ok: true, alreadyRevoked: true, jti: jti, mid: t.mid, mid8: t.mid.slice(0, 8),
      active: activeSeats(g.seats).length, seat: fmtSeat(t),
    });
  }
  t.revoked = true;
  t.revokedAt = Date.now();
  await stateSet(jti, g.seats);
  const active = activeSeats(g.seats).length;
  console.log('[admin] ♻️ 解绑席位 jti=' + jti + ' mid=' + t.mid.slice(0, 8) + ' 剩余有效席位=' + active);
  res.json({
    ok: true, jti: jti, mid: t.mid, mid8: t.mid.slice(0, 8),
    active: active, revoked: g.seats.length - active, seat: fmtSeat(t),
    hint: '老机器最长 ' + TOKEN_TTL_HOURS + ' 小时内失效（等它下次续期）；' +
      '请让客户**先**在新电脑上激活，避免老机器抢回刚释放的席位。',
  });
});

// 清空席位 —— 两种范围：
//   · body.jti ⇒ 只清这一枚码的全部席位（给客户重来一次）
//   · body.all ⇒ 清空**整个席位表**（开卖前清场 / 抹掉验收残留席位）
// 两者都沿用「标 revoked 而**不删记录**」的语义：名额立刻释放，且老机器会在下次
// 续期时被 seatIsRevoked() 拒掉。⚠ 绝不能改成删 key —— 席位记录一旦消失，老机器
// 会被当成「无席位」放行，手里那份未过期 token 就能一直续期下去，解绑等于没解。
const UNBIND_ALL_MAX_CODES = 500;

app.post('/__admin/unbind-all', async (req, res) => {
  if (adminDenied(req, res)) return;
  const body = req.body || {};
  const scopeAll = body.all === true || body.all === 1 || body.all === '1' || body.all === 'true';

  if (scopeAll) {
    const jtis = await stateListJtis();
    if (!jtis) return res.status(503).json({ ok: false, err: '席位表不可读（redis 未配置或不可达）' });
    // 与 /__admin/bindings 同一道闸：防一次请求遍历过多 redis key
    if (jtis.length > UNBIND_ALL_MAX_CODES) {
      return res.status(413).json({ ok: false, err: '席位表过大（' + jtis.length + ' 个码），拒绝一次性清空；请按码逐个清' });
    }
    const now = Date.now();
    let released = 0, touched = 0, total = 0;
    const codes = [];
    for (const jti of jtis) {
      const g = await stateGetSeats(jti);
      if (!g.ok) {
        // 读不到就立刻停手并明确报错：继续往下写等于把「读不到」当「已清空」，
        // 人会误以为清干净了（这正是本系统反复强调的「必须区分读不到与空表」）。
        return res.status(503).json({
          ok: false, err: '读取席位表失败：' + jti,
          releasedSoFar: released, touchedSoFar: touched,
        });
      }
      let n = 0;
      g.seats.forEach((s) => { if (!s.revoked) { s.revoked = true; s.revokedAt = now; n += 1; } });
      total += g.seats.length;
      if (n > 0) { await stateSet(jti, g.seats); released += n; touched += 1; }
      codes.push({ jti: jti, released: n, total: g.seats.length });
    }
    // /health 的席位统计是 5 分钟缓存：不主动刷，刚清完的场会继续显示旧台数（看着像没生效）
    try { await _refreshSeatStat(); } catch (e) { console.warn('[admin] 席位统计刷新失败:', e && e.message); }
    console.log('[admin] ♻️ 全表清空席位：涉及码=' + jtis.length + ' 实际释放=' + released + ' 台（' + touched + ' 枚码）');
    return res.json({
      ok: true, scope: 'all', codeCount: jtis.length, touched: touched,
      released: released, total: total, active: 0, codes: codes,
      hint: '全部老机器会在下次续期时失效（最长一个 token 周期）；客户可在任意机器重新激活。',
    });
  }

  const jti = normJti(body.jti);
  if (!jti) return res.status(400).json({ ok: false, err: 'jti 无效（应为 16 位 hex）；或传 all:true 清空全部' });
  const g = await stateGetSeats(jti);
  if (!g.ok) return res.status(503).json({ ok: false, err: '席位表不可读（redis 未配置或不可达）' });
  if (!g.seats.length) return res.status(404).json({ ok: false, err: '该码没有任何机器席位', jti: jti });
  const now = Date.now();
  let n = 0;
  g.seats.forEach((s) => { if (!s.revoked) { s.revoked = true; s.revokedAt = now; n += 1; } });
  await stateSet(jti, g.seats);
  try { await _refreshSeatStat(); } catch (e) { console.warn('[admin] 席位统计刷新失败:', e && e.message); }
  console.log('[admin] ♻️ 清空席位 jti=' + jti + ' 本次释放=' + n + ' 台（共 ' + g.seats.length + ' 条记录）');
  res.json({
    ok: true, jti: jti, released: n, total: g.seats.length, active: 0,
    hint: '全部老机器会在下次续期时失效；客户可在任意机器重新激活。',
  });
});

// 原实现是「空转端点」—— 只把 hex 写进一个从未被任何代码读取的全局
// __SCRIPT_HEX，却返回 { ok: true }，运维会误以为「reload 一下就生效了」。
// 保留路由但明确 501，避免继续误导。
app.post('/__admin/reload-script', (req, res) => {
  if (adminDenied(req, res)) return;
  res.status(501).json({
    ok: false,
    err: 'deprecated: 服务端不再内嵌脚本载荷，无可 reload 的对象',
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 队列战力中转（数据源：topwarvip 众包云端）
// 为什么需要：游戏页直连云端被 CORS 拦（上游不返回任何 ACAO 头，实测预检/POST 均零头），
//   浏览器侧绕不开，由本端点代取，借顶部已有的全局 CORS 中间件回给页面。
// 消耗模型：被动端点 —— 无请求时零 CPU/零网络，不会保持实例唤醒，不影响免费额度；
//   唯一持续占用是缓存的内存（有 _QZ_SIDS_MAX 上限封死）。
// 摘除方式：整块删除即可，不牵连激活系统任何路由。
// ═══════════════════════════════════════════════════════════════════════════

const _QZ_UPSTREAM = 'https://a1.bewithbuddha.cn/api/topwar/downloadmembers';
const _QZ_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const _QZ_TTL = 10 * 60 * 1000;   // 每服快照缓存 10 分钟
const _QZ_SIDS_MAX = 30;          // 内存上限：最多缓存 30 个服（每服 ~300KB，封顶 ~9MB）
const _qzCache = new Map();       // sid -> { at, list }（Map 插入序 = 最近使用序）

function _qzCachePut(sid, list) {
  if (_qzCache.has(sid)) _qzCache.delete(sid); // 刷新使用序
  _qzCache.set(sid, { at: Date.now(), list: list });
  while (_qzCache.size > _QZ_SIDS_MAX) {       // 超上限删最久未用的
    const oldest = _qzCache.keys().next().value;
    _qzCache.delete(oldest);
  }
}

// 直探上游（不读缓存）。诊断端点也走这个，保证测的是真实连通性。
async function _qzFetchUpstream(sid) {
  const r = await fetch(_QZ_UPSTREAM, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': _QZ_UA,
      'Accept': 'application/json, text/plain, */*',
    },
    body: JSON.stringify({ serverId: Number(sid), limit: 5000 }),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error('upstream HTTP ' + r.status);
  const j = await r.json();
  const list = Array.isArray(j) ? j
    : Array.isArray(j.data) ? j.data
    : Array.isArray(j.list) ? j.list
    : Array.isArray(j.members) ? j.members
    : null;
  if (!list) throw new Error('upstream shape unknown: ' + Object.keys(j || {}).join(','));
  return list;
}

async function _qzPullServer(sid) {
  const hit = _qzCache.get(sid);
  if (hit && (Date.now() - hit.at) < _QZ_TTL) return hit.list;
  const t0 = Date.now();
  const list = await _qzFetchUpstream(sid);
  _qzCachePut(sid, list);
  console.log('[qz] pulled serverId=' + sid + ' → ' + list.length + ' members, ' + (Date.now() - t0) + 'ms');
  return list;
}

// 限流：每 IP 每分钟 20 次（正式 + 诊断共享额度）。防刷屏打爆出站带宽（Hobby 档 5GB/月）。
function _qzGuard(req, res) {
  if (rateLimited('qz:' + clientIp(req), 20, 60 * 1000)) {
    res.status(429).json({ ok: false, error: 'rate limited: 20/min per IP' });
    return true;
  }
  return false;
}

// 诊断端点（只读）：绕过缓存直探上游，回报 Render→云端的连通性（状态码 + RTT + 形状）。
// 部署后先打这个端点验证出网，再让客户端走正式端点。
app.get('/api/queue-power/diag', async (req, res) => {
  if (_qzGuard(req, res)) return;
  const sid = String(req.query.sid || '3501').replace(/[^0-9]/g, '').slice(0, 20) || '3501';
  const t0 = Date.now();
  try {
    const list = await _qzFetchUpstream(sid);
    res.json({
      ok: true, sid: sid, upstreamStatus: 200,
      rttMs: Date.now() - t0, memberCount: list.length,
      note: 'Render→云端连通正常（绕过缓存直探）',
    });
  } catch (e) {
    console.error('[qz] diag failed:', (e && e.message) || e);
    res.status(502).json({ ok: false, sid: sid, rttMs: Date.now() - t0, error: String((e && e.message) || e) });
  }
});

// 正式端点：POST { sid, pid } → { ok, member }（按 sid 缓存全服，只回目标玩家那条）
app.post('/api/queue-power', async (req, res) => {
  if (_qzGuard(req, res)) return;
  const sid = String((req.body || {}).sid || '').trim();
  const pid = String((req.body || {}).pid || '').trim();
  if (!/^[0-9]{1,20}$/.test(sid) || !/^[0-9]{1,20}$/.test(pid)) {
    return res.status(400).json({ ok: false, error: 'sid/pid must be digits' });
  }
  try {
    const list = await _qzPullServer(sid);
    const m = list.find((x) => String(x.uid) === pid);
    if (!m) return res.json({ ok: false, error: 'miss', total: list.length });
    return res.json({ ok: true, member: m, total: list.length });
  } catch (e) {
    console.error('[qz] relay failed:', (e && e.message) || e);
    return res.status(502).json({ ok: false, error: String((e && e.message) || e) });
  }
});

// 正式端点 ②：POST { sid } → { ok, sid, total, list }
// 与 /api/queue-power 共用同一份「按 sid 缓存的全服快照」（_qzPullServer），
//   区别只在出口：那个按 pid(=uid) 只回一条，这个回整份【精简列表】。
// 用途：脚本「跨区查战力」要把协议层没有的 7 列（队列战力/兵力/出征/军种/职业/职业进度/英雄）
//   按 uid 合并进 1659 type:4 的 Top100 —— 必须全服列表；单条端点做不到，
//   循环 100 次又会撞 _qzGuard 的 20/min 限流。
// 带宽：精简后每服 ~60KB（原始 ~560KB），限流沿用 _qzGuard（20/min/IP）。
const _QZ_SLIM_FIELDS = ['uid', 'name', 'aid', 'level', 'isOnline', 'arenaPower', 'armyPower',
  'armyPowerString', 'totalArmyNums', 'extraArmyNums', 'herosString', 'career', 'careerProgress', 'maxArmyNum'];

// 只挑合并用得到的字段（原始记录里 battles[] 才是大头，只取 battles[0].maxArmyNum）
function _qzSlim(list) {
  return (list || []).map((m) => {
    const o = {};
    for (const k of _QZ_SLIM_FIELDS) if (m && m[k] !== undefined) o[k] = m[k];
    const b = m && Array.isArray(m.battles) && m.battles[0];
    if (b && b.maxArmyNum != null) o.battleMaxArmyNum = b.maxArmyNum;   // 出征（源脚本口径 = battles[0].maxArmyNum）
    return o;
  });
}

app.post('/api/queue-power/list', async (req, res) => {
  if (_qzGuard(req, res)) return;
  const sid = String((req.body || {}).sid || '').trim();
  if (!/^[0-9]{1,20}$/.test(sid)) {
    return res.status(400).json({ ok: false, error: 'sid must be digits' });
  }
  try {
    const list = await _qzPullServer(sid);
    return res.json({ ok: true, sid: sid, total: list.length, list: _qzSlim(list) });
  } catch (e) {
    console.error('[qz] list relay failed:', (e && e.message) || e);
    return res.status(502).json({ ok: false, error: String((e && e.message) || e) });
  }
});

// 正式端点 ③：POST { sid } → { ok, sid, total, withBattles, list }（2026-12-03 新增，方案 A）
// 与 /list 的区别：**带 battles**（队列战力表要的就是它），且**只传有战报的成员**（没人看的空记录不占带宽）。
// 用途：客户端一次把整服的队列战力取回本地（30 分钟有效）⇒ 之后本服任何人 0 请求、点开即出。
//   没有这个端点时，同一服每换一个人都要再来一次单条往返（真机实测 0.4~1.7s）。
// 体积：496 人的服 ≈ 1/4 有战报 ⇒ 未压缩 ~100~150KB，Render 边缘 br 后 ~10~15KB（与 /list 同量级）。
// 缓存：序列化结果按 sid 存一份，命中时连 JSON.stringify 都不做；TTL 与 _QZ_TTL 同源。
const _QZ_DUMP_TTL = _QZ_TTL;
const _qzDumpCache = new Map();   // sid -> { at, body }
// 表格 11 列要的字段（对齐客户端 __qzShowMember 的取值）
const _QZ_BATTLE_FIELDS = ['army', 'maxBattlePower', 'maxArmyNum', 'heros', 'hpPower', 'attackPower',
  'damageIncrease', 'damageReduction', 'defend', 'isAk', 'updateTime'];

function _qzDumpSlim(m) {
  const bs = (m && Array.isArray(m.battles)) ? m.battles : [];
  if (!bs.length) return null;                     // 无战报 ⇒ 不传（表格本来就显示「无队列记录」）
  const battles = [];
  for (const b of bs) {
    if (!b) continue;
    const o = {};
    for (const k of _QZ_BATTLE_FIELDS) if (b[k] !== undefined) o[k] = b[k];
    battles.push(o);
  }
  return { uid: m.uid, name: m.name, updateTime: m.updateTime, battles: battles };
}

app.post('/api/queue-power/dump', async (req, res) => {
  if (_qzGuard(req, res)) return;
  const sid = String((req.body || {}).sid || '').trim();
  if (!/^[0-9]{1,20}$/.test(sid)) {
    return res.status(400).json({ ok: false, error: 'sid must be digits' });
  }
  try {
    const hit = _qzDumpCache.get(sid);
    if (hit && (Date.now() - hit.at) < _QZ_DUMP_TTL) {
      res.set('Content-Type', 'application/json; charset=utf-8');
      return res.send(hit.body);
    }
    const list = await _qzPullServer(sid);
    const out = [];
    for (const m of list) { const o = _qzDumpSlim(m); if (o) out.push(o); }
    const body = JSON.stringify({ ok: true, sid: sid, total: list.length, withBattles: out.length, list: out });
    if (_qzDumpCache.has(sid)) _qzDumpCache.delete(sid);   // 刷新使用序
    _qzDumpCache.set(sid, { at: Date.now(), body: body });
    while (_qzDumpCache.size > _QZ_SIDS_MAX) _qzDumpCache.delete(_qzDumpCache.keys().next().value);
    console.log('[qz] dump serverId=' + sid + ' → ' + out.length + '/' + list.length + ' 人有战报, ' + body.length + 'B');
    res.set('Content-Type', 'application/json; charset=utf-8');
    return res.send(body);
  } catch (e) {
    console.error('[qz] dump failed:', (e && e.message) || e);
    return res.status(502).json({ ok: false, error: String((e && e.message) || e) });
  }
});

// ── 客户零操作体检结果自动上报（2026-12-27，小米手机假面取坐标排查）──
// 体检 APK 打开即自动跑完，结果 POST 到这里；客户无需复制或转发。
// 只收文本报告、内存环形缓冲最近 100 条 + 控制台日志，不碰激活/授权域。
const _ND_REPORTS = [];
const _ND_HITS = new Map();   // ip -> { at, n }，60 秒窗口每 IP ≤ 10 次
app.post('/api/netdoctor-report', (req, res) => {
  const ip = clientIp(req);
  const now = Date.now();
  const h = _ND_HITS.get(ip);
  if (h && now - h.at < 60000 && h.n >= 10) {
    return res.status(429).json({ ok: false, error: 'too many reports' });
  }
  _ND_HITS.set(ip, { at: now, n: h && now - h.at < 60000 ? h.n + 1 : 1 });
  const raw = (req.body && typeof req.body.report === 'string') ? req.body.report : '';
  if (!raw.trim() || raw.length > 12000) {
    return res.status(400).json({ ok: false, error: 'report required (<=12000 chars)' });
  }
  const rec = { at: new Date(now).toISOString(), ip: ip, report: raw };
  _ND_REPORTS.push(rec);
  if (_ND_REPORTS.length > 100) _ND_REPORTS.shift();
  console.log('[netdoctor] report from ' + ip + ' at ' + rec.at + '\n' + raw);
  return res.json({ ok: true, count: _ND_REPORTS.length });
});

app.get('/api/netdoctor-report/list', (req, res) => {
  if (adminDenied(req, res)) return;
  return res.json({ ok: true, total: _ND_REPORTS.length, list: _ND_REPORTS });
});

// ── 假面坐标共享（2026-12-27：仅 B 备服务，临时方案，A 不存不读）──
// 只存 B 进程内存、不碰数据库与激活授权域；收到新一批即覆盖上一次坐标，
// 30 分钟后（无论有无新上报）清空，让连不上上游的客户从 B 读取备用坐标。
// A/B 同仓库同源码，用 Host 区分：A 上这两个端点直接 404，数据不会落在 A。
function _maskShareIsB(req) {
  const host = String((req.headers && req.headers.host) || '');
  return /^topwar-activation-b\.onrender\.com(?::\d+)?$/i.test(host);
}
const _MASK_SHARE_TTL = 30 * 60 * 1000;
let _MASK_SHARE = { at: 0, data: [] };
const _MASK_SHARE_HITS = new Map();   // ip -> { at, n }，60 秒窗口每 IP ≤ 60 次

function _maskShareLive() {
  if (_MASK_SHARE.at && (Date.now() - _MASK_SHARE.at) < _MASK_SHARE_TTL) return true;
  _MASK_SHARE = { at: 0, data: [] };
  return false;
}
// 主动过期清理：每 60 秒清一次，保证 30 分钟后旧坐标确实被移除（不阻塞退出）
const _maskShareSweep = setInterval(_maskShareLive, 60 * 1000);
if (_maskShareSweep && typeof _maskShareSweep.unref === 'function') _maskShareSweep.unref();

app.post('/api/mask-intel-share', (req, res) => {
  if (!_maskShareIsB(req)) return res.status(404).json({ ok: false, error: 'not found' });
  const ip = clientIp(req);
  const now = Date.now();
  const h = _MASK_SHARE_HITS.get(ip);
  if (h && now - h.at < 60000 && h.n >= 60) {
    return res.status(429).json({ ok: false, error: 'too many shares' });
  }
  _MASK_SHARE_HITS.set(ip, { at: now, n: h && now - h.at < 60000 ? h.n + 1 : 1 });
  const data = req.body && req.body.data;
  if (!Array.isArray(data) || !data.length || data.length > 200) {
    return res.status(400).json({ ok: false, error: 'data array required (1..200)' });
  }
  const clean = [];
  for (let i = 0; i < data.length; i++) {
    const d = data[i];
    if (!d || d.x == null || d.y == null || d.serverId == null) continue;
    clean.push({
      endMs: Number(d.endMs) || 0,
      specId: Number(d.specId) || 0,
      specName: String(d.specName || ''),
      x: Number(d.x),
      y: Number(d.y),
      serverId: Number(d.serverId),
      username: String(d.username || ''),
      uid: String(d.uid || ''),
      isInternational: !!d.isInternational
    });
  }
  if (!clean.length) return res.status(400).json({ ok: false, error: 'no valid coordinates' });
  // 收到新坐标即覆盖上一次坐标，30 分钟后自动清除
  _MASK_SHARE = { at: now, data: clean };
  return res.json({ ok: true, count: clean.length, at: now });
});

app.get('/api/mask-intel-share', (req, res) => {
  if (!_maskShareIsB(req)) return res.status(404).json({ ok: false, error: 'not found' });
  if (!_maskShareLive()) {
    return res.json({ code: 0, data: [], fetchedAt: 0, message: '无共享坐标（30 分钟未更新）' });
  }
  return res.json({ code: 0, data: _MASK_SHARE.data, fetchedAt: _MASK_SHARE.at, message: '获取成功' });
});

// ─── 404 ───
app.use((req, res) => {
  res.status(404).json({ ok: false, error: 'not found' });
});

// ─── 启动 ───
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[topwar-activation] listening on :${PORT}`);
  // ★ 2026-11-30：启动 20 秒后自检一次 B（避开自身启动高峰）。
  //   只探一次、失败不重试 —— 目的是「知道 B 状态」，不是保温。
  setTimeout(() => {
    console.log('[backup] 开始自检 B 备服务：' + BACKUP_BASE);
    probeBackupOnce();
  }, 20000).unref();
});
