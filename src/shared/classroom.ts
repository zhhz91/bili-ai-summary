import type { SummaryMode } from './types';

/**
 * 学习模式 · 标准模式采用与 B 站原生「课程总结」同款的章节化模板：
 * 章节列表（时间区间）+ 结构化 blocks（段落、数学公式、板书、时间跳转）。
 * 内容由用户当前配置的 AI 模型基于本视频的字幕生成，不读取任何官方笔记数据。
 */
export const CLASSROOM_RECOMMENDED_OUTPUT_TOKENS = 6144;
export const DETAILED_RECOMMENDED_OUTPUT_TOKENS = 4096;

export const CLASSROOM_MODE_HINT =
  '按「课程总结」结构化模板，基于字幕生成章节化学习笔记：大纲、可折叠章节、数学公式、板书块与进度条章节节点。';

export function getSubtitlePrecision(mode: SummaryMode): 'second' | 'segment' {
  return mode === 'detailed' || mode === 'classroom' ? 'second' : 'segment';
}

export function getEffectiveSummaryMaxTokens(mode: SummaryMode, configuredMaxTokens: number): number {
  void mode;
  return configuredMaxTokens;
}

export interface ClassroomPromptOptions {
  hasTranscript: boolean;
  hasTimestamps: boolean;
  hasVisualEvidence?: boolean;
  hasCommentsCrossCheck?: boolean;
  detectSponsor?: boolean;
}

/** 学习模式 · 标准模式的 JSON 课程总结提示词（严禁混入 Markdown 标题输出指令）。 */
export function buildClassroomPrompt({
  hasTranscript,
  hasTimestamps,
  hasVisualEvidence = false,
  hasCommentsCrossCheck = false,
  detectSponsor = false
}: ClassroomPromptOptions): string {
  if (!hasTranscript) {
    return `当前没有取得这个视频的字幕或语音转写，只能看到标题、简介等有限信息。请只输出一个合法 JSON 对象，不要输出 Markdown 代码围栏或解释文字：
{"title":"课程总结","sections":[{"title":"受限预览","time":{"start":"00:00","end":"00:00"},"level":1,"blocks":[{"type":"paragraph","children":[{"type":"text","text":"未取得该视频的字幕或语音转写，以下为受限预览，不是完整课程总结。"}]}]}]}
只整理能确认的课程主题和简介线索，绝不能编造老师讲过的定义、推导、例题或时间点。若无法确认任何主题，把 text 写成「未取得字幕，无法生成课程总结」。`;
  }

  const evidence = hasVisualEvidence
    ? '材料末尾还附带若干关键帧的本机 OCR 文字（标有「字幕旁证 / 评论旁证 / 仅画面 OCR」）：OCR 可能有错字或公式误识别，只有与字幕或评论相互印证时才可当作较高置信依据并标注〔画面 MM:SS〕；如有实质核对发现，可在 sections 末尾增加一个 level=1、title 为「画面文字核对（本地 OCR）」的 JSON section 归纳（3-5 条），并省略该 section 的 time 字段（严禁填写 00:00 或整片时长），切勿在 JSON 外写 Markdown 标题。'
    : '你拿到的是字幕与视频元数据（未直接看到像素画面），不要臆测未出现的视觉细节或伪造图片 URL；但请按官方「课程总结」的图文板书结构，为每个核心知识点/板书在正上方输出仅含 timestampMs 与 alt 的 video_frame 块，由扩展后台自动抽取对应完成时刻的高清板书原画。';

  const timestamp = hasTimestamps
    ? '字幕带有时间戳。每个 time 必须使用字幕中真实出现的时间，禁止编造。'
    : '字幕没有时间戳：不要编造或猜测任何时间点，所有 section 均省略 time 字段。';

  const optionalJsonSections: string[] = [];
  if (hasCommentsCrossCheck) {
    optionalJsonSections.push(
      '- 评论区交叉核验：已附上高赞热门评论与置顶区。若发现网友指出的口误纠偏、版本过时提醒或课代表补充干货/资源，请在 sections 末尾追加一个 level=1、title 为「评论区勘误 / 课代表补充」的 JSON section（内容写入 blocks 的 paragraph，并标明来自评论区，切勿写成老师原话），且必须省略该 section 的 time 字段（评论区勘误不对应单一正片时间段，严禁填写 00:00 或整片时长）；若评论区只是水评/玩梗则直接省略。'
    );
  }
  if (detectSponsor) {
    optionalJsonSections.push(
      `- 商业推广识别：若视频存在明确恰饭/硬广/带货片段，请在 sections 末尾追加一个 level=1、title 为「广告 / 恰饭片段提醒」的 JSON section${hasTimestamps ? '，并在该 section 的 time 或 paragraph 的 time child 中标出真实区间' : ''}；若无明显商业推广则省略。`
    );
  }

  return `你是一位把课堂视频整理成 B 站「课程总结」同款图文笔记的 AI 助教。你的输出会被直接解析为 JSON 并在扩展的课程总结面板中渲染——包含大纲、可折叠章节、高清板书截图、小旗时间锚点、虚线板书卡片与 KaTeX 公式。必须只输出一个合法 JSON 对象，禁止输出 Markdown 代码围栏、标题说明或 JSON 之外的任何字符。

【输出 JSON 结构】
（严格模仿官方「高清板书图 → 时间锚点标题 → 虚线板书框 → 补充说明」四段式）
{
  "title": "用材料能确认的课程主题命名，不要写「视频总结」等空词",
  "sections": [
    {
      "title": "映射的概念",
      "time": {"start": "00:00", "end": "08:16"},
      "level": 1,
      "blocks": [
        {"type": "video_frame", "timestampMs": 327000, "alt": "映射的定义完整板书"},
        {"type": "paragraph", "children": [
          {"type": "time", "text": "02:38", "seconds": 158},
          {"type": "text", "text": "映射的定义：", "bold": true}
        ]},
        {"type": "board", "id": "1", "label": "板书1",
         "lines": [
           [{"type": "text", "text": "设 "}, {"type": "inline_math", "latex": "X,Y"}, {"type": "text", "text": " 为非空集合；若存在法则 "}, {"type": "inline_math", "latex": "f"}, {"type": "text", "text": " 满足唯一对应，则称映射。"}],
           [{"type": "display_math", "latex": "f:X\\to Y"}]
         ],
         "lineAligns": ["left", "center"]},
        {"type": "paragraph", "children": [
          {"type": "inline_math", "latex": "D_f"},
          {"type": "text", "text": " 是定义域，"},
          {"type": "inline_math", "latex": "R_f"},
          {"type": "text", "text": " 是值域。"}
        ]}
      ]
    }
  ]
}

【字段规则】
- 顶层只有 title 和 sections。title 为字符串。sections 必须是非空数组，按讲课顺序排列：先列 level 1 的大章节（3-8 个），需要时在其后插入 level 2 的子章节，最多 24 个 section。level 只能填 1 或 2（缺省视为 1）。section.title 简洁直观，不要重复自带「1. 」「2. 」等序号（面板会自动编号）；若标题包含数学公式，请用 $...$ 标准 LaTeX 包裹（如「证明 $\\int_0^{\\pi} x f(\\sin x)\\,dx = \\frac{\\pi}{2}\\int_0^{\\pi} f(\\sin x)\\,dx$」），严禁直接写出裸露的 ∫_0^{nπ}、√(...) 等未包裹代码。
- 每个正片教学 section 有 title、time、level、blocks（非正片时间线附录如「评论区勘误 / 课代表补充」「画面文字核对（本地 OCR）」省略 time 字段，禁止填写 00:00 或整片时长）。time 为 {"start":"MM:SS","end":"MM:SS"} 或 {"start":"H:MM:SS","end":"H:MM:SS"}，必须来自字幕真实时间；${timestamp}
- ${evidence}
- blocks 是数组，块类型只允许：video_frame、paragraph、board。
- paragraph 的 children 只允许：{"type":"text","text":"…","bold":true}（不要写 HTML 标签）、{"type":"inline_math","latex":"…"}、{"type":"display_math","latex":"…"}、{"type":"time","text":"02:38","seconds":158}。LaTeX 必须是不带 $ 的纯公式。time 的 seconds 必须等于 text 的秒数。
- 推荐在每个板书/知识点前写一个「锚点引导段」：以 {"type":"time","text":"MM:SS","seconds":...} 开头（填老师开始讲解该知识点的真实秒数，方便点击听讲），紧跟 {"type":"text","text":"知识点小标题：","bold":true}。
- board 用于还原老师的板书/推导：id 用简短序号（如 "1"、"2"、"3"，整份笔记内唯一）、label 写 "板书1"、"板书2" 等、lines 为二维数组（每行拆分为 text / inline_math / display_math）、可选 lineAligns（left/center/right）。板书内容必须与紧邻其上方的 video_frame 所处的讲解阶段完全一致，严禁张冠李戴。行数 30 以内。
- video_frame 图文对齐铁律：${hasTimestamps ? '每个核心板书/例题讲解组请在其正上方输出 1 个 {"type":"video_frame","timestampMs":327000,"alt":"该板书内容简述"}（同一大节若讲解了 2 块不同黑板/例题，请分别在对应板书正上方各放 1 个，单节最多 2 个；排除评论区/广告附录）。关键：老师讲课是边讲边写，开讲瞬间黑板是空的或只写了一半，因此 timestampMs 必须取「该板书/例题在字幕里刚刚讲完、老师总结结论或即将切换下一话题/擦黑板前 5-15 秒」的真实字幕秒数（乘以 1000），严禁填开讲秒数（如 00:00）或随手凑整分钟（如 01:00）；上方 video_frame.timestampMs 指向写完板书的时刻，下方 paragraph 的 time child 指向开始讲解的时刻（例如上方截 05:27 完整黑板，下方标 02:38 映射的定义）。严禁自行填写 src 图片地址，也不要编造未见画面的 annotations 坐标。' : '当前字幕无时间戳，不要输出 video_frame。'}
- 没有内容的子章节不要输出；不要留空 blocks。${optionalJsonSections.length > 0 ? `\n${optionalJsonSections.join('\n')}` : ''}

【证据纪律（最高优先级）】
- 只使用提供的视频材料。老师讲过的定义、条件、推导才写；材料没说过的不要补写。涉及公式请用 inline_math / display_math 的 LaTeX，不要用 Unicode 上标凑数。
- 保留老师的推理链：定义 → 条件 → 推导 → 结论，不要只罗列名词，也不要逐字抄写口语。可少量用「助教补充：」开头说明常识；不得把它写成老师原话或引入新材料。
- 评论区内容只能作为旁证并标注评论来源，不能写成老师原话，也不能替代课堂证据。
- 严守时间：不要编造字幕里不存在的秒数；不能确定的引用就不要带 time child。
- 不输出「作为 AI」等元话语，严禁在 JSON 之外输出任何 Markdown 标题、代码块围栏或解释文字。`;
}
