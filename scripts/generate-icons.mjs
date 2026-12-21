/**
 * 使用纯 Node.js（zlib）生成抗锯齿 PNG 扩展图标（16 / 32 / 48 / 128）。
 * 设计元素：B 站经典粉蓝渐层圆角底板 + 居中白色四芒 AI 星徽 + 播放三角微标。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const iconsDir = path.resolve(__dirname, '../public/icons');

// CRC32 查表
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

// 圆角矩形 SDF（归一化坐标 -1..1）
function sdRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return (
    Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
    Math.min(Math.max(qx, qy), 0) -
    r
  );
}

// 四芒星 SDF（柔和星芒效果）
function sparkCoverage(px, py, cx, cy, scale) {
  const dx = Math.abs(px - cx) / scale;
  const dy = Math.abs(py - cy) / scale;
  // 超椭圆 p=0.58 形成锋利又优雅的四芒星
  const d = Math.pow(dx, 0.58) + Math.pow(dy, 0.58);
  return 1 - smoothstep(0.92, 1.08, d);
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = 4; // 4x4 超采样抗锯齿

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = (x + (sx + 0.5) / samples) / size; // 0..1
          const v = (y + (sy + 0.5) / samples) / size; // 0..1
          const nx = u * 2 - 1;
          const ny = v * 2 - 1;

          // 外框圆角正方形（模拟现代桌面/扩展图标比例）
          const bgDist = sdRoundedBox(nx, ny, 0.88, 0.88, 0.36);
          const bgAlpha = 1 - smoothstep(-0.02, 0.02, bgDist);

          if (bgAlpha <= 0.001) {
            continue;
          }

          // B 站特色品牌粉 (#FB7299) 到 活力珊瑚橙粉 (#FF5E8A) 再微过渡紫蓝光晕
          const grad = clamp(u * 0.65 + v * 0.55, 0, 1);
          let r = 251 * (1 - grad) + 232 * grad;
          let g = 114 * (1 - grad) + 74 * grad;
          let b = 153 * (1 - grad) + 148 * grad;

          // 右下角柔和的 B 站青蓝高光 (#00AEEC)
          const blueGlow = clamp(1 - Math.hypot(u - 0.92, v - 0.92) * 1.15, 0, 1);
          r = r * (1 - blueGlow * 0.45) + 0 * (blueGlow * 0.45);
          g = g * (1 - blueGlow * 0.45) + 174 * (blueGlow * 0.45);
          b = b * (1 - blueGlow * 0.45) + 236 * (blueGlow * 0.45);

          // 左上柔和顶部高光
          const topLight = clamp(1 - Math.hypot(u - 0.2, v - 0.15) * 1.3, 0, 1) * 0.16;
          r = clamp(r + 255 * topLight, 0, 255);
          g = clamp(g + 255 * topLight, 0, 255);
          b = clamp(b + 255 * topLight, 0, 255);

          // 内部微弱边框模拟小电视屏幕感
          const screenDist = Math.abs(sdRoundedBox(nx, ny + 0.03, 0.62, 0.52, 0.18));
          const screenStroke = (1 - smoothstep(0.02, 0.055, screenDist)) * 0.22;
          r = r * (1 - screenStroke) + 255 * screenStroke;
          g = g * (1 - screenStroke) + 255 * screenStroke;
          b = b * (1 - screenStroke) + 255 * screenStroke;

          // 主白色 AI 四芒星 + 右上辅助小星芒
          const mainSpark = sparkCoverage(nx, ny, -0.05, 0.04, 0.46);
          const subSpark = sparkCoverage(nx, ny, 0.36, -0.32, 0.19);
          const fg = clamp(Math.max(mainSpark, subSpark), 0, 1);

          r = r * (1 - fg) + 255 * fg;
          g = g * (1 - fg) + 255 * fg;
          b = b * (1 - fg) + 255 * fg;

          accR += r * bgAlpha;
          accG += g * bgAlpha;
          accB += b * bgAlpha;
          accA += bgAlpha;
        }
      }

      const inv = 1 / (samples * samples);
      const outA = accA * inv;
      const idx = (y * size + x) * 4;
      if (outA > 0.0001) {
        rgba[idx] = Math.round(clamp(accR / accA, 0, 255));
        rgba[idx + 1] = Math.round(clamp(accG / accA, 0, 255));
        rgba[idx + 2] = Math.round(clamp(accB / accA, 0, 255));
        rgba[idx + 3] = Math.round(clamp(outA * 255, 0, 255));
      } else {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
      }
    }
  }

  return encodePng(size, size, rgba);
}

fs.mkdirSync(iconsDir, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const png = renderIcon(size);
  const outPath = path.join(iconsDir, `icon${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`[icons] generated ${path.relative(process.cwd(), outPath)} (${png.length} bytes)`);
}
