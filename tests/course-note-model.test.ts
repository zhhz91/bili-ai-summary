import { describe, expect, it } from 'vitest';
import {
  addCourseNoteSubsection,
  buildSectionReviewCardText,
  clearCourseNoteVideoFrame,
  computeCourseNoteFrameWindows,
  courseNoteToMarkdown,
  deleteCourseNoteSection,
  ensureCourseNoteVideoFrames,
  extractReadableHistoryMarkdown,
  findActiveCourseNoteSectionIndex,
  formatCourseNoteTime,
  insertCourseNoteVideoFrameByTimestamp,
  isLegacyMarkdownClassroomNote,
  isNonTimelineAppendixSection,
  locateCourseNoteFrameSlot,
  normalizeCourseNote,
  parseCourseNoteReply,
  parseCourseNoteTimeToSeconds,
  parseTimeRangeInput,
  parseUserParagraphChildren,
  sanitizeCourseNoteImageSrc,
  serializeCourseNoteChildren,
  setCourseNoteVideoFrame,
  shouldDisplayCourseNoteSectionTime,
  stripCourseNoteEmbeddedImages,
  toggleCourseNoteSaved,
  updateCourseNoteSection
} from '../src/shared/course-note-model';

describe('课程总结数据模型（AI 模板）', () => {
  it('时间字符串转秒并规范化', () => {
    expect(parseCourseNoteTimeToSeconds('00:00')).toBe(0);
    expect(parseCourseNoteTimeToSeconds('08:16')).toBe(496);
    expect(parseCourseNoteTimeToSeconds('1:02:03')).toBe(3723);
    expect(parseCourseNoteTimeToSeconds('01:60')).toBeNull();
    expect(parseCourseNoteTimeToSeconds(123)).toBeNull();
    expect(formatCourseNoteTime(0)).toBe('00:00');
    expect(formatCourseNoteTime(496)).toBe('08:16');
    expect(formatCourseNoteTime(3723)).toBe('1:02:03');
  });

  it('解析课程总结 JSON：段落 / 板书 / 公式 / 时间跳转 / 画面标注', () => {
    const reply = JSON.stringify({
      title: '映射的概念',
      isSaved: true,
      savedAt: '2099-01-01',
      sections: [
        {
          title: '01｜映射的定义',
          time: { start: '00:00', end: '08:16' },
          level: 1,
          blocks: [
            {
              type: 'paragraph',
              children: [
                { type: 'text', text: '映射的定义：', bold: true },
                { type: 'inline_math', latex: 'f:X\\to Y' },
                { type: 'time', text: '02:38', seconds: 158 }
              ]
            },
            {
              type: 'board',
              id: 'b1',
              label: '板书 1',
              lineAligns: ['center'],
              lines: [[{ type: 'display_math', latex: '\\frac{a}{b}' }]]
            },
            {
              type: 'video_frame',
              src: 'https://i0.hdslb.com/bfs/archive/demo.jpg',
              timestampMs: 83000,
              annotations: [{ id: '1', x: 1, y: 2, w: 10, h: 15 }]
            }
          ]
        }
      ]
    });
    const parsed = parseCourseNoteReply('```json\n' + reply + '\n```', { bvid: 'BV1', cid: 9 });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.note.title).toBe('映射的概念');
    expect(parsed.note.bvid).toBe('BV1');
    // 不采信模型伪造的 isSaved / savedAt
    expect(parsed.note.isSaved).toBeUndefined();
    expect(parsed.note.savedAt).toBeUndefined();
    expect(parsed.note.sections[0].time?.startSeconds).toBe(0);
    expect(parsed.note.sections[0].time?.endSeconds).toBe(496);
    expect(parsed.note.sections[0].blocks.map((b) => b.type)).toEqual(['paragraph', 'board', 'video_frame']);
    const frame = parsed.note.sections[0].blocks[2];
    if (frame.type === 'video_frame') {
      expect(frame.src).toBe('https://i0.hdslb.com/bfs/archive/demo.jpg');
    }
  });

  it('video_frame.src 严格白名单：放行安全位图 data URI 与 B 站 HTTPS 图床，拦截第三方/明文/SVG', () => {
    expect(sanitizeCourseNoteImageSrc('https://i0.hdslb.com/bfs/archive/a.png')).toBe(
      'https://i0.hdslb.com/bfs/archive/a.png'
    );
    expect(sanitizeCourseNoteImageSrc('data:image/png;base64,iVBORw0KGgo=')).toBe(
      'data:image/png;base64,iVBORw0KGgo='
    );
    // 拒绝第三方外链跟踪图片、http 明文、javascript:、SVG data URI
    expect(sanitizeCourseNoteImageSrc('https://evil.example.com/track.png')).toBeUndefined();
    expect(sanitizeCourseNoteImageSrc('http://i0.hdslb.com/bfs/archive/a.png')).toBeUndefined();
    expect(sanitizeCourseNoteImageSrc('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeCourseNoteImageSrc('data:image/svg+xml;base64,PHN2Zz4=')).toBeUndefined();

    const note = normalizeCourseNote({
      title: '安全校验',
      sections: [
        {
          title: 'S1',
          blocks: [
            { type: 'video_frame', src: 'https://tracker.evil.org/pixel.gif', timestampMs: 5000 }
          ]
        }
      ]
    })!;
    const frame = note.sections[0].blocks[0];
    if (frame.type === 'video_frame') {
      expect(frame.src).toBeUndefined();
    }
  });

  it('容错：缺省 type 按 paragraph，字符串行按文本，默认补齐 level / title / label', () => {
    const note = normalizeCourseNote({
      sections: [
        {
          title: '',
          blocks: [
            { children: [{ type: 'text', text: '第一段' }] },
            { type: 'board', lines: ['一行纯文本'] },
            '无效块'
          ]
        }
      ]
    });
    expect(note).not.toBeNull();
    expect(note!.sections[0].title).toBe('第 1 节');
    expect(note!.sections[0].level).toBe(1);
    expect(note!.sections[0].blocks[0].type).toBe('paragraph');
    const board = note!.sections[0].blocks[1];
    if (board.type === 'board') {
      expect(board.label).toBe('板书');
      expect(board.lines[0][0].type).toBe('text');
    }
  });

  it('拒绝非 JSON、空 sections、截断 JSON 和倒置时间段', () => {
    expect(parseCourseNoteReply('只是普通文字，不是 JSON')).toEqual({ ok: false, reason: 'not-json' });
    expect(parseCourseNoteReply('{"title":"截断了","sections":[{"title":"S1"')).toEqual({
      ok: false,
      reason: 'not-json'
    });
    expect(parseCourseNoteReply('{"sections": []}')).toEqual({ ok: false, reason: 'invalid-format' });
    expect(normalizeCourseNote({ sections: [{ title: 'x', time: { start: '08:00', end: '01:00' } }] })).not.toBeNull();
    expect(normalizeCourseNote({ sections: [{ title: 'x', time: { start: '08:00', end: '01:00' } }] })!.sections[0].time).toBeUndefined();
    expect(normalizeCourseNote(null)).toBeNull();
    expect(normalizeCourseNote({ sections: 'no' })).toBeNull();
  });

  it('time child 的 seconds 可以被 text 推导，且非法值被丢弃', () => {
    const note = normalizeCourseNote({
      sections: [
        {
          blocks: [
            { children: [{ type: 'time', text: '01:23' }, { type: 'time', text: 'bad' }] }
          ]
        }
      ]
    })!;
    const para = note.sections[0].blocks[0];
    if (para.type === 'paragraph') {
      expect(para.children).toEqual([{ type: 'time', text: '01:23', seconds: 83 }]);
    }
  });

  it('解析器优先从围栏提取，即便前后说明里带有花括号也不截错', () => {
    const text =
      '说明 {仅供参考}：\n```json\n{"title":"T","sections":[{"title":"S","blocks":[{"children":[{"type":"text","text":"x"}]}]}]}\n```\n结束 {done}';
    const parsed = parseCourseNoteReply(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.note.sections[0].blocks.length).toBe(1);
  });

  it('区分旧版纯 Markdown 课堂历史与损坏/截断 JSON', () => {
    expect(isLegacyMarkdownClassroomNote('# 课堂笔记：导数\n\n## 本课导览\n- 要点')).toBe(true);
    expect(isLegacyMarkdownClassroomNote('{"title":"半截JSON"')).toBe(false);
    expect(isLegacyMarkdownClassroomNote('```json\n{"title":"半截"')).toBe(false);
    expect(isLegacyMarkdownClassroomNote('普通纯文本无标题')).toBe(false);
  });

  it('courseNoteToMarkdown 能无损转换标题、时间戳、公式与板书供导图/导出/追问复用', () => {
    const note = normalizeCourseNote({
      title: '导数与边际分析',
      sections: [
        {
          title: '01｜边际成本定义',
          time: { start: '00:12', end: '01:25' },
          level: 1,
          blocks: [
            {
              type: 'paragraph',
              children: [
                { type: 'text', text: '边际成本', bold: true },
                { type: 'text', text: '是总成本的导数 ' },
                { type: 'inline_math', latex: "MC=C'(Q)" },
                { type: 'time', text: '00:58', seconds: 58 }
              ]
            },
            {
              type: 'board',
              id: 'b1',
              label: '板书 1',
              lines: [[{ type: 'display_math', latex: 'MC = 2Q + 10' }]]
            }
          ]
        },
        {
          title: '子节：二阶条件',
          level: 2,
          blocks: [{ type: 'paragraph', children: [{ type: 'text', text: '二阶导数小于零。' }] }]
        }
      ]
    })!;

    const md = courseNoteToMarkdown(note);
    expect(md).toContain('# 导数与边际分析');
    expect(md).toContain('## 01｜边际成本定义 [00:12-01:25]');
    expect(md).toContain("**边际成本**是总成本的导数 $MC=C'(Q)$[00:58]");
    expect(md).toContain('> **板书 1**');
    expect(md).toContain('> $$MC = 2Q + 10$$');
    expect(md).toContain('### 子节：二阶条件');
  });

  it('preserveLocalMeta 安全分流：AI 原始回复剥离收藏态，本地持久化历史完整保留', () => {
    const raw = JSON.stringify({
      title: '本地收藏测试',
      isSaved: true,
      savedAt: '2026-12-20 15:20',
      sections: [
        {
          title: '01｜基础定义',
          level: 1,
          addedToReviewCards: true,
          blocks: [{ type: 'paragraph', children: [{ type: 'text', text: '要点' }] }]
        }
      ]
    });

    const fromAi = parseCourseNoteReply(raw, { bvid: 'BV1' });
    expect(fromAi.ok).toBe(true);
    if (fromAi.ok) {
      expect(fromAi.note.isSaved).toBeUndefined();
      expect(fromAi.note.savedAt).toBeUndefined();
      expect(fromAi.note.sections[0].addedToReviewCards).toBeUndefined();
    }

    const fromLocal = parseCourseNoteReply(raw, { bvid: 'BV1' }, { preserveLocalMeta: true });
    expect(fromLocal.ok).toBe(true);
    if (fromLocal.ok) {
      expect(fromLocal.note.isSaved).toBe(true);
      expect(fromLocal.note.savedAt).toBe('2026-12-20 15:20');
      expect(fromLocal.note.sections[0].addedToReviewCards).toBe(true);
    }
  });

  it('章节增删改、重命名、时间范围解析、子章节创建与至少保留 1 节保护', () => {
    const base = normalizeCourseNote({
      title: '微积分',
      sections: [
        {
          title: '第一章',
          time: { start: '00:00', end: '02:00' },
          level: 1,
          blocks: [{ type: 'paragraph', children: [{ type: 'text', text: '定义' }] }]
        }
      ]
    })!;

    // 仅剩 1 节时禁止删除
    expect(deleteCourseNoteSection(base, 0)).toBeNull();

    // 新增二级子章节
    const added = addCourseNoteSubsection(base, 0);
    expect(added).not.toBeNull();
    expect(added!.insertedIndex).toBe(1);
    expect(added!.note.sections).toHaveLength(2);
    expect(added!.note.sections[1]).toEqual({ title: '新建子章节', level: 2, blocks: [] });

    // 编辑标题、时间范围与追加带加粗/公式/时间点的手动笔记
    const edited = updateCourseNoteSection(added!.note, 1, {
      title: '例题拆解',
      level: 2,
      timeText: '02:00 ~ 03:15',
      appendParagraphText: '牢记 **链式法则** $dy/dx$ [02:30]'
    });
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    expect(edited.note.sections[1].title).toBe('例题拆解');
    expect(edited.note.sections[1].time).toEqual({
      start: '02:00',
      end: '03:15',
      startSeconds: 120,
      endSeconds: 195
    });
    expect(edited.note.sections[1].blocks).toHaveLength(1);
    expect(parseUserParagraphChildren('**重点** $x^2$ [01:05]')).toEqual([
      { type: 'text', text: '重点', bold: true },
      { type: 'text', text: ' ' },
      { type: 'inline_math', latex: 'x^2' },
      { type: 'text', text: ' ' },
      { type: 'time', text: '01:05', seconds: 65 }
    ]);
    expect(parseUserParagraphChildren('条件 **$MR=MC$**')).toEqual([
      { type: 'text', text: '条件 ' },
      { type: 'inline_math', latex: 'MR=MC' }
    ]);

    // 倒置时间范围与空标题被拦截
    expect(updateCourseNoteSection(edited.note, 1, { title: '   ' }).ok).toBe(false);
    expect(updateCourseNoteSection(edited.note, 1, { timeText: '05:00-01:00' }).ok).toBe(false);
    expect(parseTimeRangeInput('bad')).toBeNull();

    // 删除新增子章节恢复为 1 节
    const deleted = deleteCourseNoteSection(edited.note, 1);
    expect(deleted?.sections).toHaveLength(1);
  });

  it('真实视频截帧填入、安全校验、移除、本地收藏切换与复习卡摘要提取', () => {
    const base = normalizeCourseNote({
      title: '线性代数',
      sections: [
        {
          title: '特征值',
          time: { start: '00:10', end: '01:40' },
          level: 1,
          blocks: [
            {
              type: 'video_frame',
              alt: '推导截帧',
              timestampMs: 45000,
              annotations: [{ id: 'b1', x: 10, y: 10, w: 30, h: 20 }]
            },
            {
              type: 'paragraph',
              children: [{ type: 'text', text: '特征方程满足 ' }, { type: 'inline_math', latex: '|A-\\lambda I|=0' }]
            }
          ]
        }
      ]
    })!;

    const sampleJpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==';
    // 填入已有占位块（保留标注框）
    const filled = setCourseNoteVideoFrame(base, 0, 0, { src: sampleJpeg, timestampMs: 46000 });
    expect(filled.ok).toBe(true);
    if (!filled.ok) return;
    const frameBlock = filled.note.sections[0].blocks[0];
    expect(frameBlock.type === 'video_frame' && frameBlock.src).toBe(sampleJpeg);
    expect(frameBlock.type === 'video_frame' && frameBlock.annotations).toHaveLength(1);

    // 拒绝不安全外链
    expect(setCourseNoteVideoFrame(base, 0, 0, { src: 'https://evil.test/x.png' }).ok).toBe(false);

    // 导出 .md 开启 includeFrameImages 时内嵌图片，默认关闭不带 base64
    expect(courseNoteToMarkdown(filled.note)).not.toContain('data:image/jpeg');
    expect(courseNoteToMarkdown(filled.note, { includeFrameImages: true })).toContain(
      `![推导截帧](${sampleJpeg})`
    );

    // 清除带标注框的截帧画面：仅清空 src、保留占位块和标注框
    const cleared = clearCourseNoteVideoFrame(filled.note, 0, 0)!;
    expect(cleared.sections[0].blocks[0].type).toBe('video_frame');
    if (cleared.sections[0].blocks[0].type === 'video_frame') {
      expect(cleared.sections[0].blocks[0].src).toBeUndefined();
      expect(cleared.sections[0].blocks[0].annotations).toHaveLength(1);
    }

    // 新增无标注截帧块后再清除则直接移除整个块
    const inserted = setCourseNoteVideoFrame(cleared, 0, null, { src: sampleJpeg, alt: '补充画面', timestampMs: 50000 });
    expect(inserted.ok).toBe(true);
    if (!inserted.ok) return;
    expect(inserted.note.sections[0].blocks).toHaveLength(3);
    const removed = clearCourseNoteVideoFrame(inserted.note, 0, 2)!;
    expect(removed.sections[0].blocks).toHaveLength(2);

    // 本地收藏切换与复习卡摘要提取
    const saved = toggleCourseNoteSaved(base, new Date(2026, 11, 20, 15, 30));
    expect(saved.isSaved).toBe(true);
    expect(saved.savedAt).toBe('2026-12-20 15:30');
    const unsaved = toggleCourseNoteSaved(saved);
    expect(unsaved.isSaved).toBeUndefined();
    expect(unsaved.savedAt).toBeUndefined();

    const reviewText = buildSectionReviewCardText(base.sections[0]);
    expect(reviewText).toContain('特征值');
    expect(reviewText).toContain('|A-\\lambda I|=0');
  });

  it('ensureCourseNoteVideoFrames 自动为缺失视频画面的教学章节补齐最优板书时刻槽位，跳过附录章节', () => {
    const note = normalizeCourseNote({
      title: '微分在近似计算中的应用',
      sections: [
        {
          title: '01｜微分近似计算的基本思想与公式',
          time: { start: '00:00', end: '03:38' },
          level: 1,
          blocks: [
            {
              type: 'paragraph',
              children: [
                { type: 'text', text: '近似公式' },
                { type: 'time', text: '00:25', seconds: 25 }
              ]
            },
            {
              type: 'board',
              id: 'board-1',
              label: '板书 1',
              lines: [[{ type: 'display_math', latex: '\\Delta y \\approx dy' }]]
            },
            {
              type: 'paragraph',
              children: [
                { type: 'text', text: '移项推导' },
                { type: 'time', text: '01:19', seconds: 79 }
              ]
            }
          ]
        },
        {
          title: '02｜已有画面的章节',
          time: { start: '03:38', end: '06:00' },
          level: 1,
          blocks: [{ type: 'video_frame', timestampMs: 250000, alt: '已有帧', annotations: [] }]
        },
        {
          title: '评论区勘误 / 课代表补充',
          time: { start: '00:00', end: '06:00' },
          level: 1,
          blocks: [{ type: 'paragraph', children: [{ type: 'text', text: '评论补充' }] }]
        }
      ]
    })!;

    const prepared = ensureCourseNoteVideoFrames(note);
    // 第 1 节自动把画面紧贴插在 board-1 正上方（blocks[1]），并取下一话题 01:19 前 6 秒（73s）作为板书完成时刻
    const autoFrameIdx = prepared.sections[0].blocks.findIndex((b) => b.type === 'video_frame');
    expect(autoFrameIdx).toBe(1);
    expect(prepared.sections[0].blocks[autoFrameIdx]).toMatchObject({
      type: 'video_frame',
      timestampMs: 73000,
      alt: '01｜微分近似计算的基本思想与公式 · 板书 1'
    });
    expect(prepared.sections[0].blocks[autoFrameIdx + 1]?.type).toBe('board');
    // 第 2 节已有 video_frame，不重复插入
    expect(prepared.sections[1].blocks.filter((b) => b.type === 'video_frame')).toHaveLength(1);
    // 评论区附录不自动插入画面
    expect(prepared.sections[2].blocks.some((b) => b.type === 'video_frame')).toBe(false);

    // 保留合法 frameQuality 标记（storyboard / hd）
    const withQuality = setCourseNoteVideoFrame(prepared, 0, autoFrameIdx, {
      src: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
      frameQuality: 'storyboard'
    });
    expect(withQuality.ok).toBe(true);
    if (withQuality.ok) {
      const reparsed = parseCourseNoteReply(JSON.stringify(withQuality.note));
      expect(reparsed.ok).toBe(true);
      if (reparsed.ok && reparsed.note.sections[0].blocks[autoFrameIdx].type === 'video_frame') {
        expect(reparsed.note.sections[0].blocks[autoFrameIdx].frameQuality).toBe('storyboard');
      }
    }
  });

  it('computeCourseNoteFrameWindows 为单图与多图章节切分互不重叠的安全选帧窗口', () => {
    const note = normalizeCourseNote({
      title: '映射的概念',
      sections: [
        {
          title: '映射的概念',
          time: { start: '00:00', end: '08:16' },
          level: 1,
          blocks: [
            { type: 'video_frame', timestampMs: 327000, alt: '映射定义', annotations: [] },
            { type: 'paragraph', children: [{ type: 'time', text: '02:38', seconds: 158 }, { type: 'text', text: '映射的定义：', bold: true }] },
            { type: 'video_frame', timestampMs: 480000, alt: '三要素与性质', annotations: [] }
          ]
        }
      ]
    })!;
    const windows = computeCourseNoteFrameWindows(note, 600);
    expect(windows).toHaveLength(2);
    expect(windows[0].windowStartSec).toBe(0);
    expect(windows[0].windowEndSec).toBeLessThan(windows[1].targetSec);
    expect(windows[1].windowStartSec).toBeGreaterThanOrEqual(windows[0].targetSec);
    expect(windows[1].windowEndSec).toBe(496);
  });

  it('extractReadableHistoryMarkdown 与 stripCourseNoteEmbeddedImages 防止 base64 污染检索/预览与存储膨胀', () => {
    const rawJson = JSON.stringify({
      title: '拉格朗日中值定理',
      bvid: 'BV1CAxaeHEeH',
      cid: 123,
      sections: [
        {
          title: '单调性判定',
          time: { start: '00:00', end: '05:00' },
          level: 1,
          blocks: [
            {
              type: 'video_frame',
              src: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==',
              frameQuality: 'hd',
              timestampMs: 220000,
              alt: '拉格朗日完整板书',
              annotations: [{ id: '1', x: 5, y: 10, w: 80, h: 60 }]
            },
            {
              type: 'board',
              id: '1',
              label: '板书1',
              lines: [[{ type: 'display_math', latex: "f(x_1)-f(x_2)=f'(\\xi)(x_1-x_2)" }]]
            }
          ]
        }
      ]
    });

    const readable = extractReadableHistoryMarkdown(rawJson, 'classroom');
    expect(readable).toContain('# 拉格朗日中值定理');
    expect(readable).toContain('单调性判定');
    expect(readable).toContain('板书1');
    expect(readable).not.toContain('data:image/');
    expect(readable).not.toContain('"sections"');
    expect(extractReadableHistoryMarkdown('# 普通总结正文', 'standard')).toBe('# 普通总结正文');

    const stripped = stripCourseNoteEmbeddedImages(rawJson);
    expect(stripped).not.toContain('data:image/');
    const reparsed = parseCourseNoteReply(stripped, {}, { preserveLocalMeta: true });
    expect(reparsed.ok).toBe(true);
    if (reparsed.ok) {
      const frame = reparsed.note.sections[0].blocks[0];
      expect(frame.type).toBe('video_frame');
      if (frame.type === 'video_frame') {
        expect(frame.src).toBeUndefined();
        expect(frame.timestampMs).toBe(220000);
        expect(frame.alt).toBe('拉格朗日完整板书');
        expect(frame.annotations).toHaveLength(1);
      }
    }
  });

  it('locateCourseNoteFrameSlot 在异步截帧期间增删章节时精准重定位，防止写到错位章节', () => {
    const base = normalizeCourseNote({
      title: '高数课',
      sections: [
        {
          title: '第 1 节 概念',
          level: 1,
          blocks: [{ type: 'video_frame', timestampMs: 100000, alt: '概念黑板', annotations: [] }]
        },
        {
          title: '第 2 节 证明',
          level: 1,
          blocks: [{ type: 'video_frame', timestampMs: 220000, alt: '证明黑板', annotations: [] }]
        }
      ]
    })!;

    // 模拟用户在异步截帧期间在最前面插入了子章节，导致「第 2 节 证明」从索引 1 平移到索引 2
    const inserted = addCourseNoteSubsection(base, 0, '插队子节')!.note;
    const relocated = locateCourseNoteFrameSlot(inserted, {
      sectionIndex: 1,
      blockIndex: 0,
      sectionTitle: '第 2 节 证明',
      origTimestampMs: 220000,
      alt: '证明黑板'
    });
    expect(relocated).toEqual({ sectionIndex: 2, blockIndex: 0 });

    // 模拟用户删掉了目标章节：应返回 null 安全跳过
    const deleted = deleteCourseNoteSection(base, 1)!;
    const missing = locateCourseNoteFrameSlot(deleted, {
      sectionIndex: 1,
      blockIndex: 0,
      sectionTitle: '第 2 节 证明',
      origTimestampMs: 220000,
      alt: '证明黑板'
    });
    expect(missing).toBeNull();
  });

  it('insertCourseNoteVideoFrameByTimestamp 按秒数匹配最细章节与上下文位置，不拆开锚点与板书且不覆盖已有板书', () => {
    const base = normalizeCourseNote({
      title: '学生认证教程',
      sections: [
        {
          title: '01｜材料准备',
          level: 1,
          time: { start: '00:00', end: '04:00' },
          blocks: [
            { type: 'video_frame', src: 'data:image/jpeg;base64,AAAA', timestampMs: 180000, alt: '自动板书', annotations: [] },
            {
              type: 'paragraph',
              children: [
                { type: 'time', text: '02:24', seconds: 144 },
                { type: 'text', text: '按页排的文件：', bold: true }
              ]
            },
            {
              type: 'board',
              id: '1',
              label: '板书1',
              lines: [[{ type: 'text', text: '在学证明包含姓名、学校与学期' }]]
            },
            {
              type: 'paragraph',
              children: [
                { type: 'time', text: '03:10', seconds: 190 },
                { type: 'text', text: '上传注意事项：', bold: true }
              ]
            }
          ]
        },
        {
          title: '02｜在学证明模板',
          level: 2,
          time: { start: '02:20', end: '02:50' },
          blocks: [
            {
              type: 'paragraph',
              children: [
                { type: 'time', text: '02:24', seconds: 144 },
                { type: 'text', text: '按页排的文件：', bold: true }
              ]
            },
            {
              type: 'board',
              id: '2',
              label: '板书2',
              lines: [[{ type: 'text', text: '示例模板' }]]
            }
          ]
        },
        {
          title: '评论区勘误',
          level: 1,
          time: { start: '00:00', end: '04:00' },
          blocks: []
        }
      ]
    })!;

    // 1) 02:34（154s）同时命中一级章与二级子节，应优先插入更细的二级子节「02｜在学证明模板」，且落在锚点+板书之后（不拆开两者）
    const r1 = insertCourseNoteVideoFrameByTimestamp(base, {
      src: 'data:image/jpeg;base64,BBBB',
      timestampMs: 154000,
      alt: '手动截图'
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.sectionIndex).toBe(1);
    expect(r1.blockIndex).toBe(2);
    expect(r1.note.sections[1].blocks[0].type).toBe('paragraph');
    expect(r1.note.sections[1].blocks[1].type).toBe('board');
    expect(r1.note.sections[1].blocks[2]).toMatchObject({
      type: 'video_frame',
      alt: '手动截图',
      timestampMs: 154000,
      frameQuality: 'hd'
    });

    // 2) 03:20（200s）命中一级章且在 03:10 段落之后，原自动板书（03:00）完整保留不被覆盖
    const r2 = insertCourseNoteVideoFrameByTimestamp(r1.note, {
      src: 'data:image/jpeg;base64,CCCC',
      timestampMs: 200000,
      alt: '手动截图：补充说明'
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.sectionIndex).toBe(0);
    expect(r2.blockIndex).toBe(4);
    expect(r2.note.sections[0].blocks[0]).toMatchObject({
      type: 'video_frame',
      src: 'data:image/jpeg;base64,AAAA',
      alt: '自动板书'
    });

    // 3) 非法外链图片被严格拦截
    const bad = insertCourseNoteVideoFrameByTimestamp(base, {
      src: 'https://evil.example/a.png',
      timestampMs: 154000
    });
    expect(bad.ok).toBe(false);
  });

  it('insertCourseNoteVideoFrameByTimestamp 在无时间范围时回退到 fallbackSectionIndex', () => {
    const base = normalizeCourseNote({
      title: '无时间戳课程',
      sections: [
        { title: '第一节', level: 1, blocks: [] },
        { title: '第二节', level: 1, blocks: [] }
      ]
    })!;
    const res = insertCourseNoteVideoFrameByTimestamp(
      base,
      { src: 'data:image/png;base64,AA==', timestampMs: 12000 },
      { fallbackSectionIndex: 1 }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.sectionIndex).toBe(1);
    expect(res.blockIndex).toBe(0);
  });

  it('serializeCourseNoteChildren 与 parseUserParagraphChildren 互逆且支持 $$ 块级公式', () => {
    const raw = '定义 **导数** $f\'(x)$ 与 $$\\int_0^1 x\\,dx = \\frac{1}{2}$$ 见 [01:25]';
    const parsed = parseUserParagraphChildren(raw);
    expect(parsed).toEqual([
      { type: 'text', text: '定义 ' },
      { type: 'text', text: '导数', bold: true },
      { type: 'text', text: ' ' },
      { type: 'inline_math', latex: "f'(x)" },
      { type: 'text', text: ' 与 ' },
      { type: 'display_math', latex: '\\int_0^1 x\\,dx = \\frac{1}{2}' },
      { type: 'text', text: ' 见 ' },
      { type: 'time', text: '01:25', seconds: 85 }
    ]);
    expect(serializeCourseNoteChildren(parsed)).toBe(raw);
  });

  it('updateCourseNoteSection 支持 blockEdits 直接改写/删除段落与板书，且始终保留 video_frame 高清截图', () => {
    const hdSrc = 'data:image/jpeg;base64,/9j/4AAQ=';
    const base = normalizeCourseNote(
      {
        title: '编辑测试',
        sections: [
          {
            title: '01｜测试章节',
            level: 1,
            time: { start: '00:00', end: '02:00' },
            blocks: [
              { type: 'video_frame', src: hdSrc, alt: '板书原图', timestampMs: 30000, frameQuality: 'hd', annotations: [] },
              { type: 'paragraph', children: [{ type: 'text', text: '旧段落一' }] },
              { type: 'paragraph', children: [{ type: 'text', text: '将被删除的段落二' }] },
              {
                type: 'board',
                id: 'board-1',
                label: '板书 1',
                lines: [[{ type: 'text', text: '旧板书第一行' }], [{ type: 'inline_math', latex: 'y=x' }]]
              }
            ]
          }
        ]
      }
    )!;

    const res = updateCourseNoteSection(base, 0, {
      blockEdits: [
        { blockIndex: 0, deleted: true }, // 尝试误删截图应被忽略并原样保留
        { blockIndex: 1, text: '新段落 **重点** [00:45]' },
        { blockIndex: 2, deleted: true },
        { blockIndex: 3, label: '核心板书', text: '新板书行一\n$y=x^2$\n$$y\'=2x$$' }
      ],
      appendParagraphText: '追加总结要点'
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const blocks = res.note.sections[0].blocks;
    expect(blocks).toHaveLength(4); // 原图 + 改后段1 + 改后板书 + 追加段
    expect(blocks[0].type).toBe('video_frame');
    if (blocks[0].type === 'video_frame') {
      expect(blocks[0].src).toBe(hdSrc);
      expect(blocks[0].frameQuality).toBe('hd');
    }
    expect(blocks[1].type).toBe('paragraph');
    if (blocks[1].type === 'paragraph') {
      expect(serializeCourseNoteChildren(blocks[1].children)).toBe('新段落 **重点** [00:45]');
    }
    expect(blocks[2].type).toBe('board');
    if (blocks[2].type === 'board') {
      expect(blocks[2].label).toBe('核心板书');
      expect(blocks[2].lines).toHaveLength(3);
      expect(serializeCourseNoteChildren(blocks[2].lines[2])).toBe("$$y'=2x$$");
    }
    expect(blocks[3].type).toBe('paragraph');
    if (blocks[3].type === 'paragraph') {
      expect(serializeCourseNoteChildren(blocks[3].children)).toBe('追加总结要点');
    }
  });

  it('findActiveCourseNoteSectionIndex 与时间线附录防护：末尾 00:00 勘误章节不会劫持跟随播放', () => {
    // 复现真实历史缓存场景：第 8 节「评论区勘误 / 课代表补充」被旧模型误标为 00:00 ~ 12:00
    const cachedSections = [
      { title: 'Orca 是什么：ADE 与编排', level: 1, time: { start: '00:00', end: '02:41', startSeconds: 0, endSeconds: 161 } },
      { title: '终端：为什么 Agent 从黑框框里长出来', level: 1, time: { start: '02:41', end: '03:54', startSeconds: 161, endSeconds: 234 } },
      { title: '换人接着干：交接 (Handoff)', level: 1, time: { start: '03:54', end: '05:30', startSeconds: 234, endSeconds: 330 } },
      { title: '像开发者一样开工：拆活、副本、测试、合并', level: 1, time: { start: '05:30', end: '07:22', startSeconds: 330, endSeconds: 442 } },
      { title: 'Bot：把每天要盯的事交出去', level: 1, time: { start: '07:22', end: '08:52', startSeconds: 442, endSeconds: 532 } },
      { title: '另一台电脑与手机远程', level: 1, time: { start: '08:53', end: '10:55', startSeconds: 533, endSeconds: 655 } },
      { title: '要不要装：适用人群与一句话总结', level: 1, time: { start: '10:55', end: '11:40', startSeconds: 655, endSeconds: 700 } },
      { title: '评论区勘误 / 课代表补充', level: 1, time: { start: '00:00', end: '11:40', startSeconds: 0, endSeconds: 700 } }
    ];

    expect(findActiveCourseNoteSectionIndex(cachedSections, 0)).toBe(0);
    expect(findActiveCourseNoteSectionIndex(cachedSections, 450)).toBe(4);
    // 落在 08:52~08:53 区间空隙时返回 -1（保持原激活节），绝不跳到第 8 节
    expect(findActiveCourseNoteSectionIndex(cachedSections, 532.5)).toBe(-1);
    expect(findActiveCourseNoteSectionIndex(cachedSections, 533)).toBe(5);
    expect(findActiveCourseNoteSectionIndex(cachedSections, 680)).toBe(6);

    // 即使末尾章节标题不命中附录正则，覆盖全片的宽区间也绝不能抢走窄区间教学章节
    const overlappingSections = [
      { title: '第一章', level: 1, time: { start: '00:00', end: '05:00', startSeconds: 0, endSeconds: 300 } },
      { title: '第一节子概念', level: 2, time: { start: '01:00', end: '02:00', startSeconds: 60, endSeconds: 120 } },
      { title: '广告 / 恰饭片段提醒', level: 1, time: { start: '00:00', end: '06:00', startSeconds: 0, endSeconds: 360 } },
      { title: '全文补充说明', level: 1, time: { start: '00:00', end: '06:00', startSeconds: 0, endSeconds: 360 } }
    ];
    expect(findActiveCourseNoteSectionIndex(overlappingSections, 30)).toBe(0);
    expect(findActiveCourseNoteSectionIndex(overlappingSections, 90)).toBe(1);
    // 同区间重叠时层级更深（level=2）优先；同区间同层级时靠前索引优先
    expect(
      findActiveCourseNoteSectionIndex(
        [
          { title: '父节', level: 1, time: { start: '00:00', end: '02:00', startSeconds: 0, endSeconds: 120 } },
          { title: '子节', level: 2, time: { start: '00:00', end: '02:00', startSeconds: 0, endSeconds: 120 } }
        ],
        10
      )
    ).toBe(1);
    expect(
      findActiveCourseNoteSectionIndex(
        [
          { title: '首节', level: 1, time: { start: '00:00', end: '02:00', startSeconds: 0, endSeconds: 120 } },
          { title: '末尾重复', level: 1, time: { start: '00:00', end: '02:00', startSeconds: 0, endSeconds: 120 } }
        ],
        10
      )
    ).toBe(0);

    // 仅存在广告区间（无重叠正片教学节）时允许跟随广告节
    expect(
      findActiveCourseNoteSectionIndex(
        [
          { title: '第一章', level: 1, time: { start: '00:00', end: '02:00', startSeconds: 0, endSeconds: 120 } },
          { title: '广告 / 恰饭片段提醒', level: 1, time: { start: '02:00', end: '02:45', startSeconds: 120, endSeconds: 165 } }
        ],
        130
      )
    ).toBe(1);

    // fresh AI 回复自动剥离非时间线附录的 time；本地历史读取保留非零手动时间但隐藏 00:00 误标展示
    const fresh = parseCourseNoteReply(
      JSON.stringify({
        title: '测试课程',
        sections: [
          { title: '正片第一章', level: 1, time: { start: '00:00', end: '02:00' }, blocks: [] },
          { title: '评论区勘误 / 课代表补充', level: 1, time: { start: '00:00', end: '05:00' }, blocks: [] },
          { title: '画面文字核对（本地 OCR）', level: 1, time: { start: '00:00', end: '05:00' }, blocks: [] },
          { title: '广告 / 恰饭片段提醒', level: 1, time: { start: '03:00', end: '03:40' }, blocks: [] }
        ]
      })
    );
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) return;
    expect(fresh.note.sections[0].time?.startSeconds).toBe(0);
    expect(fresh.note.sections[1].time).toBeUndefined();
    expect(fresh.note.sections[2].time).toBeUndefined();
    expect(fresh.note.sections[3].time?.startSeconds).toBe(180);

    // isNonTimelineAppendixSection & shouldDisplayCourseNoteSectionTime
    expect(isNonTimelineAppendixSection(cachedSections[7])).toBe(true);
    expect(shouldDisplayCourseNoteSectionTime(cachedSections[0])).toBe(true);
    expect(shouldDisplayCourseNoteSectionTime(cachedSections[7])).toBe(false);
    expect(
      shouldDisplayCourseNoteSectionTime({
        title: '评论区勘误 / 课代表补充',
        time: { start: '05:10', end: '05:30', startSeconds: 310, endSeconds: 330 }
      })
    ).toBe(true);

    // courseNoteToMarkdown 也跳过历史遗留的勘误 00:00 时间戳
    const md = courseNoteToMarkdown({ title: '测试', bvid: 'BV1', cid: 1, sections: cachedSections.map((s) => ({ ...s, blocks: [] })) });
    expect(md).toContain('## Orca 是什么：ADE 与编排 [00:00-02:41]');
    expect(md).toContain('## 评论区勘误 / 课代表补充');
    expect(md).not.toContain('评论区勘误 / 课代表补充 [00:00-');
  });
});
