/**
 * Edge / Chromium Manifest V3 多目标 Vite 构建脚本。
 *
 * 为什么采用分步构建：
 * 1. Content Script 打包为单文件 IIFE（content.js），避免 MV3 页面注入时 ES Module chunk 导入报错；
 * 2. Background Service Worker 打包为单文件 ESM（background.js）；
 * 3. Popup 与 Options 作为标准多页 HTML 入口打包。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.resolve(rootDir, 'dist');
const publicDir = path.resolve(rootDir, 'public');
const isWatch = process.argv.includes('--watch');

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function runBuild() {
  if (!isWatch) {
    fs.rmSync(distDir, { recursive: true, force: true });
  }
  fs.mkdirSync(distDir, { recursive: true });

  // 1. 构建 Popup、Options 与 Offscreen（内置离线 Whisper 引擎）HTML 页面
  await build({
    root: rootDir,
    publicDir,
    base: './',
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: false,
      watch: isWatch ? {} : null,
      rollupOptions: {
        input: {
          popup: path.resolve(rootDir, 'popup.html'),
          options: path.resolve(rootDir, 'options.html'),
          offscreen: path.resolve(rootDir, 'offscreen.html')
        }
      }
    }
  });

  // 2. 构建 Background Service Worker（单文件 ES Module）
  await build({
    root: rootDir,
    publicDir: false,
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: false,
      watch: isWatch ? {} : null,
      lib: {
        entry: path.resolve(rootDir, 'src/background/index.ts'),
        formats: ['es'],
        fileName: () => 'background.js'
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true
        }
      }
    }
  });

  // 3. 构建 Content Script（单文件 IIFE，CSS 通过 ?inline 注入 Shadow DOM）
  // 现代 Edge/Chromium 原生支持 woff2，剥离 KaTeX CSS 中的旧版 woff/ttf 回退字体可显著瘦身 content.js
  const stripKatexLegacyFontsPlugin = {
    name: 'strip-katex-legacy-fonts',
    enforce: 'pre',
    load(id) {
      const normalized = id.split('?')[0].replace(/\\/g, '/');
      if (!normalized.endsWith('/katex/dist/katex.min.css')) return null;
      const rawCss = fs.readFileSync(normalized, 'utf8');
      return rawCss
        .replace(/,url\([^)]+\.woff\)\s*format\(["']woff["']\)/g, '')
        .replace(/,url\([^)]+\.ttf\)\s*format\(["']truetype["']\)/g, '');
    }
  };

  await build({
    root: rootDir,
    publicDir: false,
    plugins: [stripKatexLegacyFontsPlugin],
    build: {
      outDir: distDir,
      emptyOutDir: false,
      sourcemap: false,
      watch: isWatch ? {} : null,
      lib: {
        entry: path.resolve(rootDir, 'src/content/index.ts'),
        name: 'BiliAiSummaryContent',
        formats: ['iife'],
        fileName: () => 'content.js'
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true
        }
      }
    }
  });

  // Chromium 的 content script UTF-8 检查不接受 U+FFFF 这个 Unicode 非字符。
  // esbuild 会把 KaTeX 正则里的 \uFFFF 转义还原成裸字符，导致 Edge 报
  // “content.js 不是 UTF-8 编码格式”而无法加载扩展。这里把它折回等价转义。
  const contentScriptPath = path.resolve(distDir, 'content.js');
  const contentScriptCode = fs.readFileSync(contentScriptPath, 'utf8');
  if (contentScriptCode.includes('\uFFFF')) {
    fs.writeFileSync(contentScriptPath, contentScriptCode.split('\uFFFF').join('\\uFFFF'));
  }

  // 双保险确保 manifest 和 icons 已同步
  copyDirRecursive(publicDir, distDir);

  // 复制 ONNX Runtime Web JS 工厂脚本到 dist/ort/（对应的 .wasm 由 Vite 自动去重输出至 dist/assets/，零重复体积且 100% 本地化）
  const ortSrcDir = path.resolve(rootDir, 'node_modules/onnxruntime-web/dist');
  const ortDestDir = path.resolve(distDir, 'ort');
  fs.mkdirSync(ortDestDir, { recursive: true });
  for (const filename of ['ort-wasm-simd-threaded.asyncify.mjs']) {
    const srcFile = path.join(ortSrcDir, filename);
    if (!fs.existsSync(srcFile)) {
      throw new Error(`Missing ONNX Runtime asset: ${srcFile}`);
    }
    fs.copyFileSync(srcFile, path.join(ortDestDir, filename));
  }

  // 本地 OCR：worker、WASM 核心与中英训练数据全部随扩展打包，运行时不访问 CDN。
  const ocrModules = path.resolve(rootDir, 'node_modules');
  const ocrDestDir = path.resolve(distDir, 'ocr');
  copyDirRecursive(
    path.join(ocrModules, 'tesseract.js', 'dist'),
    ocrDestDir
  );
  // 只保留运行所需 worker（避免把 sourcemap 与不需要的主线程 ESM 再复制一份）。
  for (const filename of [
    'tesseract.esm.min.js',
    'tesseract.esm.min.js.map',
    'tesseract.esm.min.js.LICENSE.txt',
    'tesseract.min.js',
    'tesseract.min.js.map',
    'tesseract.min.js.LICENSE.txt',
    'worker.min.js.map',
    'worker.min.js.LICENSE.txt'
  ]) {
    fs.rmSync(path.join(ocrDestDir, filename), { force: true });
  }
  copyDirRecursive(
    path.join(ocrModules, 'tesseract.js-core'),
    path.join(ocrDestDir, 'core')
  );
  const langDest = path.join(ocrDestDir, 'lang');
  fs.mkdirSync(langDest, { recursive: true });
  for (const [pkg, file] of [
    ['@tesseract.js-data/chi_sim', 'chi_sim.traineddata.gz'],
    ['@tesseract.js-data/eng', 'eng.traineddata.gz']
  ]) {
    const langCandidates = [
      path.join(ocrModules, pkg, '4.0.0_best_int', file),
      path.join(ocrModules, pkg, '4.0.0', file),
      path.join(ocrModules, pkg, file)
    ];
    const src = langCandidates.find((candidate) => fs.existsSync(candidate));
    if (!src) throw new Error(`Missing OCR language asset: ${pkg}/${file}`);
    fs.copyFileSync(src, path.join(langDest, file));
  }

  console.log(isWatch ? '\n[build] Watch mode active.' : '\n[build] Edge extension built to dist/');
}

runBuild().catch((err) => {
  console.error('[build] Failed:', err);
  process.exit(1);
});
