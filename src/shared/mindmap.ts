import { escapeHtml } from './markdown';
import { scanMarkdownLines } from './markdown-fences';
import { formatPosterMathText } from './poster';
import { formatSeconds, parseTimestampToSeconds } from './time';

export interface MindMapNode {
  id: string;
  label: string;
  fullText: string;
  depth: number;
  seconds?: number;
  timeLabel?: string;
  branchColor?: string;
  children: MindMapNode[];
}

const BRANCH_COLORS = [
  '#fb7299', // B 站粉
  '#00aeec', // B 站蓝
  '#10b981', // 翡翠绿
  '#f59e0b', // 琥珀橙
  '#8b5cf6', // 紫罗兰
  '#06b6d4'  // 青蓝
];

const MINDMAP_MAX_NODE_WIDTH = 340;

/** 节点文字宽度估算（SVG 渲染与单测共用）。按粗体/Emoji 的上界估算，宁可多留白也不让实际字形越出节点。 */
export function estimateMindMapTextWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x1f000 || (cp >= 0x2600 && cp <= 0x27bf)) {
      // Windows Segoe UI Emoji 实测约 1.37em，换平台留余量。
      width += fontSize * 1.5;
    } else if (cp > 255) {
      width += fontSize * 1.05;
    } else if (ch === ' ') {
      width += fontSize * 0.3;
    } else if (/[MWmw@#%&]/.test(ch)) {
      // Segoe UI Bold 的 W 实测 1.005em（常规体更窄），这里统一按粗体上界。
      width += fontSize * 1.05;
    } else if (/[A-Z]/.test(ch)) {
      width += fontSize * 0.8;
    } else if (/[+=~^<>]/.test(ch)) {
      width += fontSize * 0.78;
    } else if (/[.,:;'|!il]/.test(ch)) {
      width += fontSize * 0.36;
    } else {
      width += fontSize * 0.64;
    }
  }
  return width;
}

function nodeMetrics(depth: number): { fontSize: number; padX: number } {
  return depth === 0
    ? { fontSize: 14, padX: 26 }
    : depth === 1
      ? { fontSize: 13, padX: 20 }
      : { fontSize: 12, padX: 20 };
}

function badgeReservedWidth(timeLabel?: string): number {
  return timeLabel ? estimateMindMapTextWidth(timeLabel, 10.5) + 18 : 0;
}

/** 按节点可用文字宽度截断并加省略号，保证估计文字宽度 + 时间徽标 + 内边距不超过节点上限。 */
function fitNodeLabel(
  text: string,
  fontSize: number,
  badgeWidth: number,
  padX: number,
  maxWidth = MINDMAP_MAX_NODE_WIDTH
): string {
  if (estimateMindMapTextWidth(text, fontSize) + badgeWidth + padX <= maxWidth) return text;
  const chars = Array.from(text);
  while (chars.length > 0) {
    const prefix = chars.join('').trimEnd();
    const candidate = `${prefix}…`;
    if (estimateMindMapTextWidth(candidate, fontSize) + badgeWidth + padX <= maxWidth) {
      return candidate;
    }
    chars.pop();
  }
  return '';
}

function cleanNodeRawText(
  raw: string,
  depth: number
): { label: string; fullText: string; seconds?: number; timeLabel?: string } {
  // 完整匹配单个时间戳或时间范围（如 [00:00-03:30] / [00:00 ~ 08:16] / (01:20)），避免残留 "-03:30]"
  const tsRegex =
    /(?:\[|【|\()?\s*(\d{1,3}[:：]\d{2}(?:[:：]\d{2})?)(?:\s*[-~—–至]\s*\d{1,3}[:：]\d{2}(?:[:：]\d{2})?)?\s*(?:\]|】|\))?/;
  const tsMatch = tsRegex.exec(raw);
  let seconds: number | undefined;
  let timeLabel: string | undefined;

  let text = raw;
  if (tsMatch) {
    const parsed = parseTimestampToSeconds(tsMatch[1]);
    if (parsed !== null) {
      seconds = parsed;
      timeLabel = formatSeconds(parsed);
      text = text.replace(tsMatch[0], ' ');
    }
  }

  const clean = formatPosterMathText(
    text
      .replace(/\*\*|__|`|~~/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/^[\s:：\-–—]+/, '')
      .replace(/\s+/g, ' ')
      .trim()
  );

  const fullText = clean || (timeLabel ? `节点 ${timeLabel}` : '未命名节点');
  const { fontSize, padX } = nodeMetrics(depth);
  const label = fitNodeLabel(fullText, fontSize, badgeReservedWidth(timeLabel), padX);

  return { label, fullText, seconds, timeLabel };
}

function isMindMapMetaNoise(rawItem: string): boolean {
  const stripped = rawItem
    .replace(/^(?:\[|【|\()?\s*\d{1,3}[:：]\d{2}(?:[:：]\d{2})?(?:\s*[-~—–至]\s*\d{1,3}[:：]\d{2}(?:[:：]\d{2})?)?\s*(?:\]|】|\))?\s*/, '')
    .replace(/^\*\*|\*\*$/g, '')
    .trim();
  if (!stripped) return true;
  if (/^画面参考\s*[：:]/.test(stripped)) return true;
  if (/^板书\s*\d*$/.test(stripped)) return true;
  return false;
}

/**
 * 将 AI 总结生成的 Markdown 解析为层级思维导图树结构。
 */
export function parseMarkdownToMindMapTree(rootTitle: string, markdown: string): MindMapNode {
  let idCounter = 0;
  const nextId = () => `mm-${++idCounter}`;

  const cleanRoot = formatPosterMathText((typeof rootTitle === 'string' ? rootTitle : '').trim()) || '视频总结';
  const rootMetrics = nodeMetrics(0);
  const root: MindMapNode = {
    id: nextId(),
    label: fitNodeLabel(cleanRoot, rootMetrics.fontSize, 0, rootMetrics.padX),
    fullText: cleanRoot,
    depth: 0,
    children: []
  };

  const markdownText = typeof markdown === 'string' ? markdown : '';
  const lines = markdownText.replace(/\r\n?/g, '\n').split('\n');
  const scanned = scanMarkdownLines(lines);
  let currentH2: MindMapNode | null = null;
  let currentH3: MindMapNode | null = null;
  let branchIdx = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const rawLine = lines[lineIndex];
    const trimmed = rawLine.trim();
    if (scanned[lineIndex].code || !trimmed || /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      continue;
    }

    const h2 = /^##\s+(.+)$/.exec(trimmed);
    if (h2) {
      const info = cleanNodeRawText(h2[1], 1);
      const color = BRANCH_COLORS[branchIdx % BRANCH_COLORS.length];
      branchIdx++;
      currentH2 = {
        id: nextId(),
        ...info,
        depth: 1,
        branchColor: color,
        children: []
      };
      currentH3 = null;
      root.children.push(currentH2);
      continue;
    }

    const h3 = /^#{3,6}\s+(.+)$/.exec(trimmed);
    if (h3) {
      const parent = currentH2 ?? root;
      const info = cleanNodeRawText(h3[1], parent.depth + 1);
      const color = currentH2?.branchColor ?? BRANCH_COLORS[branchIdx++ % BRANCH_COLORS.length];
      currentH3 = {
        id: nextId(),
        ...info,
        depth: parent.depth + 1,
        branchColor: color,
        children: []
      };
      parent.children.push(currentH3);
      continue;
    }

    const item = /^[-*+]\s+(.+)$/.exec(trimmed) ?? /^\d+[.)]\s+(.+)$/.exec(trimmed);
    if (item) {
      if (isMindMapMetaNoise(item[1])) continue;
      const parent = currentH3 ?? currentH2 ?? root;
      const info = cleanNodeRawText(item[1], parent.depth + 1);
      const color =
        parent.branchColor ?? BRANCH_COLORS[branchIdx++ % BRANCH_COLORS.length];
      if (parent.children.length < 18) {
        parent.children.push({
          id: nextId(),
          ...info,
          depth: parent.depth + 1,
          branchColor: color,
          children: []
        });
      }
      continue;
    }

    // 若某二级标题下只有普通段落（如「核心摘要」），取首句作为简洁子节点（跳过纯「板书1」引用头）
    if (
      currentH2 &&
      !currentH3 &&
      currentH2.children.length === 0 &&
      !trimmed.includes('|')
    ) {
      const unwrappedQuote = trimmed.replace(/^>\s*/, '').trim();
      if (isMindMapMetaNoise(unwrappedQuote)) continue;
      const info = cleanNodeRawText(unwrappedQuote, 2);
      if (info.fullText.length >= 4) {
        currentH2.children.push({
          id: nextId(),
          ...info,
          depth: 2,
          branchColor: currentH2.branchColor,
          children: []
        });
      }
    }
  }

  return root;
}

interface LayoutNode {
  node: MindMapNode;
  x: number;
  y: number;
  width: number;
  height: number;
  subtreeHeight: number;
  children: LayoutNode[];
}

function measureNode(node: MindMapNode): { width: number; height: number } {
  const { fontSize, padX } = nodeMetrics(node.depth);
  const textW = estimateMindMapTextWidth(node.label, fontSize);
  const badgeW = badgeReservedWidth(node.timeLabel);
  const width = Math.max(
    84,
    Math.min(MINDMAP_MAX_NODE_WIDTH, Math.ceil(textW + badgeW + padX))
  );
  const height = node.depth === 0 ? 38 : node.depth === 1 ? 32 : 28;
  return { width, height };
}

const GAP_X = 48;
const GAP_Y = 12;
const CANVAS_PAD = 28;

function buildLayoutTree(node: MindMapNode): LayoutNode {
  const { width, height } = measureNode(node);
  const children = node.children.map((c) => buildLayoutTree(c));

  const childrenTotalH =
    children.length > 0
      ? children.reduce((sum, c) => sum + c.subtreeHeight, 0) + GAP_Y * (children.length - 1)
      : 0;

  return {
    node,
    x: 0,
    y: 0,
    width,
    height,
    subtreeHeight: Math.max(height, childrenTotalH),
    children
  };
}

function assignCoords(layout: LayoutNode, x: number, topY: number): number {
  layout.x = x;
  layout.y = topY + (layout.subtreeHeight - layout.height) / 2;

  let maxRight = x + layout.width;
  if (layout.children.length > 0) {
    const childrenBlockH =
      layout.children.reduce((sum, c) => sum + c.subtreeHeight, 0) +
      GAP_Y * (layout.children.length - 1);
    let cursorY = topY + (layout.subtreeHeight - childrenBlockH) / 2;
    const childX = x + layout.width + GAP_X;

    for (const child of layout.children) {
      const right = assignCoords(child, childX, cursorY);
      if (right > maxRight) maxRight = right;
      cursorY += child.subtreeHeight + GAP_Y;
    }
  }

  return maxRight;
}

export interface RenderedMindMap {
  svg: string;
  width: number;
  height: number;
  nodeCount: number;
}

/**
 * 渲染完全自包含、可点击节点跳转时间戳且可直接导出为 SVG/PNG 的思维导图。
 */
export function renderMindMapSvg(root: MindMapNode, darkTheme: boolean): RenderedMindMap {
  const layout = buildLayoutTree(root);
  const maxRight = assignCoords(layout, CANVAS_PAD, CANVAS_PAD);
  const width = Math.ceil(maxRight + CANVAS_PAD);
  const height = Math.ceil(layout.subtreeHeight + CANVAS_PAD * 2);

  const bg = darkTheme ? '#171a20' : '#ffffff';
  const nodeBg = darkTheme ? '#222731' : '#f8f9fb';
  const nodeBorder = darkTheme ? '#363d4d' : '#e2e5ec';
  const textColor = darkTheme ? '#eef0f4' : '#1f2329';
  const badgeBg = darkTheme ? 'rgba(0,174,236,0.22)' : 'rgba(0,174,236,0.13)';
  const badgeColor = '#00aeec';

  const edges: string[] = [];
  const nodes: string[] = [];
  let nodeCount = 0;

  const walk = (item: LayoutNode) => {
    nodeCount++;
    const n = item.node;
    const color = n.branchColor || '#fb7299';

    // 先画到子节点的平滑贝塞尔曲线
    for (const child of item.children) {
      const x1 = item.x + item.width;
      const y1 = item.y + item.height / 2;
      const x2 = child.x;
      const y2 = child.y + child.height / 2;
      const midX = x1 + (x2 - x1) * 0.52;
      const stroke = child.node.branchColor || color;
      edges.push(
        `<path d="M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}" fill="none" stroke="${stroke}" stroke-width="${child.node.depth === 1 ? 2.2 : 1.6}" stroke-opacity="0.72"/>`
      );
    }

    const isRoot = n.depth === 0;
    const isBranch = n.depth === 1;
    const rx = isRoot ? 11 : isBranch ? 9 : 7;
    const fill = isRoot ? '#fb7299' : isBranch ? (darkTheme ? '#252a35' : '#ffffff') : nodeBg;
    const stroke = isRoot ? '#fb7299' : isBranch ? color : nodeBorder;
    const strokeWidth = isRoot || isBranch ? 1.8 : 1;
    const labelColor = isRoot ? '#ffffff' : textColor;
    const fontSize = isRoot ? 14 : isBranch ? 13 : 12;
    const fontWeight = isRoot || isBranch ? 700 : 500;

    const clickableAttrs =
      typeof n.seconds === 'number'
        ? ` class="mm-node mm-clickable" data-seconds="${n.seconds}" style="cursor:pointer;"`
        : ' class="mm-node"';

    let badgeSvg = '';
    let textX = item.x + 11;
    if (n.timeLabel) {
      const bw = Math.ceil(estimateMindMapTextWidth(n.timeLabel, 10.5) + 12);
      const bh = 18;
      const bx = item.x + 8;
      const by = item.y + (item.height - bh) / 2;
      badgeSvg = `
        <rect x="${bx}" y="${by}" width="${bw}" height="${bh}" rx="5" fill="${badgeBg}"/>
        <text x="${bx + bw / 2}" y="${by + 12.5}" text-anchor="middle" font-size="10.5" font-weight="700" font-family="ui-monospace,Consolas,monospace" fill="${badgeColor}">${escapeHtml(n.timeLabel)}</text>
      `;
      textX = bx + bw + 7;
    }

    const tipText = n.timeLabel ? `[${n.timeLabel}] ${n.fullText}（点击跳转）` : n.fullText;

    nodes.push(`
      <g${clickableAttrs}>
        <title>${escapeHtml(tipText)}</title>
        <rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"/>
        ${badgeSvg}
        <text x="${textX}" y="${item.y + item.height / 2 + fontSize * 0.35}" font-size="${fontSize}" font-weight="${fontWeight}" font-family="'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif" fill="${labelColor}">${escapeHtml(n.label)}</text>
      </g>
    `);

    for (const child of item.children) {
      walk(child);
    }
  };

  walk(layout);

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="background:${bg};display:block;">
    <g class="mm-edges">${edges.join('')}</g>
    <g class="mm-nodes">${nodes.join('')}</g>
  </svg>`;

  return { svg, width, height, nodeCount };
}
