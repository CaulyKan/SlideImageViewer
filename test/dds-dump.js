'use strict';
// 开发用工具：用真实的 dds.js / dds-gpu.js 解码 DDS 文件，写成 PNG 供和 Pillow 对比。
// 用法：npx electron test/check-dds.js [dds 文件或目录 ...]
// 不给参数时，用本机示例目录（存在才用）。
const { app, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { createInvisibleWindow, loadApp } = require('./harness');

const SAMPLE_DIR = 'Y:/Games/Mod/nioh3/Nioh3-Model-Texture-Mapping-Database/0x0E05A298';
const OUT_DIR = path.join(__dirname, 'dds-out');

// ---- 收集待测文件 ----
function collect(args) {
  const files = [];
  const pushDir = (dir) => {
    for (const f of fs.readdirSync(dir)) if (/\.dds$/i.test(f)) files.push(path.join(dir, f));
  };
  for (const a of args) {
    if (!fs.existsSync(a)) continue;
    if (fs.statSync(a).isDirectory()) pushDir(a);
    else files.push(a);
  }
  if (!files.length && fs.existsSync(SAMPLE_DIR)) pushDir(SAMPLE_DIR);
  return files.slice(0, 30);
}

// ---- 写 RGBA PNG ----
function writePng(file, w, h, rgba) {
  const T = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[i] = c >>> 0;
    }
    return t;
  })();
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = T[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const rows = [];
  for (let y = 0; y < h; y++) {
    rows.push(Buffer.from([0]), Buffer.from(rgba.subarray(y * w * 4, (y + 1) * w * 4)));
  }
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0)),
  ]));
}

app.whenReady().then(async () => {
  const paths = collect(process.argv.slice(2));
  console.log(`待测 DDS: ${paths.length} 个`);
  if (!paths.length) { console.log('没有找到测试文件'); app.exit(1); return; }

  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const win = createInvisibleWindow({ width: 900, height: 700 });
  ipcMain.handle('get-paths', () => paths);
  let finished = false;
  const bail = setTimeout(() => { console.log('超时未完成'); if (!finished) app.exit(1); }, 180000);

  win.webContents.on('console-message', (_e, _l, msg) => {
    if (!msg.startsWith('[DDS]')) return;
    finished = true;
    clearTimeout(bail);
    const results = JSON.parse(msg.slice(5));
    let bad = 0;
    const manifest = [];
    for (const r of results) {
      if (r.error) {
        bad++;
        console.log(`  失败 ${r.name}${r.format ? ' [' + r.format + ']' : ''}: ${r.error}`);
        continue;
      }
      const file = path.join(OUT_DIR, r.name + '.png');
      writePng(file, r.width, r.height, Buffer.from(r.rgba, 'base64'));
      manifest.push({ name: r.name, format: r.format, width: r.width, height: r.height, png: file });
      console.log(`  OK   ${r.name.padEnd(34)} ${r.format.padEnd(4)} ${r.width}x${r.height}`);
    }
    fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));
    console.log(`\n解码成功 ${manifest.length} 个，失败 ${bad} 个`);
    console.log(`PNG 与清单已写到 ${OUT_DIR}`);
    app.exit(bad ? 1 : 0);
  });

  win.loadFile(path.join(__dirname, 'dds-dump.html'));
});
