'use strict';
/**
 * SMS Viewer 后端
 * 通过 adb shell content query 查询 Android 设备短信（无需 root），
 * 解析后以 JSON 返回给前端。
 *
 * 用法: node server.js         (默认端口 3000)
 *       PORT=8080 node server.js
 *       ADB_DEVICE=emulator-5554 node server.js
 */
const http = require('http');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DEVICE = process.env.ADB_DEVICE || '';         // 例如 emulator-5554
const WEB_ROOT = __dirname;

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
/* HTTP 工具                                                            */
/* ------------------------------------------------------------------ */

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

/* ------------------------------------------------------------------ */
/* 路由                                                                 */
/* ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    // 首页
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

server.listen(PORT, HOST, () => {
  console.log(`SMS Viewer 已启动: http://${HOST}:${PORT}`);
  if (DEVICE) console.log(`目标设备: ${DEVICE}`);
});
