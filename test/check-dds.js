'use strict';
// DDS 解码自检：解码 test/dds-fixtures 里的素材，与参考像素逐字节比较。
// 参考像素由 Pillow（独立实现）解码同一批文件得到，见 dds-fixtures/README.md。
// 用法：npx electron test/check-dds.js
const { app, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const { createInvisibleWindow } = require('./harness');

const FIXTURES = path.join(__dirname, 'dds-fixtures');
// 允许的误差：BC1/BC2/BC3/BC5 的插值舍入在各家实现里略有不同，
// 和 Pillow 相比最多差到个位数；结构错误（偏移错、通道错、行序错）会差到几十上百，仍然能抓到。
const TOLERANCE = 10;

function collect() {
  const items = [];
  for (const f of fs.readdirSync(FIXTURES).sort()) {
    if (!/\.dds$/i.test(f)) continue;
    const ref = f.replace(/\.dds$/i, '.rgba');
    const refPath = path.join(FIXTURES, ref);
    if (!fs.existsSync(refPath)) continue;
    items.push({
      name: f,
      dds: fs.readFileSync(path.join(FIXTURES, f)).toString('base64'),
      ref: fs.readFileSync(refPath).toString('base64'),
    });
  }
  return items;
}

app.whenReady().then(() => {
  const items = collect();
  if (!items.length) { console.log('没有找到测试素材'); app.exit(1); return; }

  const win = createInvisibleWindow({ width: 800, height: 600 });
  ipcMain.handle('get-items', () => items);
  let finished = false;
  const bail = setTimeout(() => { if (!finished) { console.log('超时未完成'); app.exit(1); } }, 120000);

  win.webContents.on('console-message', (_e, _l, msg) => {
    if (!msg.startsWith('[DDS]')) return;
    finished = true;
    clearTimeout(bail);
    const results = JSON.parse(msg.slice(5));

    let failed = 0;
    console.log('素材            格式  尺寸      最大差  平均差   不同字节');
    for (const r of results) {
      if (r.error) {
        failed++;
        console.log(`  ${r.name.padEnd(16)} ${(r.format || '-').padEnd(5)} 失败：${r.error}`);
        continue;
      }
      const ok = r.maxDiff <= TOLERANCE;
      if (!ok) failed++;
      console.log(`  ${r.name.padEnd(16)} ${r.format.padEnd(5)} ${(r.width + 'x' + r.height).padEnd(9)} ` +
        `${String(r.maxDiff).padStart(6)}  ${String(r.meanDiff).padStart(7)}  ${String(r.diffBytes).padStart(9)}` +
        (ok ? '' : '   <- 超出允许误差'));
    }
    console.log('');
    console.log(failed === 0 ? `全部通过 PASS（容差 ${TOLERANCE}）` : `有 ${failed} 项失败 FAIL`);
    app.exit(failed === 0 ? 0 : 1);
  });

  win.loadFile(path.join(__dirname, 'check-dds.html'));
});
