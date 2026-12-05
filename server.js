'use strict';
/**
 * SMS Viewer 后端
 * 通过 adb shell content query 查询 Android 设备短信（无需 root），
 * 解析后以 JSON 返回给前端。
 *
 * 特性：
 *  - 监听整个局域网（HOST 默认 0.0.0.0）
 *  - 密码验证（默认密码 123456，首次登录后可在网页上修改）
 *  - 会话基于 httpOnly Cookie，密码 scrypt 加盐存储
 *  - 登录失败限流，防暴力破解
 *
 * 用法: node server.js                 (默认 0.0.0.0:3000)
 *       PORT=8080 node server.js
 *       HOST=127.0.0.1 node server.js  (仅本机，调试用)
 *       ADB_DEVICE=emulator-5554 node server.js
 */
const http = require('http');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';          // 监听整个局域网
const DEVICE = process.env.ADB_DEVICE || '';         // 例如 emulator-5554
const WEB_ROOT = __dirname;

const AUTH_FILE = path.join(WEB_ROOT, '.auth.json');
const DEFAULT_PASSWORD = '123456';
const MIN_PASSWORD_LEN = 6;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;          // 12 小时
const COOKIE_NAME = 'sms_session';
const MAX_BODY = 4096;

/* ------------------------------------------------------------------ */
/* 密码与凭证存储                                                       */
/* ------------------------------------------------------------------ */

function hashPassword(password, saltHex) {
  // scrypt：单次派生 64 字节，无需额外依赖
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64).toString('hex');
}

function makeRecord(password, isDefault) {
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    v: 1,
    salt,
    hash: hashPassword(password, salt),
    isDefault: !!isDefault,
    updatedAt: new Date().toISOString()
  };
}

function loadAuth() {
  try {
    const raw = fs.readFileSync(AUTH_FILE, 'utf8');
    const rec = JSON.parse(raw);
    if (!rec || !rec.salt || !rec.hash) throw new Error('凭证文件格式损坏');
    return rec;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.warn(`[auth] 读取 ${AUTH_FILE} 失败(${e.message})，将重新生成默认密码`);
    }
    const rec = makeRecord(DEFAULT_PASSWORD, true);
    saveAuth(rec);
    console.log(`[auth] 已生成默认密码: ${DEFAULT_PASSWORD}（请登录后立即修改）`);
    return rec;
  }
}

function saveAuth(rec) {
  // 0600：只有当前用户可读写
  fs.writeFileSync(AUTH_FILE, JSON.stringify(rec, null, 2), { mode: 0o600 });
  try { fs.chmodSync(AUTH_FILE, 0o600); } catch (_) { /* 忽略 */ }
}

let AUTH = loadAuth();

function verifyPassword(password) {
  const salt = AUTH.salt;
  const expected = Buffer.from(AUTH.hash, 'hex');
  const actual = Buffer.from(hashPassword(password, salt), 'hex');
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function setPassword(newPassword) {
  AUTH = makeRecord(newPassword, false);
  saveAuth(AUTH);
}

/* ------------------------------------------------------------------ */
/* 会话管理                                                             */
/* ------------------------------------------------------------------ */

const sessions = new Map();   // token -> { createdAt, ip }
const attempts = new Map();   // ip -> { count, lockUntil }

function createSession(ip) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { createdAt: Date.now(), ip });
  return token;
}

function getSession(token) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() - s.createdAt > SESSION_TTL_MS) {
    sessions.delete(token);
    return null;
  }
  return s;
}

function dropOtherSessions(keepToken) {
  for (const t of [...sessions.keys()]) {
    if (t !== keepToken) sessions.delete(t);
  }
}

// 定期清理过期会话，避免长期运行内存增长
setInterval(() => {
  const now = Date.now();
  for (const [t, s] of sessions) {
    if (now - s.createdAt > SESSION_TTL_MS) sessions.delete(t);
  }
}, 10 * 60 * 1000).unref();

/* ------------------------------------------------------------------ */
/* HTTP 工具                                                            */
/* ------------------------------------------------------------------ */

function parseCookies(req) {
  const out = {};
  const h = req.headers.cookie;
  if (!h) return out;
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let overflow = false;
    const chunks = [];
    req.on('data', (c) => {
      if (overflow) return;
      size += c.length;
      if (size > MAX_BODY) { overflow = true; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (overflow) return reject(new Error('请求体过大'));
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('JSON 格式错误')); }
    });
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------------ */
/* adb 查询                                                             */
/* ------------------------------------------------------------------ */

function adbShell(shellCmd, opts, cb) {
  const args = [];
  if (DEVICE) args.push('-s', DEVICE);
  args.push('shell', shellCmd);
  return execFile('adb', args, opts, cb);
}

/**
 * 把 adb 输出的 "Row: 0 _id=198, address=xxx, body=yyy, date=zzz" 解析为对象数组。
 * 实际格式是 key=value, key=value；value 内可能含逗号、冒号、中文标点，
 * 因此用"下一个 key=" 的位置来界定 value 边界，而不是简单按逗号切分。
 */
function parseRows(output) {
  const rows = [];
  const lineRe = /^Row:\s*(\d+)\s+(.*)$/gm;
  let m;
  while ((m = lineRe.exec(output)) !== null) {
    const rowIndex = parseInt(m[1], 10);
    const rest = m[2];
    const obj = { _row: rowIndex };

    const keyRe = /(\w+)=/g;
    const marks = [];
    let k;
    while ((k = keyRe.exec(rest)) !== null) {
      marks.push({ key: k[1], start: k.index, valueStart: keyRe.lastIndex });
    }
    for (let i = 0; i < marks.length; i++) {
      const cur = marks[i];
      const end = (i + 1 < marks.length) ? marks[i + 1].start : rest.length;
      let value = rest.slice(cur.valueStart, end);
      value = value.replace(/,\s*$/, '').trim();
      obj[cur.key] = value;
    }
    rows.push(obj);
  }
  return rows;
}

function formatDate(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return String(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
         `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function querySms(where) {
  return new Promise((resolve, reject) => {
    // adb shell 会把多个参数用空格重新拼接后交给设备 shell 解析，
    // 导致 where 子句里的引号丢失。必须把整条 cmd 拼成一个字符串传给 shell。
    let cmd = 'content query --uri content://sms ' +
              '--projection _id:address:body:date:read:type';
    if (where) cmd += ` --where "${where}"`;
    // 实验确认 --extra limit:i:N 在此设备上不生效，因此查全部、代码内裁剪

    // 双重保险：execFile 的 timeout 之外再加 watchdog，确保 Promise 一定结算
    let settled = false;
    const watchdog = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('adb 查询超时（25 秒），请检查设备是否在线'));
    }, 30000);
    watchdog.unref();

    adbShell(cmd, { timeout: 25000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        if (err) return reject(new Error(`adb 执行失败: ${err.message}\n${stderr}`));
        resolve(stdout || '');
      });
  });
}

/* ------------------------------------------------------------------ */
/* 路由                                                                 */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    /* ---------- 公开接口 ---------- */

    // 登录状态探测（不需要已登录）
    // 注意：绝不返回"是否仍在使用默认密码"，否则未认证访问者即可判定
    // 默认密码 123456 是否有效，从而发起定向尝试。
    if (p === '/api/auth/status' && req.method === 'GET') {
      const token = parseCookies(req)[COOKIE_NAME];
      const authed = !!getSession(token);
      return sendJson(res, 200, {
        ok: true,
        authenticated: authed
      });
    }

    // 登录
    if (p === '/api/login' && req.method === 'POST') {
      const ip = clientIp(req);
      const rec = attempts.get(ip);
      if (rec && rec.lockUntil && rec.lockUntil > Date.now()) {
        const wait = Math.ceil((rec.lockUntil - Date.now()) / 1000);
        return sendJson(res, 429, { ok: false, error: `尝试次数过多，请 ${wait} 秒后再试` });
      }

      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }

      const password = typeof body.password === 'string' ? body.password : '';
      if (!password) return sendJson(res, 400, { ok: false, error: '密码不能为空' });

      if (!verifyPassword(password)) {
        const cur = attempts.get(ip) || { count: 0, lockUntil: 0 };
        cur.count += 1;
        if (cur.count >= 5) {
          cur.lockUntil = Date.now() + 60 * 1000;
          cur.count = 0;
        }
        attempts.set(ip, cur);
        const left = cur.lockUntil > Date.now() ? 0 : Math.max(0, 5 - (cur.count || 5));
        return sendJson(res, 401, {
          ok: false,
          error: cur.lockUntil > Date.now()
            ? '尝试次数过多，已锁定 60 秒'
            : `密码错误，还可尝试 ${left} 次`
        });
      }

      attempts.delete(ip);
      const token = createSession(ip);
      res.setHeader('Set-Cookie',
        `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`);
      return sendJson(res, 200, { ok: true });
    }

    // 首页（登录页与主界面是同一文件，登录后由前端切换）
    if ((p === '/' || p === '/index.html') && (req.method === 'GET' || req.method === 'HEAD')) {
      return fs.readFile(path.join(WEB_ROOT, 'index.html'), (e, data) => {
        if (e) { res.writeHead(500); return res.end('index.html 读取失败\n'); }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer'
        });
        res.end(data);
      });
    }

    /* ---------- 以下接口都需要登录 ---------- */

    const token = parseCookies(req)[COOKIE_NAME];
    const session = getSession(token);
    if (!session) {
      return sendJson(res, 401, { ok: false, error: '未登录或会话已过期' });
    }

    // 退出登录
    if (p === '/api/logout' && req.method === 'POST') {
      sessions.delete(token);
      res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      return sendJson(res, 200, { ok: true });
    }

    // 修改密码
    if (p === '/api/password' && req.method === 'POST') {
      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }

      const oldPassword = typeof body.oldPassword === 'string' ? body.oldPassword : '';
      const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';

      if (!verifyPassword(oldPassword)) {
        return sendJson(res, 400, { ok: false, error: '当前密码不正确' });
      }
      if (newPassword.length < MIN_PASSWORD_LEN) {
        return sendJson(res, 400, { ok: false, error: `新密码至少 ${MIN_PASSWORD_LEN} 位` });
      }
      if (newPassword === oldPassword) {
        return sendJson(res, 400, { ok: false, error: '新密码不能与当前密码相同' });
      }

      setPassword(newPassword);
      dropOtherSessions(token);   // 其它设备上的登录全部失效，当前会话保留
      console.log(`[auth] 密码已更新（来源 IP: ${clientIp(req)}）`);
      return sendJson(res, 200, { ok: true });
    }

    // 查询短信
    if (p === '/api/sms' && req.method === 'GET') {
      const limit = Math.min(
        Math.max(parseInt(url.searchParams.get('limit') || '100', 10) || 100, 1), 2000);
      const keyword = (url.searchParams.get('keyword') || '').trim();
      const filter = url.searchParams.get('filter') || 'all'; // all | unread | inbox

      // where 只用固定字面量，绝不拼接用户输入，避免 shell 注入
      const whereParts = [];
      if (filter === 'unread') whereParts.push('read=0');
      if (filter === 'inbox')  whereParts.push('type=1');
      const where = whereParts.length ? whereParts.join(' AND ') : null;

      const output = await querySms(where);
      let raw = parseRows(output);

      // 关键词在 Node 侧过滤：既避开 shell 注入，也不受设备端字符串比较限制
      if (keyword) {
        const kw = keyword.toLowerCase();
        raw = raw.filter(r => (r.body || '').toLowerCase().includes(kw) ||
                              (r.address || '').toLowerCase().includes(kw));
      }

      raw = raw.slice(0, limit);
      const items = raw.map(r => ({
        id: r._id,
        address: r.address || '',
        body: r.body || '',
        date: formatDate(r.date),
        dateMs: r.date ? Number(r.date) : 0,
        read: r.read === '0' ? 0 : 1,
        type: r.type
      }));

      return sendJson(res, 200, {
        ok: true, count: items.length, limit, device: DEVICE || 'default', items
      });
    }

    // adb devices 检查
    if (p === '/api/devices' && req.method === 'GET') {
      return execFile('adb', ['devices'], { timeout: 8000 }, (err, stdout, stderr) => {
        if (err) return sendJson(res, 500, { ok: false, error: err.message + '\n' + stderr });
        sendJson(res, 200, { ok: true, raw: stdout.trim().split('\n') });
      });
    }

    return sendJson(res, 404, { ok: false, error: 'Not Found' });
  } catch (e) {
    console.error('[error]', e);
    return sendJson(res, 500, { ok: false, error: e.message || '服务器内部错误' });
  }
});

/* ------------------------------------------------------------------ */
/* 启动                                                                 */
/* ------------------------------------------------------------------ */

function lanIps() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const ni of ifs[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

server.listen(PORT, HOST, () => {
  console.log('─'.repeat(56));
  console.log('SMS Viewer 已启动');
  console.log(`  监听地址 : ${HOST}:${PORT}`);
  if (HOST === '0.0.0.0') {
    console.log('  本机访问 : http://127.0.0.1:' + PORT);
    for (const ip of lanIps()) console.log(`  局域网访问: http://${ip}:${PORT}`);
  } else {
    console.log(`  访问地址 : http://${HOST}:${PORT}`);
  }
  if (DEVICE) console.log(`  目标设备 : ${DEVICE}`);
  if (AUTH.isDefault) {
    console.log(`  ⚠️  当前使用默认密码 ${DEFAULT_PASSWORD}，请登录后立即修改`);
  }
  console.log('─'.repeat(56));
});
