#!/usr/bin/env node
'use strict';
/**
 * SMS Viewer · 构建期 adb 安装器
 *
 * 为什么不直接 apt install adb：
 *   部分宿主环境（Android/Termux、只读根文件系统、嵌套容器）会让
 *   apt 无法写入 /var/lib/apt/lists/partial，构建报
 *   "E: List directory /var/lib/apt/lists/partial is missing"。
 *
 * 本脚本不碰 apt，直接从 Debian 仓库下载 .deb 包并解包出二进制，
 * 只用 Node 内置 zlib（无 unzip / python3 / dpkg 依赖）。
 *
 * 两条获取路径：
 *   1) Debian 官方 adb 包（arm64/amd64 原生，架构匹配）
 *   2) Google 官方 platform-tools（仅 x86_64，作为回退）
 *
 * 用法: node install-adb.js --arch <debian-arch> --dest <目录>
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const https = require('https');
const { execFileSync } = require('child_process');

const DEB_MIRRORS = [
  'https://mirrors.tuna.tsinghua.edu.cn/debian/',
  'https://deb.debian.org/debian/',
  'https://mirrors.ustc.edu.cn/debian/'
];
const PT_MIRRORS = [
  'https://dl.google.com/android/repository/platform-tools-latest-',
  'https://mirrors.tuna.tsinghua.edu.cn/android/repository/platform-tools-latest-'
];

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return (i !== -1 && process.argv[i + 1]) ? process.argv[i + 1] : dflt;
}

const ARCH = arg('--arch', 'amd64');
const DEST = arg('--dest', '/opt/android-platform-tools');
// Debian 套件。默认 trixie(13)，但其 adb 依赖 glibc ≥ 2.38，
// 而 node:20-bookworm-slim 的 glibc 仅 2.36 —— 版本不匹配时
// 动态链接器会因缺少符号而让 spawn 报 ENOENT。
// 因此 Dockerfile 会依据镜像实际 glibc 版本选择合适的套件。
const SUITE = arg('--suite', 'trixie');

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

function download(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('重定向过多'));
    const req = https.get(url, { timeout: 120000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, url).href;
        return resolve(download(next, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error('下载超时')));
  });
}

/* ------------------------------------------------------------------ */
/* 解包 ar（Debian 包是 ar 归档）                                        */
/* ------------------------------------------------------------------ */

function extractAr(buf) {
  // ar 魔数: "!<arch>\n"
  if (buf.toString('ascii', 0, 8) !== '!<arch>\n') {
    throw new Error('不是有效的 ar 归档');
  }
  let off = 8;
  const members = {};
  while (off + 60 <= buf.length) {
    const name = buf.toString('ascii', off, off + 16).trim().replace(/\/$/, '');
    const sizeField = buf.toString('ascii', off + 48, off + 58).trim();
    const size = parseInt(sizeField, 10);
    if (!Number.isFinite(size)) break;
    const dataStart = off + 60;
    members[name] = buf.slice(dataStart, dataStart + size);
    off = dataStart + size + (size % 2);   // ar 成员按偶数字节对齐
  }
  return members;
}

/* ------------------------------------------------------------------ */
/* 解包 data.tar.* （tar + gzip/xz/zst）                                  */
/* ------------------------------------------------------------------ */

/**
 * Node 内置 zlib 只支持 gzip/deflate，不支持 xz/zstd。
 * Debian 的 .deb 普遍使用 xz 压缩，因此这里：
 *   - gzip  → Node zlib 直接处理
 *   - xz/zstd → 调用系统 tar（coreutils/busybox 基本都带 xz 支持）
 */
function extractTar(buf, outDir) {
  let data = buf;

  if (data[0] === 0x1f && data[1] === 0x8b) {
    data = zlib.gunzipSync(data);
  } else {
    // xz (fd 37 7a 58 5a 00) 或 zstd (28 b5 2f fd)
    const isXz = data[0] === 0xfd && data[1] === 0x37 && data[2] === 0x7a &&
                 data[3] === 0x58 && data[4] === 0x5a && data[5] === 0x00;
    const isZstd = data[0] === 0x28 && data[1] === 0xb5 && data[2] === 0x2f &&
                   data[3] === 0xfd;
    if (isXz || isZstd) {
      data = extractTarViaSystem(buf, outDir);
      return [];
    }
  }

  // 解析 POSIX tar
  let off = 0;
  const written = [];
  while (off + 512 <= data.length) {
    const header = data.slice(off, off + 512);
    if (header.every(b => b === 0)) break;

    const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const sizeField = header.toString('ascii', 124, 136).replace(/\0.*$/, '').trim();
    const size = parseInt(sizeField, 8) || 0;
    const type = String.fromCharCode(header[156]);
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
    const full = prefix ? `${prefix}/${name}` : name;

    const dataStart = off + 512;
    if (type === '0' || type === '\0') {
      const target = path.join(outDir, full);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data.slice(dataStart, dataStart + size));
      written.push(full);
    } else if (type === '5') {
      fs.mkdirSync(path.join(outDir, full), { recursive: true });
    } else if (type === '2') {
      const linkTarget = data.toString('utf8', dataStart, dataStart + size).replace(/\0.*$/, '');
      const target = path.join(outDir, full);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try { fs.symlinkSync(linkTarget, target); } catch (_) {}
    }
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return written;
}

/** 用系统 tar 解开 xz/zstd 压缩的 tar */
function extractTarViaSystem(buf, outDir) {
  const tmp = fs.mkdtempSync('/tmp/tar-');
  const src = path.join(tmp, 'data.tar');
  fs.writeFileSync(src, buf);
  try {
    execFileSync('tar', ['-xf', src, '-C', outDir], { stdio: 'pipe' });
    return [];
  } catch (e) {
    throw new Error(`tar 解包失败: ${e.message}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ */
/* Debian 路径                                                        */
/* ------------------------------------------------------------------ */

function debPoolPath(pkg) {
  // pool/<首字母或lib前缀>/<源包名>/<文件>.deb
  let src = pkg;
  return src;
}

async function fetchDebianPackages(arch) {
  for (const m of DEB_MIRRORS) {
    const url = `${m}dists/${SUITE}/main/binary-${arch}/Packages.gz`;
    try {
      console.log(`  索引: ${url}`);
      const buf = await download(url);
      const text = zlib.gunzipSync(buf).toString('utf8');
      const map = new Map();
      for (const block of text.split('\n\n')) {
        const pm = /^Package: (.+)$/m.exec(block);
        const fm = /^Filename: (.+)$/m.exec(block);
        const vm = /^Version: (.+)$/m.exec(block);
        if (pm && fm) map.set(pm[1], { file: fm[1], version: vm ? vm[1] : '' });
      }
      console.log(`  索引含 ${map.size} 个包`);
      return { map, mirror: m };
    } catch (e) {
      console.warn(`  索引失败(${e.message})，尝试下一个源`);
    }
  }
  throw new Error('无法获取 Debian 包索引');
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

async function installFromDebian() {
  const { map, mirror } = await fetchDebianPackages(ARCH);
  const need = [
    'adb',
    'android-libbase',
    'android-libboringssl',
    'android-libcutils',
    'android-liblog',
    'android-libziparchive',
    // adb 还依赖这些标准库；Debian slim 镜像可能缺少，随包一起带上更稳妥
    'libbrotli1',
    'liblz4-1',
    'libzstd1',
    'libprotobuf32t64',
    'libusb-1.0-0'
  ];

  const staging = fs.mkdtempSync('/tmp/deb-');
  const libDir = path.join(DEST, 'lib');
  fs.mkdirSync(libDir, { recursive: true });

  for (const pkg of need) {
    const info = map.get(pkg);
    if (!info) {
      console.warn(`  跳过 ${pkg}（索引中未找到）`);
      continue;
    }
    const url = `${mirror}${info.file}`;
    try {
      const buf = await download(url);
      const ar = extractAr(buf);
      const dataMember = Object.keys(ar).find(k => k.startsWith('data.tar'));
      if (!dataMember) throw new Error('包内无 data.tar');
      extractTar(ar[dataMember], staging);
      console.log(`  ✓ ${pkg} ${info.version}`);
    } catch (e) {
      console.warn(`  ✗ ${pkg}: ${e.message}`);
    }
  }

  // 收集 adb 可执行文件与共享库
  //
  // Debian 多架构布局：
  //   adb 包        : ./usr/lib/android-sdk/platform-tools/adb
  //   android-lib* : ./usr/lib/<triplet>/android/*.so
  // 因此策略是：把每个包的 usr/lib/ 全部合并到 DEST/lib/，
  // adb 二进制复制到 DEST/bin/，并生成 LD_LIBRARY_PATH 指向合并后的目录。
  const binDir = path.join(DEST, 'bin');
  const libDst = path.join(DEST, 'lib');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(libDst, { recursive: true });

  // 显式放开目录权限。
  // 容器内 umask 可能是 022/077，mkdir 出来的目录会是 750/700，
  // 非 root 用户（uid 65534）无法进入，spawn('adb') 就会报
  // ENOENT（文件明明存在）。这里不依赖 umask，显式设为 755。
  for (const d of [DEST, binDir, libDst]) {
    try { fs.chmodSync(d, 0o755); } catch (e) {
      console.warn(`  chmod ${d} 失败: ${e.message}`);
    }
  }

  // 1) 合并所有包的 usr/lib/
  //    dereference:true —— 把 .so.1 -> .so.1.1.0 这类符号链接解析为真实文件，
  //    否则复制后仍指向已删除的临时目录，会变成断链。
  const srcUsrLib = path.join(staging, 'usr', 'lib');
  if (fs.existsSync(srcUsrLib)) {
    fs.cpSync(srcUsrLib, libDst, { recursive: true, dereference: true });
  }

  // 2) 定位 adb 二进制
  const adbCandidates = [
    path.join(staging, 'usr', 'lib', 'android-sdk', 'platform-tools', 'adb'),
    findFirst(staging, /android-sdk\/platform-tools\/adb$/),
    findFirst(libDst, /android-sdk\/platform-tools\/adb$/)
  ].filter(Boolean);
  const adbReal = adbCandidates.find(f => fs.existsSync(f) && fs.statSync(f).isFile());
  if (!adbReal) throw new Error('未找到 adb 可执行文件');

  fs.copyFileSync(adbReal, path.join(binDir, 'adb'));
  // chmod 在受限环境（uid 映射）下可能失败，权限不对不影响功能
  try { fs.chmodSync(path.join(binDir, 'adb'), 0o755); } catch (_) {}

  // 3) 收集共享库并修正权限
  //    Debian 包内 libfoo.so.1 通常是指向 libfoo.so.1.1.0 的符号链接。
  //    复制后若仍指向已删除的临时目录会变成断链，因此这里把符号链接
  //    解析为真实文件（复制其内容），保证目标目录自包含。
  const soFiles = walk(libDst).filter(f => /\.so(\.\d+)*$/.test(f));
  let derefCount = 0;
  for (const f of soFiles) {
    // (a) 解引用符号链接：失败则跳过该文件（必须成功，否则 adb 无法加载）
    try {
      const st = fs.lstatSync(f);
      if (st.isSymbolicLink()) {
        const real = fs.realpathSync(f);            // 指向临时目录的真实文件
        const content = fs.readFileSync(real);
        fs.unlinkSync(f);
        fs.writeFileSync(f, content);
        derefCount++;
      }
    } catch (e) {
      console.warn(`  跳过 ${path.basename(f)}: ${e.message}`);
      continue;
    }
    // (b) chmod：仅影响权限，加载库不需要执行位；受限环境下失败可忽略
    try { fs.chmodSync(f, 0o755); } catch (_) {}
  }
  console.log(`  收集共享库 ${soFiles.length} 个（解引用符号链接 ${derefCount} 个）`);

  // 4) 生成 LD_LIBRARY_PATH
  //    库可能分布在 lib/<triplet>/android/ 与 lib/<triplet>/ 两处
  const libDirs = new Set();
  for (const f of soFiles) {
    libDirs.add(path.dirname(f));
  }
  const libPaths = [...libDirs].map(d => path.join(DEST, path.relative(DEST, d)));
  if (libPaths.length) {
    const env = libPaths.join(':');
    // 注意：这里必须用 DEST 的绝对路径（容器内为 /opt/android-platform-tools），
    // 不能用构建机的临时路径。
    fs.writeFileSync(path.join(DEST, 'env.sh'),
      `# 由 install-adb.js 生成，供容器 entrypoint 加载\n` +
      `export LD_LIBRARY_PATH="${env}"\n` +
      `export PATH="${DEST}/bin:\${PATH}"\n`);
    console.log(`  LD_LIBRARY_PATH=${env}`);
  }

  fs.rmSync(staging, { recursive: true, force: true });
  return { binDir, libPaths };
}

/**
 * 构建期自检：确认装好的 adb 真的能执行。
 * 不通过就立刻失败并给出诊断，避免运行期才报 spawn ENOENT。
 */
function selfTest(binDir, libPaths) {
  const adb = path.join(binDir, 'adb');
  const env = { ...process.env };
  if (libPaths && libPaths.length) env.LD_LIBRARY_PATH = libPaths.join(':');
  env.PATH = `${binDir}:${env.PATH || ''}`;

  console.log('[install-adb] 自检：执行 adb version ...');
  let out = '';
  let ok = false;
  let err = null;
  try {
    out = execFileSync(adb, ['version'], { env, timeout: 20000, encoding: 'utf8' });
    ok = true;
  } catch (e) {
    err = e;
    console.error('[install-adb] 自检失败：' + e.message);
    if (e.stderr) console.error('[install-adb] stderr: ' + e.stderr);
  }

  if (!ok) {
    // 逐项诊断
    for (const f of ['adb', 'bin', 'lib']) {
      const p = path.join(DEST, f);
      try {
        const st = fs.statSync(p);
        console.error(`[install-adb]   ${p}: mode=${(st.mode & 0o777).toString(8)}`);
      } catch (e) {
        console.error(`[install-adb]   ${p}: ${e.code || e.message}`);
      }
    }

    // 最常见原因：glibc 版本不匹配
    // adb 需要比系统更高的 glibc 时，动态链接器找不到符号，
    // 表现是 ENOENT（而非明确的版本错误）。
    const glibc = (process.env.GNU_LIBC_VERSION || '').trim();
    if (glibc) {
      const need = readNeededGlibc(adb);
      console.error(`[install-adb] 系统 glibc: ${glibc}`);
      if (need.length) console.error(`[install-adb] adb 需要: GLIBC_${need.join(', GLIBC_')}`);
      const sysMinor = parseInt(glibc.split('.').pop(), 10) || 0;
      const tooNew = need
        .map(v => parseInt(v.replace(/[^0-9.]/g, ''), 10))
        .filter(v => v > 2 || (v === 2 && 0))
        .find(v => v > 0 && (v > 2 || sysMinor < 38) && need.some(n => {
          const parts = n.split('.').map(Number);
          return parts[0] > 2 || (parts[0] === 2 && parts[1] > sysMinor);
        }));
      if (tooNew) {
        console.error('[install-adb] ★ 疑似 glibc 版本不匹配！');
        console.error(`[install-adb]   本镜像 glibc ${glibc}，但 adb 需要 ${need.join(', ')}`);
        console.error('[install-adb]   请改用 --suite bookworm（对应 Debian 12 / glibc 2.36）');
      }
    }
    throw new Error('adb 自检未通过，安装的 adb 无法执行');
  }

  const line = (out.split('\n')[0] || '').trim();
  console.log(`[install-adb] 自检通过: ${line}`);
  return out;
}

/** 读取二进制需要的 GLIBC 符号版本 */
function readNeededGlibc(binPath) {
  const out = [];
  try {
    const buf = fs.readFileSync(binPath);
    const re = /GLIBC_(\d+\.\d+)/g;
    const seen = new Set();
    let m;
    while ((m = re.exec(buf.toString('latin1'))) !== null) {
      if (!seen.has(m[1])) { seen.add(m[1]); out.push(m[1]); }
    }
    out.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  } catch (_) { /* 忽略 */ }
  return out;
}

function walk(dir, out = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    // 注意：符号链接要用 lstat 判断，不能只看 isDirectory/isFile，
    // 否则 .so.1 -> .so.1.1.0 这类链接会被漏掉。
    let st;
    try { st = fs.lstatSync(p); } catch (_) { continue; }
    if (st.isDirectory()) walk(p, out);
    else if (st.isFile() || st.isSymbolicLink()) out.push(p);
  }
  return out;
}

function findFirst(root, re) {
  for (const f of walk(root)) {
    if (re.test(f)) return f;
  }
  return null;
}

/**
 * Debian 多架构布局：真正的二进制在 lib/<triplet>/ 下，
 * 包内 usr/bin/adb 是指向 ../../lib/<triplet>/adb 的符号链接。
 */
function resolveWithTriplet(adbPath, libDir) {
  // 先找 libDir 下的 adb
  const direct = findFirst(libDir, /(^|\/)adb$/);
  if (direct) return direct;

  // 按 ELF 解释器推断 triplet：从 libDir 里找任意 .so，取其所在目录
  const anySo = findFirst(libDir, /\.so(\.\d+)*$/);
  if (anySo) {
    const dir = path.dirname(anySo);
    const candidate = path.join(dir, 'adb');
    if (fs.existsSync(candidate)) return candidate;
  }
  return adbPath;
}

/* ------------------------------------------------------------------ */
/* platform-tools 回退                                                  */
/* ------------------------------------------------------------------ */

function extractZip(buf, outDir) {
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip 结构异常');

  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);

  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);

    const lnameLen = buf.readUInt16LE(lho + 26);
    const lextraLen = buf.readUInt16LE(lho + 28);
    const dataStart = lho + 30 + lnameLen + lextraLen;
    const data = buf.slice(dataStart, dataStart + csize);

    if (!name.endsWith('/')) {
      const target = path.join(outDir, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const content = method === 0 ? data : zlib.inflateRawSync(data);
      fs.writeFileSync(target, content);
      // 受限环境（uid 映射）下 chmod 可能失败，不影响功能
      try { fs.chmodSync(target, 0o755); } catch (_) {}
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
}

async function installFromPlatformTools() {
  const arches = ['linux', 'linux-arm64'];
  for (const a of arches) {
    for (const base of PT_MIRRORS) {
      try {
        console.log(`  源: ${base}${a}.zip`);
        const buf = await download(`${base}${a}.zip`);
        const tmp = fs.mkdtempSync('/tmp/pt-');
        extractZip(buf, tmp);
        const src = path.join(tmp, 'platform-tools');
        if (!fs.existsSync(path.join(src, 'adb'))) throw new Error('无 adb');
        fs.mkdirSync(DEST, { recursive: true });
        for (const name of fs.readdirSync(src)) {
          fs.cpSync(path.join(src, name), path.join(DEST, name), { recursive: true });
        }
        fs.rmSync(tmp, { recursive: true, force: true });
        console.log('  platform-tools 安装完成');
        // platform-tools 自带 lib64/libc++.so，库目录即 DEST/lib64
        const libPaths = fs.existsSync(path.join(DEST, 'lib64'))
          ? [path.join(DEST, 'lib64')] : [];
        return { binDir: path.join(DEST, 'bin'), libPaths };
      } catch (e) {
        console.warn(`  失败: ${e.message}`);
      }
    }
  }
  throw new Error('platform-tools 所有源均失败');
}

async function main() {
  console.log(`[install-adb] 架构=${ARCH} 目标=${DEST}`);

  fs.mkdirSync(DEST, { recursive: true });

  try {
    console.log('[install-adb] 尝试 Debian 官方包（架构原生）');
    const { binDir, libPaths } = await installFromDebian();
    console.log(`[install-adb] Debian 方式成功: ${path.join(binDir, 'adb')}`);
    selfTest(binDir, libPaths);
    return;
  } catch (e) {
    console.warn(`[install-adb] Debian 方式失败: ${e.message}`);
  }

  try {
    console.log('[install-adb] 回退到 Google platform-tools');
    const binDir = await installFromPlatformTools();
    console.log('[install-adb] platform-tools 方式成功');
    selfTest(binDir, null);
    return;
  } catch (e) {
    console.warn(`[install-adb] platform-tools 方式失败: ${e.message}`);
  }

  console.error('[install-adb] 全部失败。');
  console.error('[install-adb] 备选：宿主机安装 adb 后用 volume 挂载进容器。');
  process.exit(1);
}

main().catch((e) => {
  console.error('[install-adb] 失败:', e.message);
  process.exit(1);
});
