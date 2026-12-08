'use strict';
// 压缩纹理（BC1~BC7）的解码交给显卡驱动完成。
//
// 做法：把 DDS 里的压缩数据直接作为纹理传给 WebGL，再用"最近邻采样 + 1:1 渲染"
// 画一遍，最后把像素读回来。好处是不用自己实现 BC7 那一套复杂的解码表，
// 速度快，而且结果与游戏里看到的一致（同样是驱动在解压）。
//
// 需要显卡驱动支持对应扩展：BC1~BC3 用 s3tc，BC4/BC5 用 rgtc，BC7 用 bptc。
// 不支持的机器会返回错误说明，由调用方决定怎么提示。

let gl = null;
let canvas = null;
let program = null;
let vertexBuffer = null;
let texture = null;
let frameBuffer = null;
let outTexture = null;
let formats = null;
let lastError = '';

// 一次性初始化 WebGL 环境和着色器
function init() {
  if (gl || lastError) return gl;
  try {
    canvas = document.createElement('canvas');
    canvas.width = 4;
    canvas.height = 4;
    gl = canvas.getContext('webgl2', {
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) { lastError = '无法创建 WebGL2 环境'; return null; }

    const bptc = gl.getExtension('EXT_texture_compression_bptc');
    const s3tc = gl.getExtension('WEBGL_compressed_texture_s3tc');
    const rgtc = gl.getExtension('EXT_texture_compression_rgtc') || gl.getExtension('WEBGL_compressed_texture_rgtc');

    formats = {
      BC1: s3tc && s3tc.COMPRESSED_RGBA_S3TC_DXT1_EXT,
      BC2: s3tc && s3tc.COMPRESSED_RGBA_S3TC_DXT3_EXT,
      BC3: s3tc && s3tc.COMPRESSED_RGBA_S3TC_DXT5_EXT,
      BC4: rgtc && rgtc.COMPRESSED_RED_RGTC1_EXT,
      BC5: rgtc && rgtc.COMPRESSED_RED_GREEN_RGTC2_EXT,
      BC7: bptc && bptc.COMPRESSED_RGBA_BPTC_UNORM_EXT,
    };

    const vertexSrc = `#version 300 es
      in vec2 pos;
      out vec2 uv;
      void main() { uv = pos * 0.5 + 0.5; gl_Position = vec4(pos, 0.0, 1.0); }`;
    const fragmentSrc = `#version 300 es
      precision highp float;
      uniform sampler2D tex;
      in vec2 uv;
      out vec4 color;
      void main() { color = texture(tex, uv); }`;

    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(s) || '着色器编译失败');
      }
      return s;
    };
    program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertexSrc));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragmentSrc));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || '着色器链接失败');
    }

    // 覆盖整个视口的三角形
    vertexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, 'pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    texture = gl.createTexture();
    outTexture = gl.createTexture();
    frameBuffer = gl.createFramebuffer();
    return gl;
  } catch (err) {
    lastError = String(err && err.message ? err.message : err);
    gl = null;
    return null;
  }
}

// 显卡支持哪些格式（用于给用户提示）
function supportedFormats() {
  if (!init()) return [];
  return Object.keys(formats).filter((k) => !!formats[k]);
}

// 解压压缩纹理 → { width, height, data: Uint8ClampedArray(RGBA) }，失败时 { error }
function decodeCompressed(info, buf) {
  const ctx = init();
  if (!ctx) return { error: lastError || 'WebGL 不可用' };
  const internalFormat = formats[info.format];
  if (!internalFormat) {
    const ok = supportedFormats();
    return { error: `显卡驱动不支持 ${info.format} 格式` + (ok.length ? `（支持 ${ok.join('/')}）` : '') };
  }

  const { width: w, height: h } = info;
  // 压缩纹理按 4x4 块存储，尺寸不是 4 的倍数时补到 4，读回来再裁掉多余部分
  const tw = Math.ceil(w / 4) * 4;
  const th = Math.ceil(h / 4) * 4;
  const need = Math.ceil(w / 4) * Math.ceil(h / 4) * info.blockBytes;
  if (info.dataOffset + need > buf.length) {
    return { error: `文件数据不完整（需要 ${need} 字节）` };
  }
  const payload = new Uint8Array(buf.buffer, buf.byteOffset + info.dataOffset, need);

  try {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, internalFormat, tw, th, 0, payload);
    const err = gl.getError();
    if (err !== gl.NO_ERROR) return { error: '上传压缩纹理失败（GL 错误 ' + err + '）' };

    // 必须最近邻采样，才能拿到每个像素的原始解码值
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindTexture(gl.TEXTURE_2D, outTexture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, tw, th, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, frameBuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, outTexture, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      return { error: '离屏帧缓冲创建失败' };
    }

    gl.useProgram(program);
    gl.viewport(0, 0, tw, th);
    gl.disable(gl.DITHER); // 抖动会引入 ±1 噪声，读原始值时必须关掉
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const raw = new Uint8Array(tw * th * 4);
    gl.readPixels(0, 0, tw, th, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // 裁成实际尺寸，并按格式整理通道
    const out = new Uint8ClampedArray(w * h * 4);
    const single = info.format === 'BC4'; // 单通道：当作灰度显示
    const dual = info.format === 'BC5';   // 双通道：R/G，B 补 0
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const s = (y * tw + x) * 4;
        const d = (y * w + x) * 4;
        const r = raw[s];
        if (single) {
          out[d] = r; out[d + 1] = r; out[d + 2] = r; out[d + 3] = 255;
        } else if (dual) {
          out[d] = r; out[d + 1] = raw[s + 1]; out[d + 2] = 0; out[d + 3] = 255;
        } else {
          // BC1/2/3/7 都可能有透明度，alpha 原样保留（BC7 是完整 8 位）
          out[d] = r; out[d + 1] = raw[s + 1]; out[d + 2] = raw[s + 2]; out[d + 3] = raw[s + 3];
        }
      }
    }
    return { width: w, height: h, data: out };
  } catch (err) {
    return { error: String(err && err.message ? err.message : err) };
  }
}

module.exports = { decodeCompressed, supportedFormats };
