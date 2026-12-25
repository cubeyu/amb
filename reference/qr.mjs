// 二维码渲染：MIT 的 qrcode-generator 只负责模块矩阵；这里自己写 PNG（无原生依赖）与终端 ANSI 渲染。
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
import qrcode from './qrcode-generator.mjs';

export function qrMatrix(text, ecc = 'M') {
  const qr = qrcode(0, ecc);
  qr.addData(String(text));
  qr.make();
  const count = qr.getModuleCount();
  return { count, isDark: (r, c) => qr.isDark(r, c) };
}

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** 8-bit 灰度 PNG，白底黑块 + 4 模块静区，任何扫码器都能直接读。 */
export function qrPng(text, { scale = 8, margin = 4 } = {}) {
  if (!Number.isInteger(scale) || scale < 2 || scale > 32) throw new Error('二维码 scale 必须在 2..32');
  const qr = qrMatrix(text);
  const side = (qr.count + margin * 2) * scale;
  const stride = side + 1;
  const raw = Buffer.alloc(stride * side, 255);
  for (let y = 0; y < side; y++) raw[y * stride] = 0; // filter type 0
  for (let r = 0; r < qr.count; r++) {
    for (let c = 0; c < qr.count; c++) {
      if (!qr.isDark(r, c)) continue;
      const y0 = (r + margin) * scale;
      const x0 = (c + margin) * scale;
      for (let dy = 0; dy < scale; dy++) raw.fill(0, (y0 + dy) * stride + 1 + x0, (y0 + dy) * stride + 1 + x0 + scale);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(side, 0);
  ihdr.writeUInt32BE(side, 4);
  ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function writeQrPng(text, path, opts) {
  const png = qrPng(text, opts);
  writeFileSync(path, png);
  return path;
}

/** 模型/纯文本用：白底不可控，只作预览；真正的扫码件用 qrPng。 */
export function renderQrBlocks(text, { margin = 2 } = {}) {
  const qr = qrMatrix(text);
  const lines = [];
  for (let r = -margin; r < qr.count + margin; r++) {
    let line = '';
    for (let c = -margin; c < qr.count + margin; c++) {
      line += r >= 0 && r < qr.count && c >= 0 && c < qr.count && qr.isDark(r, c) ? '██' : '  ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

/** TTY 用：ANSI 背景色固定黑白，不受终端明暗主题影响。 */
export function renderQrAnsi(text, { margin = 3 } = {}) {
  const qr = qrMatrix(text);
  const lines = [];
  for (let r = -margin; r < qr.count + margin; r++) {
    let line = '';
    let prev = null;
    for (let c = -margin; c < qr.count + margin; c++) {
      const dark = r >= 0 && r < qr.count && c >= 0 && c < qr.count && qr.isDark(r, c);
      if (dark !== prev) { line += dark ? '\x1b[40m' : '\x1b[47m'; prev = dark; }
      line += '  ';
    }
    lines.push(line + '\x1b[0m');
  }
  return lines.join('\n');
}
