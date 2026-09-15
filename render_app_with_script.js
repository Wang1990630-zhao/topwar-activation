// [SCRIPT_ASSET]
// 2026-09-15：不再内嵌脚本载荷。原做法把含 _actSecret() 密钥的完整明文脚本
// 内嵌后再经 /script/download 匿名分发，等价于公开分发激活码签发权。已移除。
const _MANIFEST = {
  "version": "1.0.4",
  "buildDate": "2026-09-05",
  "changelog": [
    "增加送花功能",
    "修复在线更新提示图标（✅/✓/→）显示为字面转义文本的问题",
    "修复激活码/状态栏等各处 Unicode 转义，统一为单反斜杠"
  ],
  "fileSize": 467980
};
// [SCRIPT_ASSET_END]












/**
 * Render 部署版 — 口袋奇兵激活码在线校验端点
 *
 * 与 cloudflare_worker.js 完全等价（验签逻辑、密钥、返回格式一致）
 * 改写点：把 Web Crypto API 换成 Node.js crypto 模块，HTTP 路由用 Express
 *
 * 部署：render.com → New Web Service → 关联本目录
 * 访问：https://你的服务名.onrender.com/verify
 */

const express = require('express');
const crypto = require('node:crypto');

const app = express();
app.use(express.json());

// ─── 全局 CORS middleware（所有响应都加 CORS 头）───
app.use((req, res, next) => {
  res.set(CORS_HEADERS);
  next();
});

// ═══════════════════════════════════════════════════════════
// 🔑 密钥 — 必须和 keygen_v2.js 里的 SHARED_SECRET 完全一致
//
// 2026-09-15 轮换：旧值 bb7a…f0f1 已泄露，且泄露通道有两条，不只是 /script/download：
//   ① 该端点无鉴权分发含 _actSecret() 的完整明文脚本
//   ② 本仓库是 Public，render_app.js 里硬编码着该密钥
// 因此新密钥**只能**来自环境变量，绝不内嵌 —— 内嵌等于换个渠道再泄一次。
//
// 配置方式：Render → Environment → 添加 SHARED_SECRET
// ═══════════════════════════════════════════════════════════
const SHARED_SECRET = process.env.SHARED_SECRET || '';

if (!SHARED_SECRET) {
  console.error('[FATAL] 未配置环境变量 SHARED_SECRET。/verify 将拒绝全部激活码（fail-closed）。');
  console.error('        请在 Render → Environment 添加 SHARED_SECRET 后重新部署。');
}

// ═══════════════════════════════════════════════════════════
// 🚫 黑名单 — 泄露/倒卖的码，把它的 jti 填进来，立即作废
// ═══════════════════════════════════════════════════════════
const BLACKLIST = [
  // 示例：'e15095582bd4bc54',
];

// ─── CORS ───
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

// ─── base64url 解码（Node.js Buffer 等价于 atob）───
function base64urlDecode(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64').toString('utf-8');
}

// ─── HMAC-SHA256 验签（与 keygen_v2 完全一致）───
function signPayload(payload) {
  const uids = (payload.uids && payload.uids.length) ? payload.uids : (payload.uid ? [payload.uid] : []);
  const data = payload.exp + '|' + payload.iat + '|' + (payload.jti || '') + '|' + uids.join(',');
  const sig = crypto.createHmac('sha256', SHARED_SECRET).update(data, 'utf-8').digest('hex');
  return sig.slice(0, 16); // 只取前 16 hex（与 keygen 一致）
}

// ─── 健康检查 ───
app.get(['/', '/health'], (req, res) => {
  res.json({ ok: true, service: 'topwar-activation' });
});

// ─── CORS 预检 ───
app.options('*', (req, res) => {
  res.set(CORS_HEADERS);
  res.status(204).end();
});

// ─── 验证端点 ───
app.post('/verify', (req, res) => {
  try {
    // fail-closed：未配置密钥时不做任何验签，直接拒绝。
    // 若放任空密钥往下走，HMAC 会退化成「任何人可签」，后果比不可用严重得多。
    if (!SHARED_SECRET) {
      return res.json({ ok: false, error: '服务端未配置 SHARED_SECRET，激活功能暂不可用' });
    }

    const body = req.body || {};
    const uid = String(body.uid || '').trim();
    const code = String(body.code || '').trim();

    if (!uid || !code) {
      return res.json({ ok: false, error: '缺少 uid 或 code' });
    }

    // 1. 解码 + 验签
    let payload;
    try {
      payload = JSON.parse(base64urlDecode(code));
    } catch (e) {
      return res.json({ ok: false, error: '激活码格式无效' });
    }

    if (!payload.v || !payload.exp || !payload.iat || !payload.sig) {
      return res.json({ ok: false, error: '激活码缺少必要字段' });
    }
    if (payload.v !== 2) {
      return res.json({ ok: false, error: '不支持的版本' });
    }

    const expectedSig = signPayload(payload);
    if (payload.sig !== expectedSig) {
      return res.json({ ok: false, error: '签名校验失败：激活码无效或被篡改' });
    }

    // 2. 黑名单
    if (payload.jti && BLACKLIST.indexOf(payload.jti) >= 0) {
      return res.json({ ok: false, error: '此激活码已被吊销' });
    }

    // 3. 一码多号：当前账号必须在码绑定的 uid 列表里
    const uids = (payload.uids && payload.uids.length) ? payload.uids : (payload.uid ? [payload.uid] : []);
    if (uids.indexOf(uid) < 0) {
      return res.json({ ok: false, error: '此激活码未绑定当前账号' });
    }

    // 4. 过期检查（用服务器时间）
    const expireMs = new Date(payload.exp).getTime();
    if (isNaN(expireMs)) {
      return res.json({ ok: false, error: '到期时间解析失败' });
    }
    if (Date.now() >= expireMs) {
      return res.json({ ok: false, expired: true, error: '激活码已过期' });
    }

    return res.json({ ok: true, expireMs });
  } catch (e) {
    return res.json({ ok: false, error: '服务器错误：' + (e.message || String(e)) });
  }
});



// [MANIFEST_ENDPOINT]
app.get('/script/manifest', (req, res) => {
  res.json(_MANIFEST);
});

// [DOWNLOAD_ENDPOINT] — 2026-09-15 已下线（retired）
//
// 原实现：res.send(_SCRIPT_V15) —— 无任何鉴权、无任何凭据校验。
// 任何人一条 `GET /script/download` 即可取得 475346 字节的完整明文脚本，
// 其中第 26-29 行即 _actSecret() 的分段密钥 → 等价于公开分发激活码签发权。
//
// 处置：脚本载荷改由受控通道分发（EXE 三层防护方案 v2.1 的 L1 .enc 载荷）。
// 保留 410 而非 404，便于区分「刻意下线」与「路由丢失」。
app.get('/script/download', (req, res) => {
  res.status(410).json({ ok: false, error: 'endpoint_retired' });
});
// [DOWNLOAD_ENDPOINT_END]

// ================================================================
// admin 端点（设置 manifest / 查看状态）
//
// 2026-09-15：PIN 去硬编码。原值是一个 6 位固定口令，直接写在源码里，
// 一旦仓库可见性或文件被泄漏，admin 端点即等于无保护（而它能改 manifest）。
// 改读环境变量 ADMIN_PIN；未配置时 admin 端点整体关闭（fail-closed），不设默认口令。
// ================================================================
const ADMIN_PIN = process.env.ADMIN_PIN || '';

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

// 2026-09-15：补上鉴权。该路由此前无任何校验，属「admin 路由无守卫」。
// 虽然内容与公开的 /script/manifest 同源、危害有限，但命名即契约，不应裸奔。
app.get('/__admin/manifest', (req, res) => {
  if (adminDenied(req, res)) return;
  res.json({ manifest: _MANIFEST });
});

// 2026-09-15：原实现是「空转端点」—— 只把 hex 写进一个从未被任何代码读取的全局
// __SCRIPT_HEX，却返回 { ok: true }，运维会误以为「reload 一下就生效了」。
// 且 _SCRIPT_CHUNKS 已随脚本载荷一并移除。保留路由但明确 501，避免继续误导。
app.post('/__admin/reload-script', (req, res) => {
  if (adminDenied(req, res)) return;
  res.status(501).json({
    ok: false,
    err: 'deprecated: 服务端不再内嵌脚本载荷，无可 reload 的对象',
  });
});


// ─── 404 ───
app.use((req, res) => {
  res.json({ ok: false, error: 'not found' });
});

// ─── 启动 ───
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[topwar-activation] listening on :${PORT}`);
});
