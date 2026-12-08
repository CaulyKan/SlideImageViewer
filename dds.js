'use strict';
// DDS（DirectDraw Surface）解析：读出尺寸、内部格式和像素数据的位置。
// 压缩格式（BC1~BC7）的解码在 dds-gpu.js 里交给显卡完成；
// 未压缩格式在这里用纯 JS 解码，不依赖显卡。

const MAGIC = 0x20534444; // 'DDS '

// DDS_PIXELFORMAT.dwFlags
const DDPF_ALPHAPIXELS = 0x1;
const DDPF_FOURCC = 0x4;
const DDPF_RGB = 0x40;
const DDPF_LUMINANCE = 0x20000;

// 四字符码 → 内部格式
const FOURCC_FORMAT = {
  DXT1: 'BC1', DXT2: 'BC2', DXT3: 'BC2', DXT4: 'BC3', DXT5: 'BC3',
  ATI1: 'BC4', BC4U: 'BC4', ATI2: 'BC5', BC5U: 'BC5',
};

// DX10 头里的 DXGI 格式编号 → 内部格式（只收常见的）
const DXGI_FORMAT = {
  28: 'RGBA8', 29: 'RGBA8',           // R8G8B8A8_UNORM(_SRGB)
  87: 'BGRA8', 88: 'BGRA8',           // B8G8R8A8_UNORM(_SRGB)
  91: 'BGRA8', 93: 'BGRA8',           // B8G8R8X8_UNORM(_SRGB)
  70: 'BC1', 71: 'BC1', 72: 'BC1',
  73: 'BC2', 74: 'BC2', 75: 'BC2',
  76: 'BC3', 77: 'BC3', 78: 'BC3',
  79: 'BC4', 80: 'BC4', 81: 'BC4',
  82: 'BC5', 83: 'BC5', 84: 'BC5',
  94: 'BC6H', 95: 'BC6H', 96: 'BC6H',   // HDR 格式，暂不支持
  97: 'BC7', 98: 'BC7', 99: 'BC7',
};

// 每种压缩格式每个 4x4 块占用的字节数
const BLOCK_BYTES = { BC1: 8, BC4: 8, BC2: 16, BC3: 16, BC5: 16, BC7: 16, BC6H: 16 };

// 解析文件头。不是 DDS、或结构不对时返回 null。
// 只取第 0 级 mip、第一张面/切片（浏览图片时这正是想要的那张）。
function readDds(buf) {
  if (!buf || buf.length < 128) return null;
  if (buf.readUInt32LE(0) !== MAGIC) return null;
  if (buf.readUInt32LE(4) !== 124) return null; // 头长度必须是 124
  const height = buf.readUInt32LE(12);
  const width = buf.readUInt32LE(16);
  if (!width || !height || width > 65536 || height > 65536) return null;

  const mipCount = Math.max(1, buf.readUInt32LE(28) || 1);
  const pfFlags = buf.readUInt32LE(80);
  const fourCC = buf.toString('latin1', 84, 88).replace(/\0/g, '').trim();
  const rgbBits = buf.readUInt32LE(88);
  const masks = {
    r: buf.readUInt32LE(92),
    g: buf.readUInt32LE(96),
    b: buf.readUInt32LE(100),
    a: buf.readUInt32LE(104),
  };

  let format = null;
  let dataOffset = 128;
  if ((pfFlags & DDPF_FOURCC) !== 0) {
    if (fourCC === 'DX10') {
      if (buf.length < 148) return null;
      const dxgi = buf.readUInt32LE(128);
      format = DXGI_FORMAT[dxgi] || 'DXGI_' + dxgi;
      dataOffset = 148;
    } else {
      format = FOURCC_FORMAT[fourCC] || 'FOURCC_' + fourCC;
    }
  } else if ((pfFlags & DDPF_RGB) !== 0 || (pfFlags & DDPF_LUMINANCE) !== 0) {
    if (rgbBits === 32) format = 'RGB32';
    else if (rgbBits === 24) format = 'RGB24';
    else format = 'RAW' + rgbBits;
  } else {
    format = 'UNKNOWN';
  }

  return {
    width,
    height,
    mipCount,
    format,
    fourCC,
    pfFlags,
    rgbBits,
    masks,
    blockBytes: BLOCK_BYTES[format] || 0,
    dataOffset,
    bytes: buf.length,
  };
}

// 该格式是否需要显卡解码
function isCompressed(format) {
  return !!BLOCK_BYTES[format];
}

// 从 32 位像素值里按掩码取出一个通道，拉伸到 0~255
function extractChannel(value, mask) {
  if (!mask) return 0;
  let shift = 0;
  while (shift < 32 && ((mask >>> shift) & 1) === 0) shift++;
  if (shift >= 32) return 0;
  const max = mask >>> shift;
  const raw = (value & mask) >>> shift;
  return Math.round((raw * 255) / max);
}

// 未压缩格式 → RGBA。无显卡时也能用。
function decodeUncompressed(info, buf) {
  const { width: w, height: h, dataOffset, format } = info;
  const out = new Uint8ClampedArray(w * h * 4);
  if (format === 'RGB24') {
    // 通道顺序看掩码；掩码缺失时按最常见的 BGR 处理
    const { masks } = info;
    const useMasks = masks.r || masks.g || masks.b;
    for (let y = 0; y < h; y++) {
      let p = dataOffset + y * w * 3;
      for (let x = 0; x < w; x++, p += 3) {
        const i = (y * w + x) * 4;
        if (useMasks) {
          const v = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
          out[i] = extractChannel(v, masks.r);
          out[i + 1] = extractChannel(v, masks.g);
          out[i + 2] = extractChannel(v, masks.b);
        } else {
          out[i] = buf[p + 2];
          out[i + 1] = buf[p + 1];
          out[i + 2] = buf[p];
        }
        out[i + 3] = 255;
      }
    }
    return out;
  }
  if (format === 'RGBA8' || format === 'BGRA8') {
    const bgra = format === 'BGRA8';
    for (let y = 0; y < h; y++) {
      let p = dataOffset + y * w * 4;
      for (let x = 0; x < w; x++, p += 4) {
        const i = (y * w + x) * 4;
        out[i] = buf[p + (bgra ? 2 : 0)];
        out[i + 1] = buf[p + 1];
        out[i + 2] = buf[p + (bgra ? 0 : 2)];
        out[i + 3] = buf[p + 3];
      }
    }
    return out;
  }
  if (format === 'RGB32') {
    const { masks } = info;
    for (let y = 0; y < h; y++) {
      let p = dataOffset + y * w * 4;
      for (let x = 0; x < w; x++, p += 4) {
        if (p + 4 > buf.length) return out;
        const v = buf.readUInt32LE(p);
        const i = (y * w + x) * 4;
        out[i] = extractChannel(v, masks.r);
        out[i + 1] = extractChannel(v, masks.g);
        out[i + 2] = extractChannel(v, masks.b);
        out[i + 3] = (info.pfFlags & DDPF_ALPHAPIXELS) !== 0 ? extractChannel(v, masks.a) : 255;
      }
    }
    return out;
  }
  return null; // 其它格式暂不支持
}

module.exports = { readDds, decodeUncompressed, isCompressed, BLOCK_BYTES };
