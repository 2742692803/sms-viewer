'use strict';
/**
 * SMS Viewer 后端
 * 通过 adb 的 content provider 查询 Android 设备短信，解析后以 JSON 返回。
 *
 * 流程：密码登录 → 选择/连接设备 → 查看短信
 * 支持多设备管理：TCP（IP:端口）与 USB/模拟器共存，按会话切换。
 *
 * 用法: node server.js
 *       PORT=8080 HOST=127.0.0.1 node server.js
 *       ADB_DEVICE=emulator-5554 node server.js   # 预设一个设备
 */
const http = require('http');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const PRESET_DEVICE = process.env.ADB_DEVICE || '';
const WEB_ROOT = __dirname;
// 数据目录：容器化时可用 DATA_DIR 指向挂载卷，保证凭证与设备清单持久化
const DATA_DIR = process.env.DATA_DIR || WEB_ROOT;

const AUTH_FILE = path.join(DATA_DIR, '.auth.json');
const DEVICES_FILE = path.join(DATA_DIR, '.devices.json');
const DEFAULT_PASSWORD = '123456';
const MIN_PASSWORD_LEN = 6;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const COOKIE_NAME = 'sms_session';
const MAX_BODY = 4096;
const DEFAULT_ADB_PORT = 5555;

/* ================================================================== */
/* 密码与凭证                                                          */
/* ================================================================== */

function hashPassword(password, saltHex) {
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
    const rec = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    if (!rec || !rec.salt || !rec.hash) throw new Error('凭证文件格式损坏');
    return rec;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.warn(`[auth] 读取失败(${e.message})，重新生成默认密码`);
    }
    const rec = makeRecord(DEFAULT_PASSWORD, true);
    saveAuth(rec);
    console.log(`[auth] 已生成默认密码: ${DEFAULT_PASSWORD}`);
    return rec;
  }
}

function saveAuth(rec) {
  fs.writeFileSync(AUTH_FILE, JSON.stringify(rec, null, 2), { mode: 0o600 });
  try { fs.chmodSync(AUTH_FILE, 0o600); } catch (_) {}
}

// 确保数据目录存在（容器挂载卷时目录可能为空）
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}

let AUTH = loadAuth();

function verifyPassword(password) {
  const expected = Buffer.from(AUTH.hash, 'hex');
  const actual = Buffer.from(hashPassword(password, AUTH.salt), 'hex');
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function setPassword(newPassword) {
  AUTH = makeRecord(newPassword, false);
  saveAuth(AUTH);
}

/* ================================================================== */
/* 会话（各自记录当前选中的设备）                                       */
/* ================================================================== */

const sessions = new Map();   // token -> { createdAt, ip, device }
const attempts = new Map();   // ip -> { count, lockUntil }

function createSession(ip) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { createdAt: Date.now(), ip, device: null });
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

setInterval(() => {
  const now = Date.now();
  for (const [t, s] of sessions) {
    if (now - s.createdAt > SESSION_TTL_MS) sessions.delete(t);
  }
}, 10 * 60 * 1000).unref();

/* ================================================================== */
/* 设备清单                                                            */
/* ================================================================== */

/**
 * 结构：{ devices: [ { serial, host, port, type, alias, addedAt } ] }
 * - type=tcp  : 由用户输入 IP:端口 添加，持久化
 * - type=usb  : 通过 adb devices 发现的本地设备，不持久化
 */
let DEVICE_STORE = { devices: [] };

function loadDevices() {
  try {
    const d = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
    if (d && Array.isArray(d.devices)) {
      DEVICE_STORE = { devices: d.devices.filter(v => v && v.serial) };
    }
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[devices] 读取失败: ${e.message}`);
  }
}

function saveDevices() {
  try {
    fs.writeFileSync(DEVICES_FILE, JSON.stringify(DEVICE_STORE, null, 2), { mode: 0o600 });
  } catch (e) {
    console.warn(`[devices] 保存失败: ${e.message}`);
  }
}

function isValidHost(h) {
  if (typeof h !== 'string') return false;
  const s = h.trim();
  if (!s || s.length > 253) return false;
  // IPv4 / 主机名；拒绝空格、引号、shell 元字符
  if (!/^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(s)) return false;
  if (s.includes('..')) return false;
  return true;
}

function isValidPort(p) {
  const n = Number(p);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function findStored(serial) {
  return DEVICE_STORE.devices.find(d => d.serial === serial) || null;
}

/* ================================================================== */
/* adb 操作                                                            */
/* ================================================================== */

/**
 * 定位 adb 可执行文件。
 *
 * 直接 execFile('adb') 依赖 process.env.PATH，在容器化环境里容易出问题：
 *   - PATH 未包含 /opt/android-platform-tools/bin
 *   - 目录权限不足导致非 root 用户无法进入（表现为 spawn ENOENT，
 *     尽管文件确实存在）
 * 因此这里显式探测常见安装位置，返回绝对路径。
 */
const ADB_CANDIDATES = [
  process.env.ADB_PATH,
  '/opt/android-platform-tools/bin/adb',
  '/usr/local/bin/adb',
  '/usr/bin/adb',
  '/opt/android-sdk/platform-tools/adb',
  path.join(os.homedir() || '/tmp', 'Android/Sdk/platform-tools/adb')
].filter(Boolean);

let ADB_BIN = null;

/** 探测某个路径是否可执行；不可执行时说明原因 */
function probeExec(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return { path: p, ok: true, reason: null };
  } catch (e) {
    let exists = false;
    try { fs.accessSync(p, fs.constants.F_OK); exists = true; } catch (_) {}
    return {
      path: p, ok: false, exists,
      reason: !exists ? 'not-found' : 'not-executable'
    };
  }
}

function resolveAdb() {
  if (ADB_BIN) return ADB_BIN;
  // 1) PATH 中查找（最常见）
  const pathDirs = (process.env.PATH || '').split(':').filter(Boolean);
  for (const d of pathDirs) {
    const p = path.join(d, 'adb');
    try {
      fs.accessSync(p, fs.constants.X_OK);
      ADB_BIN = p;
      return ADB_BIN;
    } catch (_) { /* 继续找 */ }
  }
  // 2) 常见安装位置
  for (const p of ADB_CANDIDATES) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      ADB_BIN = p;
      return ADB_BIN;
    } catch (_) { /* 继续找 */ }
  }
  // 3) 兜底：仍返回 'adb'，让系统按 PATH 规则解析并给出原始错误
  ADB_BIN = 'adb';
  return ADB_BIN;
}

function adbDevices() {
  return new Promise((resolve, reject) => {
    execFile(resolveAdb(), ['devices'], { timeout: 10000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(err.message + '\n' + (stderr || '')));
      const list = [];
      for (const line of (stdout || '').split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('List of devices')) continue;
        const parts = t.split(/\s+/);
        if (parts.length >= 2) {
          list.push({ serial: parts[0], state: parts[1] });
        }
      }
      resolve(list);
    });
  });
}

function adbConnect(host, port) {
  return new Promise((resolve, reject) => {
    const target = `${host}:${port}`;
    execFile(resolveAdb(), ['connect', target], { timeout: 15000 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`连接失败: ${err.message}`));
        const out = `${stdout || ''}${stderr || ''}`.trim();
        if (/connected to/i.test(out)) return resolve(out);
        if (/already connected/i.test(out)) return resolve(out);
        return reject(new Error(out || '连接失败'));
      });
  });
}

function adbDisconnect(target) {
  return new Promise((resolve) => {
    execFile(resolveAdb(), ['disconnect', target], { timeout: 10000 }, (err, stdout, stderr) => {
      resolve(`${stdout || ''}${stderr || ''}`.trim());
    });
  });
}

function adbShell(serial, shellCmd, opts, cb) {
  const args = [];
  if (serial) args.push('-s', serial);
  args.push('shell', shellCmd);
  return execFile(resolveAdb(), args, opts, cb);
}

/* ================================================================== */
/* 解析                                                                */
/* ================================================================== */

/**
 * "Row: 0 _id=198, address=x, body=y" → 对象数组。
 * value 可含逗号与中文标点，因此按下一个 key= 的位置界定边界。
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

function querySms(serial, where) {
  return new Promise((resolve, reject) => {
    // adb shell 会把多参数按空格重拼导致引号丢失，故整条命令拼成单字符串
    let cmd = 'content query --uri content://sms ' +
              '--projection _id:address:body:date:read:type';
    if (where) cmd += ` --where "${where}"`;

    let settled = false;
    const watchdog = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('adb 查询超时（25 秒），请检查设备是否在线'));
    }, 30000);
    watchdog.unref();

    adbShell(serial, cmd, { timeout: 25000, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        if (err) {
          const msg = `${err.message}${stderr ? '\n' + stderr : ''}`;
          if (/device offline|not found|no devices/i.test(msg)) {
            return reject(new Error('设备不在线，请重新连接'));
          }
          return reject(new Error(`adb 执行失败: ${msg}`));
        }
        resolve(stdout || '');
      });
  });
}

function deviceModel(serial) {
  return new Promise((resolve) => {
    adbShell(serial, 'getprop ro.product.model', { timeout: 8000 }, (err, stdout) => {
      if (err) return resolve('');
      resolve((stdout || '').trim());
    });
  });
}

/* ================================================================== */
/* HTTP 工具                                                           */
/* ================================================================== */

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
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0, overflow = false;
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

/* ================================================================== */
/* 设备列表组装                                                         */
/* ================================================================== */

async function buildDeviceList(session) {
  let live = [];
  try { live = await adbDevices(); } catch (_) { live = []; }

  const liveMap = new Map(live.map(d => [d.serial, d.state]));
  const out = [];
  const seen = new Set();

  // 1) 用户添加的 TCP 设备
  for (const d of DEVICE_STORE.devices) {
    const state = liveMap.get(d.serial) || 'offline';
    out.push({
      serial: d.serial,
      alias: d.alias || '',
      type: d.type || 'tcp',
      host: d.host || '',
      port: d.port || '',
      state,
      selected: session && session.device === d.serial
    });
    seen.add(d.serial);
  }

  // 2) adb 发现但未登记的本地设备（USB / 模拟器）
  for (const d of live) {
    if (seen.has(d.serial)) continue;
    if (/:\d+$/.test(d.serial)) continue;   // TCP 设备由上面接管
    out.push({
      serial: d.serial,
      alias: '',
      type: 'usb',
      host: '',
      port: '',
      state: d.state,
      selected: session && session.device === d.serial
    });
    seen.add(d.serial);
  }

  return out;
}

/* ================================================================== */
/* 路由                                                                */
/* ================================================================== */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    /* ---------- 公开接口 ---------- */

    if (p === '/api/auth/status' && req.method === 'GET') {
      // 不泄露"是否为默认密码"
      const tok = parseCookies(req)[COOKIE_NAME];
      const s = getSession(tok);
      return sendJson(res, 200, { ok: true, authenticated: !!s });
    }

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
        if (cur.count >= 5) { cur.lockUntil = Date.now() + 60 * 1000; cur.count = 0; }
        attempts.set(ip, cur);
        return sendJson(res, 401, {
          ok: false,
          error: cur.lockUntil > Date.now()
            ? '尝试次数过多，已锁定 60 秒'
            : `密码错误，还可尝试 ${Math.max(0, 5 - (cur.count || 5))} 次`
        });
      }

      attempts.delete(ip);
      const token = createSession(ip);
      res.setHeader('Set-Cookie',
        `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`);
      return sendJson(res, 200, { ok: true });
    }

    if ((p === '/' || p === '/index.html') &&
        (req.method === 'GET' || req.method === 'HEAD')) {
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

    /* ---------- 需要登录 ---------- */

    const token = parseCookies(req)[COOKIE_NAME];
    const session = getSession(token);
    if (!session) {
      return sendJson(res, 401, { ok: false, error: '未登录或会话已过期' });
    }

    if (p === '/api/logout' && req.method === 'POST') {
      sessions.delete(token);
      res.setHeader('Set-Cookie',
        `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      return sendJson(res, 200, { ok: true });
    }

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
      dropOtherSessions(token);
      console.log(`[auth] 密码已更新（来源 IP: ${clientIp(req)}）`);
      return sendJson(res, 200, { ok: true });
    }

    /* ---------- 设备管理 ---------- */

    // 列出设备
    if (p === '/api/devices' && req.method === 'GET') {
      const devices = await buildDeviceList(session);
      return sendJson(res, 200, { ok: true, devices, selected: session.device || null });
    }

    // 添加 / 连接设备
    if (p === '/api/devices' && req.method === 'POST') {
      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }

      let host = typeof body.host === 'string' ? body.host.trim() : '';
      let portRaw = body.port;

      // 支持 "1.2.3.4:5555" 这种整体输入
      if (host.includes(':')) {
        const idx = host.lastIndexOf(':');
        const maybePort = host.slice(idx + 1);
        if (/^\d+$/.test(maybePort)) {
          portRaw = maybePort;
          host = host.slice(0, idx);
        }
      }

      if (!isValidHost(host)) {
        return sendJson(res, 400, { ok: false, error: '设备地址格式不正确' });
      }

      let port = DEFAULT_ADB_PORT;
      if (portRaw !== undefined && portRaw !== null && String(portRaw).trim() !== '') {
        if (!isValidPort(portRaw)) {
          return sendJson(res, 400, { ok: false, error: '端口需为 1–65535' });
        }
        port = Number(portRaw);
      }

      const serial = `${host}:${port}`;

      try {
        await adbConnect(host, port);
      } catch (e) {
        return sendJson(res, 502, { ok: false, error: e.message });
      }

      // 校验连接后是否为 device 状态
      let state = 'unknown';
      try {
        const live = await adbDevices();
        const hit = live.find(d => d.serial === serial);
        if (hit) state = hit.state;
      } catch (_) {}

      if (state === 'offline' || state === 'unauthorized') {
        return sendJson(res, 502, {
          ok: false,
          error: state === 'unauthorized'
            ? '设备未授权，请在手机上确认 USB 调试授权'
            : '设备连接后仍为离线状态'
        });
      }

      // 记录
      let rec = findStored(serial);
      if (!rec) {
        rec = { serial, host, port, type: 'tcp', alias: '', addedAt: new Date().toISOString() };
        DEVICE_STORE.devices.push(rec);
        saveDevices();
      }

      // 首次连接后自动选中
      if (!session.device) session.device = serial;

      return sendJson(res, 200, { ok: true, serial, state, selected: session.device });
    }

    // 选中设备
    if (p === '/api/devices/select' && req.method === 'POST') {
      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }

      const serial = typeof body.serial === 'string' ? body.serial.trim() : '';
      if (!serial) return sendJson(res, 400, { ok: false, error: '缺少设备序列号' });

      const devices = await buildDeviceList(session);
      const hit = devices.find(d => d.serial === serial);
      if (!hit) return sendJson(res, 404, { ok: false, error: '设备不存在' });
      if (hit.state !== 'device') {
        return sendJson(res, 400, { ok: false, error: '设备当前不可用，请先连接' });
      }

      session.device = serial;
      return sendJson(res, 200, { ok: true, selected: serial });
    }

    // 移除设备
    if (p === '/api/devices' && req.method === 'DELETE') {
      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }

      const serial = typeof body.serial === 'string' ? body.serial.trim() : '';
      if (!serial) return sendJson(res, 400, { ok: false, error: '缺少设备序列号' });

      const idx = DEVICE_STORE.devices.findIndex(d => d.serial === serial);
      if (idx >= 0) {
        DEVICE_STORE.devices.splice(idx, 1);
        saveDevices();
      }
      // TCP 设备同时断开
      if (/:\d+$/.test(serial)) {
        try { await adbDisconnect(serial); } catch (_) {}
      }
      // 若该设备是任何会话的当前设备，清空
      for (const s of sessions.values()) {
        if (s.device === serial) s.device = null;
      }
      return sendJson(res, 200, { ok: true });
    }

    // 重命名（别名）
    if (p === '/api/devices/rename' && req.method === 'POST') {
      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }

      const serial = typeof body.serial === 'string' ? body.serial.trim() : '';
      const alias = typeof body.alias === 'string' ? body.alias.trim().slice(0, 40) : '';
      if (!serial) return sendJson(res, 400, { ok: false, error: '缺少设备序列号' });

      const rec = findStored(serial);
      if (!rec) return sendJson(res, 404, { ok: false, error: '仅自定义设备可重命名' });
      rec.alias = alias;
      saveDevices();
      return sendJson(res, 200, { ok: true });
    }

    /* ---------- 短信 ---------- */

    if (p === '/api/sms' && req.method === 'GET') {
      if (!session.device) {
        return sendJson(res, 400, { ok: false, error: '请先选择设备' });
      }

      const limit = Math.min(
        Math.max(parseInt(url.searchParams.get('limit') || '100', 10) || 100, 1), 2000);
      const keyword = (url.searchParams.get('keyword') || '').trim();
      const filter = url.searchParams.get('filter') || 'all';

      const whereParts = [];
      if (filter === 'unread') whereParts.push('read=0');
      if (filter === 'inbox')  whereParts.push('type=1');
      const where = whereParts.length ? whereParts.join(' AND ') : null;

      const output = await querySms(session.device, where);
      let raw = parseRows(output);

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
        ok: true, count: items.length, limit,
        device: session.device, items
      });
    }

    // 当前设备信息
    if (p === '/api/device/info' && req.method === 'GET') {
      if (!session.device) {
        return sendJson(res, 400, { ok: false, error: '请先选择设备' });
      }
      const model = await deviceModel(session.device);
      return sendJson(res, 200, { ok: true, serial: session.device, model });
    }

    // adb 诊断：报告 adb 的定位结果与各候选路径的实际状态
    if (p === '/api/device/adb-info' && req.method === 'GET') {
      const probes = [];
      for (const p of ADB_CANDIDATES) probes.push(probeExec(p));
      // 顺便列出 /opt/android-platform-tools 的目录结构（若存在）
      const optDir = '/opt/android-platform-tools';
      let optListing = null;
      try {
        optListing = {
          exists: true,
          entries: fs.readdirSync(optDir),
          bin: fs.existsSync(path.join(optDir, 'bin'))
            ? fs.readdirSync(path.join(optDir, 'bin')) : null,
          libTop: fs.existsSync(path.join(optDir, 'lib'))
            ? fs.readdirSync(path.join(optDir, 'lib')) : null,
          envSh: fs.existsSync(path.join(optDir, 'env.sh'))
        };
      } catch (e) {
        optListing = { exists: false, error: e.message };
      }
      return sendJson(res, 200, {
        ok: true,
        resolved: resolveAdb(),
        pathEnv: process.env.PATH || '',
        ldLibraryPath: process.env.LD_LIBRARY_PATH || '',
        home: os.homedir(),
        uid: process.getuid ? process.getuid() : null,
        probes,
        opt: optListing
      });
    }

    return sendJson(res, 404, { ok: false, error: 'Not Found' });
  } catch (e) {
    console.error('[error]', e);
    return sendJson(res, 500, { ok: false, error: e.message || '服务器内部错误' });
  }
});

/* ================================================================== */
/* 启动                                                                */
/* ================================================================== */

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

// 预置设备（ADB_DEVICE），仅登记不自动连接
if (PRESET_DEVICE) {
  loadDevices();
  if (!findStored(PRESET_DEVICE)) {
    const m = /^(.+):(\d+)$/.exec(PRESET_DEVICE);
    if (m && isValidHost(m[1]) && isValidPort(m[2])) {
      DEVICE_STORE.devices.push({
        serial: PRESET_DEVICE, host: m[1], port: Number(m[2]),
        type: 'tcp', alias: '', addedAt: new Date().toISOString()
      });
      saveDevices();
    }
  }
} else {
  loadDevices();
}

// 启动时尝试重连已保存的 TCP 设备（失败不阻塞）
(async () => {
  const tcp = DEVICE_STORE.devices.filter(d => d.type === 'tcp');
  for (const d of tcp) {
    try {
      await adbConnect(d.host, d.port);
      console.log(`[devices] 已重连 ${d.serial}`);
    } catch (_) {
      // 静默失败，页面上会显示离线
    }
  }
})();

server.listen(PORT, HOST, () => {
  console.log('─'.repeat(56));
  console.log('SMS Viewer 已启动');
  console.log(`  监听地址 : ${HOST}:${PORT}`);
  if (HOST === '0.0.0.0') {
    console.log(`  本机访问 : http://127.0.0.1:${PORT}`);
    for (const ip of lanIps()) console.log(`  局域网访问: http://${ip}:${PORT}`);
  } else {
    console.log(`  访问地址 : http://${HOST}:${PORT}`);
  }
  if (AUTH.isDefault) console.log(`  ⚠️  当前使用默认密码 ${DEFAULT_PASSWORD}`);
  const n = DEVICE_STORE.devices.length;
  if (n) console.log(`  已保存设备: ${n} 个`);
  console.log('─'.repeat(56));
});
