export type ImageEditorTool =
  | 'crop'
  | 'arrow'
  | 'rect'
  | 'ellipse'
  | 'pen'
  | 'highlight'
  | 'mosaic'
  | 'text';

export interface OpenImageEditorOptions {
  dataUrl: string;
  originalDataUrl?: string;
  darkTheme: boolean;
  saveLabel?: string;
  onSave: (nextDataUrl: string) => void;
}

const EDITOR_HOST_ID = 'bili-ai-image-editor-host';

const COLORS = [
  { hex: '#ef4444', name: '红色' },
  { hex: '#f59e0b', name: '黄色' },
  { hex: '#22c55e', name: '绿色' },
  { hex: '#00aeec', name: '蓝色' },
  { hex: '#fb7299', name: '粉色' },
  { hex: '#ffffff', name: '白色' },
  { hex: '#111827', name: '黑色' }
];

const EDITOR_CSS = `
:host {
  all: initial;
  font-family: 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', -apple-system, sans-serif;
}

.ie-backdrop {
  --bg: #ffffff;
  --bg-subtle: #f4f5f7;
  --bg-canvas: #e5e7eb;
  --border: #dfe3ea;
  --text: #18191c;
  --text-muted: #667085;
  --brand: #fb7299;
  --brand-hover: #f05c87;
  --brand-soft: rgba(251, 114, 153, 0.14);

  position: fixed;
  inset: 0;
  z-index: 2147483500;
  background: rgba(15, 23, 42, 0.72);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  box-sizing: border-box;
  user-select: none;
  caret-color: transparent;
}

.ie-backdrop.dark {
  --bg: #181b22;
  --bg-subtle: #222630;
  --bg-canvas: #101218;
  --border: #323846;
  --text: #eef0f4;
  --text-muted: #98a2b3;
}

.ie-backdrop *,
.ie-backdrop *::before,
.ie-backdrop *::after {
  box-sizing: border-box;
}

.ie-modal {
  width: min(1040px, 96vw);
  height: min(740px, 92vh);
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.ie-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
  flex-shrink: 0;
}

.ie-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  display: flex;
  align-items: center;
  gap: 8px;
}

.ie-size-tag {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  font-family: ui-monospace, Consolas, monospace;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--bg-subtle);
}

.ie-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-subtle);
  flex-shrink: 0;
}

.ie-group {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding-right: 8px;
  margin-right: 2px;
  border-right: 1px solid var(--border);
}

.ie-group:last-child {
  border-right: none;
  padding-right: 0;
  margin-right: 0;
}

.ie-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 28px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  transition: all 0.14s ease;
  white-space: nowrap;
}

.ie-btn:hover:not(:disabled) {
  border-color: var(--brand);
  color: var(--brand);
}

.ie-btn.active {
  background: var(--brand-soft);
  border-color: var(--brand);
  color: var(--brand);
}

.ie-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.ie-btn-primary {
  background: var(--brand);
  border-color: var(--brand);
  color: #ffffff;
}

.ie-btn-primary:hover:not(:disabled) {
  background: var(--brand-hover);
  border-color: var(--brand-hover);
  color: #ffffff;
}

.ie-color-dot {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 2px solid var(--border);
  cursor: pointer;
  padding: 0;
  transition: transform 0.12s ease;
}

.ie-color-dot:hover {
  transform: scale(1.12);
}

.ie-color-dot.active {
  border-color: var(--brand);
  box-shadow: 0 0 0 2px var(--brand-soft);
  transform: scale(1.12);
}

.ie-stage {
  flex: 1;
  min-height: 0;
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: auto;
  padding: 16px;
  background:
    repeating-conic-gradient(rgba(128, 128, 128, 0.08) 0% 25%, transparent 0% 50%)
    50% / 16px 16px,
    var(--bg-canvas);
}

.ie-canvas-wrap {
  position: relative;
  display: inline-block;
  line-height: 0;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25);
  border-radius: 4px;
  overflow: visible;
}

.ie-canvas {
  display: block;
  max-width: 100%;
  max-height: calc(min(740px, 92vh) - 185px);
  width: auto;
  height: auto;
  cursor: crosshair;
  touch-action: none;
}

.ie-crop-bar {
  position: absolute;
  left: 50%;
  bottom: 12px;
  transform: translateX(-50%);
  display: none;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 999px;
  background: rgba(24, 25, 28, 0.92);
  color: #ffffff;
  font-size: 12px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
  z-index: 10;
}

.ie-crop-bar.visible {
  display: inline-flex;
}

.ie-text-box {
  position: absolute;
  display: none;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  border-radius: 8px;
  background: rgba(24, 25, 28, 0.92);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.36);
  z-index: 15;
}

.ie-text-box.visible {
  display: inline-flex;
}

.ie-text-input {
  width: 180px;
  height: 26px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.25);
  background: #ffffff;
  color: #111827;
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
  caret-color: #111827;
  user-select: text;
}

.ie-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-top: 1px solid var(--border);
  background: var(--bg);
  flex-shrink: 0;
}

.ie-hint {
  font-size: 11.5px;
  color: var(--text-muted);
}

.ie-footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
`;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('加载截图失败'));
    img.src = src;
  });
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  lineWidth: number,
  color: string
): void {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const headLen = Math.max(12, lineWidth * 3.8);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const shaftEndX = x2 - headLen * 0.65 * Math.cos(angle);
  const shaftEndY = y2 - headLen * 0.65 * Math.sin(angle);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(shaftEndX, shaftEndY);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(
    x2 - headLen * Math.cos(angle - Math.PI / 6),
    y2 - headLen * Math.sin(angle - Math.PI / 6)
  );
  ctx.lineTo(
    x2 - headLen * Math.cos(angle + Math.PI / 6),
    y2 - headLen * Math.sin(angle + Math.PI / 6)
  );
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function applyMosaicRect(
  ctx: CanvasRenderingContext2D,
  canvasW: number,
  canvasH: number,
  rect: Rect,
  blockSize: number
): void {
  const rx = Math.max(0, Math.floor(rect.x));
  const ry = Math.max(0, Math.floor(rect.y));
  const rw = Math.min(canvasW - rx, Math.ceil(rect.w));
  const rh = Math.min(canvasH - ry, Math.ceil(rect.h));
  if (rw < 2 || rh < 2) return;

  const imgData = ctx.getImageData(rx, ry, rw, rh);
  const data = imgData.data;
  const step = Math.max(6, Math.round(blockSize));

  for (let by = 0; by < rh; by += step) {
    for (let bx = 0; bx < rw; bx += step) {
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      const maxY = Math.min(rh, by + step);
      const maxX = Math.min(rw, bx + step);
      for (let py = by; py < maxY; py++) {
        for (let px = bx; px < maxX; px++) {
          const idx = (py * rw + px) * 4;
          r += data[idx];
          g += data[idx + 1];
          b += data[idx + 2];
          count++;
        }
      }
      if (count === 0) continue;
      const ar = Math.round(r / count);
      const ag = Math.round(g / count);
      const ab = Math.round(b / count);
      for (let py = by; py < maxY; py++) {
        for (let px = bx; px < maxX; px++) {
          const idx = (py * rw + px) * 4;
          data[idx] = ar;
          data[idx + 1] = ag;
          data[idx + 2] = ab;
        }
      }
    }
  }
  ctx.putImageData(imgData, rx, ry);
}

function getEditorMountParent(): HTMLElement {
  const fs = document.fullscreenElement;
  if (fs instanceof HTMLElement) {
    const tag = fs.tagName.toLowerCase();
    if (tag !== 'video' && tag !== 'img' && tag !== 'canvas' && tag !== 'audio' && tag !== 'input') {
      return fs;
    }
  }
  return document.documentElement;
}

/**
 * 打开全能截图编辑器弹窗：支持裁剪、旋转、水平/垂直翻转、箭头、矩形、椭圆、画笔、荧光笔、马赛克打码、文字标注与多步撤销重做。
 */
export async function openScreenshotImageEditor(options: OpenImageEditorOptions): Promise<void> {
  document.getElementById(EDITOR_HOST_ID)?.remove();

  // 记录触发弹窗前的焦点（可能位于抽屉 shadow root 内），关闭/保存后归还焦点
  const previousDeepActive: HTMLElement | null = (() => {
    const active = document.activeElement as HTMLElement | null;
    if (active && active.shadowRoot) {
      const inner = active.shadowRoot.activeElement as HTMLElement | null;
      if (inner) return inner;
    }
    return active;
  })();

  const host = document.createElement('div');
  host.id = EDITOR_HOST_ID;
  const shadow = host.attachShadow({ mode: 'open' });

  const styleEl = document.createElement('style');
  styleEl.textContent = EDITOR_CSS;
  shadow.appendChild(styleEl);

  const backdrop = document.createElement('div');
  backdrop.className = `ie-backdrop${options.darkTheme ? ' dark' : ''}`;
  backdrop.innerHTML = `
    <div class="ie-modal" role="dialog" aria-modal="true" aria-label="编辑笔记截图">
      <div class="ie-header">
        <h3 class="ie-title">
          <span>截图编辑器</span>
          <span class="ie-size-tag" id="ie-size-tag">加载中…</span>
        </h3>
        <button type="button" class="ie-btn" id="ie-close-btn">关闭 (Esc)</button>
      </div>

      <div class="ie-toolbar">
        <div class="ie-group" aria-label="标注与裁剪工具">
          <button type="button" class="ie-btn active" data-tool="arrow" title="拖拽画箭头指重点">↗ 箭头</button>
          <button type="button" class="ie-btn" data-tool="rect" title="拖拽画矩形框">▭ 框选</button>
          <button type="button" class="ie-btn" data-tool="ellipse" title="拖拽画圆/椭圆">◯ 圆圈</button>
          <button type="button" class="ie-btn" data-tool="pen" title="自由手绘标注">✎ 画笔</button>
          <button type="button" class="ie-btn" data-tool="highlight" title="半透明荧光高亮">🖍 荧光笔</button>
          <button type="button" class="ie-btn" data-tool="text" title="点击图片位置添加文字">T 文字</button>
          <button type="button" class="ie-btn" data-tool="mosaic" title="拖拽区域打马赛克遮挡隐私">▦ 马赛克</button>
          <button type="button" class="ie-btn" data-tool="crop" title="拖拽框选需要保留的裁剪区域">✂ 裁剪</button>
        </div>

        <div class="ie-group" aria-label="几何变换">
          <button type="button" class="ie-btn" data-op="rotate-left" title="逆时针旋转 90°">↺ 左旋</button>
          <button type="button" class="ie-btn" data-op="rotate-right" title="顺时针旋转 90°">↻ 右旋</button>
          <button type="button" class="ie-btn" data-op="flip-h" title="左右水平翻转">⇄ 水平翻转</button>
          <button type="button" class="ie-btn" data-op="flip-v" title="上下垂直翻转">⇅ 垂直翻转</button>
        </div>

        <div class="ie-group" aria-label="颜色">
          ${COLORS.map(
            (c, idx) =>
              `<button type="button" class="ie-color-dot${idx === 0 ? ' active' : ''}" data-color="${c.hex}" title="${c.name}" style="background:${c.hex};"></button>`
          ).join('')}
        </div>

        <div class="ie-group" aria-label="线条粗细">
          <button type="button" class="ie-btn" data-size="2">细</button>
          <button type="button" class="ie-btn active" data-size="4">中</button>
          <button type="button" class="ie-btn" data-size="8">粗</button>
        </div>

        <div class="ie-group" aria-label="历史操作">
          <button type="button" class="ie-btn" id="ie-undo-btn" disabled title="撤销 (Ctrl+Z)">↶ 撤销</button>
          <button type="button" class="ie-btn" id="ie-redo-btn" disabled title="重做 (Ctrl+Y)">↷ 重做</button>
          <button type="button" class="ie-btn" id="ie-reset-btn" title="恢复最初截取的原图">还原原图</button>
        </div>
      </div>

      <div class="ie-stage" id="ie-stage">
        <div class="ie-canvas-wrap" id="ie-canvas-wrap">
          <canvas class="ie-canvas" id="ie-canvas"></canvas>
          <div class="ie-text-box" id="ie-text-box">
            <input type="text" class="ie-text-input" id="ie-text-input" placeholder="输入标注文字，回车确认…" />
            <button type="button" class="ie-btn ie-btn-primary" id="ie-text-ok">贴上</button>
          </div>
        </div>
        <div class="ie-crop-bar" id="ie-crop-bar">
          <span id="ie-crop-info">选区：0 × 0</span>
          <button type="button" class="ie-btn ie-btn-primary" id="ie-crop-apply">应用裁剪</button>
          <button type="button" class="ie-btn" id="ie-crop-cancel">取消选区</button>
        </div>
      </div>

      <div class="ie-footer">
        <span class="ie-hint" id="ie-hint">拖拽画面添加箭头标注 · Ctrl+Z 撤销 · 裁剪后点「应用裁剪」生效</span>
        <div class="ie-footer-actions">
          <button type="button" class="ie-btn" id="ie-cancel-btn">取消</button>
          <button type="button" class="ie-btn ie-btn-primary" id="ie-save-btn">保存替换笔记截图</button>
        </div>
      </div>
    </div>
  `;

  shadow.appendChild(backdrop);
  const saveBtnEl = shadow.getElementById('ie-save-btn');
  if (saveBtnEl && options.saveLabel?.trim()) {
    saveBtnEl.textContent = options.saveLabel.trim();
  }
  getEditorMountParent().appendChild(host);
  const syncEditorMount = () => {
    const targetParent = getEditorMountParent();
    if (host.parentNode !== targetParent) {
      targetParent.appendChild(host);
    }
  };
  document.addEventListener('fullscreenchange', syncEditorMount);
  shadow.querySelector<HTMLElement>('#ie-close-btn')?.focus();

  const canvas = shadow.getElementById('ie-canvas') as HTMLCanvasElement;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    document.removeEventListener('fullscreenchange', syncEditorMount);
    host.remove();
    return;
  }

  const sizeTag = shadow.getElementById('ie-size-tag') as HTMLElement;
  const undoBtn = shadow.getElementById('ie-undo-btn') as HTMLButtonElement;
  const redoBtn = shadow.getElementById('ie-redo-btn') as HTMLButtonElement;
  const cropBar = shadow.getElementById('ie-crop-bar') as HTMLElement;
  const cropInfo = shadow.getElementById('ie-crop-info') as HTMLElement;
  const textBox = shadow.getElementById('ie-text-box') as HTMLElement;
  const textInput = shadow.getElementById('ie-text-input') as HTMLInputElement;
  const hintEl = shadow.getElementById('ie-hint') as HTMLElement;

  // 工作画布（存储已提交像素）
  const baseCanvas = document.createElement('canvas');
  const baseCtx = baseCanvas.getContext('2d', { willReadFrequently: true })!;

  const historyStack: HTMLCanvasElement[] = [];
  let historyIndex = -1;

  let activeTool: ImageEditorTool = 'arrow';
  let activeColor = COLORS[0].hex;
  let strokeSize = 4;

  let isDrawing = false;
  let startPt = { x: 0, y: 0 };
  let lastPt = { x: 0, y: 0 };
  let penPoints: Array<{ x: number; y: number }> = [];
  let pendingCrop: Rect | null = null;
  let pendingTextPt: { x: number; y: number } | null = null;

  const cloneCanvas = (src: HTMLCanvasElement): HTMLCanvasElement => {
    const copy = document.createElement('canvas');
    copy.width = src.width;
    copy.height = src.height;
    copy.getContext('2d')!.drawImage(src, 0, 0);
    return copy;
  };

  const syncHistoryButtons = () => {
    undoBtn.disabled = historyIndex <= 0;
    redoBtn.disabled = historyIndex >= historyStack.length - 1;
    sizeTag.textContent = `${baseCanvas.width} × ${baseCanvas.height}`;
  };

  const renderDisplay = (overlayDraw?: (c: CanvasRenderingContext2D) => void) => {
    if (canvas.width !== baseCanvas.width || canvas.height !== baseCanvas.height) {
      canvas.width = baseCanvas.width;
      canvas.height = baseCanvas.height;
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(baseCanvas, 0, 0);
    if (overlayDraw) {
      overlayDraw(ctx);
    } else if (pendingCrop) {
      drawCropOverlay(ctx, pendingCrop);
    }
  };

  const drawCropOverlay = (c: CanvasRenderingContext2D, rect: Rect) => {
    c.save();
    c.fillStyle = 'rgba(0, 0, 0, 0.52)';
    c.fillRect(0, 0, canvas.width, canvas.height);
    c.clearRect(rect.x, rect.y, rect.w, rect.h);
    c.drawImage(baseCanvas, rect.x, rect.y, rect.w, rect.h, rect.x, rect.y, rect.w, rect.h);

    c.strokeStyle = '#fb7299';
    c.lineWidth = Math.max(2, Math.round(canvas.width / 320));
    c.setLineDash([6, 4]);
    c.strokeRect(rect.x, rect.y, rect.w, rect.h);
    c.restore();
  };

  const pushSnapshot = () => {
    if (historyIndex < historyStack.length - 1) {
      historyStack.splice(historyIndex + 1);
    }
    historyStack.push(cloneCanvas(baseCanvas));
    if (historyStack.length > 25) {
      historyStack.shift();
    }
    historyIndex = historyStack.length - 1;
    syncHistoryButtons();
  };

  const restoreFromIndex = (idx: number) => {
    if (idx < 0 || idx >= historyStack.length) return;
    historyIndex = idx;
    const snap = historyStack[idx];
    baseCanvas.width = snap.width;
    baseCanvas.height = snap.height;
    baseCtx.clearRect(0, 0, snap.width, snap.height);
    baseCtx.drawImage(snap, 0, 0);
    clearPendingCrop();
    hideTextBox();
    renderDisplay();
    syncHistoryButtons();
  };

  const clearPendingCrop = () => {
    pendingCrop = null;
    cropBar.classList.remove('visible');
    renderDisplay();
  };

  const hideTextBox = () => {
    pendingTextPt = null;
    textBox.classList.remove('visible');
    textInput.value = '';
  };

  const normalizeRect = (x1: number, y1: number, x2: number, y2: number): Rect => ({
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    w: Math.abs(x2 - x1),
    h: Math.abs(y2 - y1)
  });

  const getCanvasPoint = (e: PointerEvent): { x: number; y: number } => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    return {
      x: Math.max(0, Math.min(canvas.width, (e.clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(canvas.height, (e.clientY - rect.top) * scaleY))
    };
  };

  const applyTransform = (op: 'rotate-left' | 'rotate-right' | 'flip-h' | 'flip-v') => {
    clearPendingCrop();
    hideTextBox();
    const src = cloneCanvas(baseCanvas);
    if (op === 'rotate-left' || op === 'rotate-right') {
      baseCanvas.width = src.height;
      baseCanvas.height = src.width;
      baseCtx.save();
      if (op === 'rotate-right') {
        baseCtx.translate(baseCanvas.width, 0);
        baseCtx.rotate(Math.PI / 2);
      } else {
        baseCtx.translate(0, baseCanvas.height);
        baseCtx.rotate(-Math.PI / 2);
      }
      baseCtx.drawImage(src, 0, 0);
      baseCtx.restore();
    } else {
      baseCtx.save();
      baseCtx.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
      if (op === 'flip-h') {
        baseCtx.translate(baseCanvas.width, 0);
        baseCtx.scale(-1, 1);
      } else {
        baseCtx.translate(0, baseCanvas.height);
        baseCtx.scale(1, -1);
      }
      baseCtx.drawImage(src, 0, 0);
      baseCtx.restore();
    }
    pushSnapshot();
    renderDisplay();
  };

  const applyPendingCrop = () => {
    if (!pendingCrop || pendingCrop.w < 12 || pendingCrop.h < 12) {
      clearPendingCrop();
      return;
    }
    const { x, y, w, h } = pendingCrop;
    const rx = Math.round(x);
    const ry = Math.round(y);
    const rw = Math.max(12, Math.round(w));
    const rh = Math.max(12, Math.round(h));
    const cropped = document.createElement('canvas');
    cropped.width = rw;
    cropped.height = rh;
    cropped.getContext('2d')!.drawImage(baseCanvas, rx, ry, rw, rh, 0, 0, rw, rh);

    baseCanvas.width = rw;
    baseCanvas.height = rh;
    baseCtx.clearRect(0, 0, rw, rh);
    baseCtx.drawImage(cropped, 0, 0);
    pendingCrop = null;
    cropBar.classList.remove('visible');
    pushSnapshot();
    renderDisplay();
  };

  const commitTextAnnotation = () => {
    if (!pendingTextPt) return;
    const text = textInput.value.trim();
    if (!text) {
      hideTextBox();
      return;
    }
    const fontSize = Math.max(18, Math.round((canvas.width / 36) * (strokeSize / 4)));
    baseCtx.save();
    baseCtx.font = `700 ${fontSize}px 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif`;
    baseCtx.textBaseline = 'top';
    baseCtx.lineWidth = Math.max(3, Math.round(fontSize / 7));
    baseCtx.strokeStyle = activeColor === '#111827' ? '#ffffff' : 'rgba(0, 0, 0, 0.72)';
    baseCtx.lineJoin = 'round';
    baseCtx.strokeText(text, pendingTextPt.x, pendingTextPt.y);
    baseCtx.fillStyle = activeColor;
    baseCtx.fillText(text, pendingTextPt.x, pendingTextPt.y);
    baseCtx.restore();

    hideTextBox();
    pushSnapshot();
    renderDisplay();
  };

  const drawStrokePath = (
    c: CanvasRenderingContext2D,
    pts: Array<{ x: number; y: number }>,
    isHighlighter: boolean
  ) => {
    if (pts.length === 0) return;
    c.save();
    c.strokeStyle = activeColor;
    c.lineWidth = isHighlighter ? strokeSize * 4.5 : strokeSize;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    if (isHighlighter) {
      c.globalAlpha = 0.36;
    }
    c.beginPath();
    c.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) {
      c.lineTo(pts[i].x, pts[i].y);
    }
    if (pts.length === 1) {
      c.lineTo(pts[0].x + 0.5, pts[0].y + 0.5);
    }
    c.stroke();
    c.restore();
  };

  const TOOL_HINTS: Record<ImageEditorTool, string> = {
    arrow: '拖拽画面绘制箭头标记重点 · Ctrl+Z 撤销',
    rect: '拖拽画面绘制矩形标注框 · Ctrl+Z 撤销',
    ellipse: '拖拽画面绘制圆圈/椭圆高亮 · Ctrl+Z 撤销',
    pen: '按住左键自由手绘涂鸦标注 · Ctrl+Z 撤销',
    highlight: '按住左键绘制半透明荧光笔高亮 · Ctrl+Z 撤销',
    text: '点击画面任意位置输入标注文字，回车即可贴上',
    mosaic: '拖拽框选需要打码的区域，自动生成马赛克遮挡隐私或水印',
    crop: '拖拽框选保留区域，点击下方「应用裁剪」或按回车生效'
  };

  const getFocusable = (): HTMLElement[] => {
    const nodes = Array.from(
      shadow.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    );
    return nodes.filter((el) => el.getClientRects().length > 0);
  };

  const cleanup = () => {
    window.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('fullscreenchange', syncEditorMount);
    host.remove();
    if (previousDeepActive && previousDeepActive.isConnected) {
      try {
        previousDeepActive.focus();
      } catch {
        // 忽略焦点归还异常
      }
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Tab') {
      // 焦点圈定在弹窗内，避免 Tab 逃逸到背后的 B 站页面
      const list = getFocusable();
      if (list.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        const active = shadow.activeElement as HTMLElement | null;
        const idx = active ? list.indexOf(active) : -1;
        let nextIdx: number;
        if (e.shiftKey) {
          nextIdx = idx <= 0 ? list.length - 1 : idx - 1;
        } else {
          nextIdx = idx < 0 || idx === list.length - 1 ? 0 : idx + 1;
        }
        list[nextIdx]?.focus();
      }
      return;
    }
    if (textBox.classList.contains('visible')) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        hideTextBox();
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) {
        restoreFromIndex(historyIndex + 1);
      } else {
        restoreFromIndex(historyIndex - 1);
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      e.stopPropagation();
      restoreFromIndex(historyIndex + 1);
      return;
    }
    if (e.key === 'Enter' && pendingCrop) {
      e.preventDefault();
      e.stopPropagation();
      applyPendingCrop();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (pendingCrop) {
        clearPendingCrop();
      } else {
        cleanup();
      }
    }
  };
  window.addEventListener('keydown', onKeyDown, true);

  // 绑定工具栏事件
  shadow.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTool = btn.dataset.tool as ImageEditorTool;
      shadow.querySelectorAll('[data-tool]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      if (activeTool !== 'crop') clearPendingCrop();
      if (activeTool !== 'text') hideTextBox();
      hintEl.textContent = TOOL_HINTS[activeTool];
    });
  });

  shadow.querySelectorAll<HTMLButtonElement>('[data-op]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyTransform(btn.dataset.op as 'rotate-left' | 'rotate-right' | 'flip-h' | 'flip-v');
    });
  });

  shadow.querySelectorAll<HTMLButtonElement>('[data-color]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeColor = btn.dataset.color || COLORS[0].hex;
      shadow.querySelectorAll('[data-color]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
    });
  });

  shadow.querySelectorAll<HTMLButtonElement>('[data-size]').forEach((btn) => {
    btn.addEventListener('click', () => {
      strokeSize = Number(btn.dataset.size) || 4;
      shadow.querySelectorAll('[data-size]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
    });
  });

  undoBtn.addEventListener('click', () => restoreFromIndex(historyIndex - 1));
  redoBtn.addEventListener('click', () => restoreFromIndex(historyIndex + 1));

  shadow.getElementById('ie-reset-btn')?.addEventListener('click', async () => {
    try {
      const orig = await loadImage(options.originalDataUrl || options.dataUrl);
      baseCanvas.width = orig.naturalWidth || orig.width;
      baseCanvas.height = orig.naturalHeight || orig.height;
      baseCtx.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
      baseCtx.drawImage(orig, 0, 0);
      clearPendingCrop();
      hideTextBox();
      pushSnapshot();
      renderDisplay();
    } catch {
      // 忽略
    }
  });

  shadow.getElementById('ie-crop-apply')?.addEventListener('click', applyPendingCrop);
  shadow.getElementById('ie-crop-cancel')?.addEventListener('click', clearPendingCrop);
  shadow.getElementById('ie-text-ok')?.addEventListener('click', commitTextAnnotation);
  textInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitTextAnnotation();
    }
    if (e.key !== 'Escape') {
      e.stopPropagation();
    }
  });
  textInput.addEventListener('keyup', (e) => e.stopPropagation());
  textInput.addEventListener('keypress', (e) => e.stopPropagation());

  shadow.getElementById('ie-close-btn')?.addEventListener('click', cleanup);
  shadow.getElementById('ie-cancel-btn')?.addEventListener('click', cleanup);
  shadow.getElementById('ie-save-btn')?.addEventListener('click', () => {
    if (pendingCrop) applyPendingCrop();
    if (pendingTextPt && textInput.value.trim()) commitTextAnnotation();
    const outUrl = baseCanvas.toDataURL('image/jpeg', 0.88);
    cleanup();
    options.onSave(outUrl);
  });

  // 画布交互绘制
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const pt = getCanvasPoint(e);

    if (activeTool === 'text') {
      if (pendingTextPt && textInput.value.trim()) {
        commitTextAnnotation();
      }
      const rect = canvas.getBoundingClientRect();
      const relX = Math.max(6, Math.min(Math.max(6, rect.width - 230), e.clientX - rect.left));
      const relY = Math.max(6, Math.min(Math.max(6, rect.height - 40), e.clientY - rect.top));
      pendingTextPt = pt;
      textBox.style.left = `${relX}px`;
      textBox.style.top = `${relY}px`;
      textBox.classList.add('visible');
      textInput.value = '';
      window.setTimeout(() => textInput.focus(), 10);
      return;
    }

    isDrawing = true;
    startPt = pt;
    lastPt = pt;
    penPoints = [pt];
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // 忽略
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!isDrawing) return;
    const pt = getCanvasPoint(e);
    lastPt = pt;

    if (activeTool === 'pen' || activeTool === 'highlight') {
      penPoints.push(pt);
      renderDisplay((c) => drawStrokePath(c, penPoints, activeTool === 'highlight'));
      return;
    }

    if (activeTool === 'arrow') {
      renderDisplay((c) =>
        drawArrow(c, startPt.x, startPt.y, pt.x, pt.y, Math.max(2, strokeSize), activeColor)
      );
      return;
    }

    if (activeTool === 'rect') {
      const r = normalizeRect(startPt.x, startPt.y, pt.x, pt.y);
      renderDisplay((c) => {
        c.save();
        c.strokeStyle = activeColor;
        c.lineWidth = strokeSize;
        c.strokeRect(r.x, r.y, r.w, r.h);
        c.restore();
      });
      return;
    }

    if (activeTool === 'ellipse') {
      const r = normalizeRect(startPt.x, startPt.y, pt.x, pt.y);
      renderDisplay((c) => {
        c.save();
        c.strokeStyle = activeColor;
        c.lineWidth = strokeSize;
        c.beginPath();
        c.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
        c.stroke();
        c.restore();
      });
      return;
    }

    if (activeTool === 'mosaic') {
      const r = normalizeRect(startPt.x, startPt.y, pt.x, pt.y);
      renderDisplay((c) => {
        c.save();
        c.strokeStyle = '#fb7299';
        c.lineWidth = 2;
        c.setLineDash([5, 4]);
        c.strokeRect(r.x, r.y, r.w, r.h);
        c.restore();
      });
      return;
    }

    if (activeTool === 'crop') {
      const r = normalizeRect(startPt.x, startPt.y, pt.x, pt.y);
      pendingCrop = r;
      cropInfo.textContent = `选区：${Math.round(r.w)} × ${Math.round(r.h)}`;
      cropBar.classList.add('visible');
      renderDisplay((c) => drawCropOverlay(c, r));
    }
  });

  const finishDraw = (e: PointerEvent) => {
    if (!isDrawing) return;
    isDrawing = false;
    try {
      if (canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId);
      }
    } catch {
      // 忽略
    }

    const pt = lastPt;

    if (activeTool === 'crop') {
      if (!pendingCrop || pendingCrop.w < 12 || pendingCrop.h < 12) {
        clearPendingCrop();
      }
      return;
    }

    if (activeTool === 'pen' || activeTool === 'highlight') {
      drawStrokePath(baseCtx, penPoints, activeTool === 'highlight');
      pushSnapshot();
      renderDisplay();
      return;
    }

    const dist = Math.hypot(pt.x - startPt.x, pt.y - startPt.y);
    if (dist < 4) {
      renderDisplay();
      return;
    }

    if (activeTool === 'arrow') {
      drawArrow(baseCtx, startPt.x, startPt.y, pt.x, pt.y, Math.max(2, strokeSize), activeColor);
    } else if (activeTool === 'rect') {
      const r = normalizeRect(startPt.x, startPt.y, pt.x, pt.y);
      baseCtx.save();
      baseCtx.strokeStyle = activeColor;
      baseCtx.lineWidth = strokeSize;
      baseCtx.strokeRect(r.x, r.y, r.w, r.h);
      baseCtx.restore();
    } else if (activeTool === 'ellipse') {
      const r = normalizeRect(startPt.x, startPt.y, pt.x, pt.y);
      baseCtx.save();
      baseCtx.strokeStyle = activeColor;
      baseCtx.lineWidth = strokeSize;
      baseCtx.beginPath();
      baseCtx.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
      baseCtx.stroke();
      baseCtx.restore();
    } else if (activeTool === 'mosaic') {
      const r = normalizeRect(startPt.x, startPt.y, pt.x, pt.y);
      const blockSize = Math.max(8, Math.round((canvas.width / 75) * (strokeSize / 4)));
      applyMosaicRect(baseCtx, baseCanvas.width, baseCanvas.height, r, blockSize);
    }

    pushSnapshot();
    renderDisplay();
  };

  canvas.addEventListener('pointerup', finishDraw);
  canvas.addEventListener('pointercancel', finishDraw);

  // 初始化图片
  try {
    const img = await loadImage(options.dataUrl);
    baseCanvas.width = img.naturalWidth || img.width;
    baseCanvas.height = img.naturalHeight || img.height;
    baseCtx.drawImage(img, 0, 0);
    pushSnapshot();
    renderDisplay();
  } catch {
    cleanup();
  }
}
