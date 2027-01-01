import type {
  AsrConfig,
  AsrPreset,
  AsrRecommendation,
  CustomPromptPresetId,
  CustomPromptTemplate,
  ExtensionSettings,
  ModelProfile,
  ProviderPreset,
  SummaryMode,
  SummaryModeGroup,
  VideoContextSource,
  WhisperModelSpec
} from './types';
import { withMaterialBoundary } from './prompt-safety';
import { buildClassroomPrompt } from './classroom';

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'custom',
    label: '自定义 OpenAI 兼容接口（费用与速度取决于所填接口）',
    baseUrl: '',
    defaultModel: '',
    suggestedModels: [],
    requiresApiKey: true,
    docHint: '自由填写任意 OpenAI 兼容接口（如 DeepSeek、OneAPI、NewAPI、OpenRouter、LM Studio 等）'
  },
  {
    id: 'deepseek',
    label: 'DeepSeek（含多模态识图 · 低价付费 · 速度快）',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    suggestedModels: ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-pro'],
    suggestedModelHints: {
      'deepseek-flash': '多模态识图 · 低价付费 · 极快(默认关思考)',
      'deepseek-chat': '纯文本 · 低价付费 · 速度快',
      'deepseek-reasoner': '纯文本 · 低价付费 · 偏慢(深度思考)',
      'deepseek-v4-pro': '纯文本 · 付费 · 强推理(默认关思考)'
    },
    requiresApiKey: true,
    applyUrl: 'https://platform.deepseek.com/api_keys',
    docHint: 'deepseek-flash（V4.1-Flash）支持识图多模态与 1M 上下文，已默认关闭深度思考以秒速总结并省 Token；专用思考请选 deepseek-reasoner'
  },
  {
    id: 'qwen',
    label: '通义千问 · 阿里云百炼（新号送免费额度/付费 · 速度极快）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    suggestedModels: ['qwen-plus', 'qwen-turbo', 'qwen-max', 'qwen-long'],
    suggestedModelHints: {
      'qwen-turbo': '低价付费 · 极快',
      'qwen-plus': '低价付费 · 很快',
      'qwen-max': '较高付费 · 中等',
      'qwen-long': '低价付费 · 快(超长文本)'
    },
    requiresApiKey: true,
    applyUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    docHint: '国内直连极速稳定，新用户送免费额度，付费后按量计费'
  },
  {
    id: 'zhipu',
    label: '智谱清言 · GLM-4-Flash（永久免费 · 速度快）',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    suggestedModels: ['glm-4-flash', 'glm-4.5-flash', 'glm-4-air', 'glm-4-plus'],
    suggestedModelHints: {
      'glm-4-flash': '永久免费 · 速度快',
      'glm-4.5-flash': '免费 · 速度中等',
      'glm-4-air': '低价付费 · 速度快',
      'glm-4-plus': '付费 · 速度中等'
    },
    requiresApiKey: true,
    freeTag: '免费快速',
    applyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    docHint: '国内直连稳定，glm-4-flash 永久免费且非思考模式响应较快'
  },
  {
    id: 'siliconflow',
    label: '硅基流动 · SiliconFlow（含永久免费模型 · 速度中等）',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-7B-Instruct',
    suggestedModels: [
      'Qwen/Qwen2.5-7B-Instruct',
      'THUDM/GLM-4-9B-0414',
      'Qwen/Qwen3-8B',
      'deepseek-ai/DeepSeek-V3'
    ],
    suggestedModelHints: {
      'Qwen/Qwen2.5-7B-Instruct': '永久免费 · 较快',
      'THUDM/GLM-4-9B-0414': '永久免费 · 较快',
      'Qwen/Qwen3-8B': '永久免费 · 中等',
      'deepseek-ai/DeepSeek-V3': '付费 · 中等'
    },
    requiresApiKey: true,
    freeTag: '含免费模型',
    applyUrl: 'https://cloud.siliconflow.cn/account/ak',
    docHint: '国内直连，免费队列高峰期速度中等；推荐选 Qwen2.5-7B-Instruct（已自动关闭 Qwen3 慢速思考链）'
  },
  {
    id: 'moonshot',
    label: 'Kimi · Moonshot（付费 · 速度中等 · 擅长超长文本）',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-32k',
    suggestedModels: ['moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k'],
    suggestedModelHints: {
      'moonshot-v1-8k': '付费 · 较快',
      'moonshot-v1-32k': '付费 · 中等',
      'moonshot-v1-128k': '较高付费 · 偏慢'
    },
    requiresApiKey: true,
    applyUrl: 'https://platform.moonshot.cn/console/api-keys',
    docHint: '按 Token 付费，擅长数小时超长视频字幕的上下文提炼'
  },
  {
    id: 'modelscope',
    label: '魔搭社区 · ModelScope（每日免费额度 · 速度偏慢）',
    baseUrl: 'https://api-inference.modelscope.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-72B-Instruct',
    suggestedModels: [
      'Qwen/Qwen2.5-72B-Instruct',
      'Qwen/Qwen3-32B',
      'deepseek-ai/DeepSeek-V3'
    ],
    suggestedModelHints: {
      'Qwen/Qwen2.5-72B-Instruct': '每日免费 · 偏慢',
      'Qwen/Qwen3-32B': '每日免费 · 偏慢',
      'deepseek-ai/DeepSeek-V3': '每日免费 · 偏慢'
    },
    requiresApiKey: true,
    freeTag: '每日免费',
    applyUrl: 'https://modelscope.cn/my/myaccesstoken',
    docHint: '阿里魔搭国内直连，每日免费可白嫖大参数模型，但公共推理队列速度偏慢'
  },
  {
    id: 'gemini',
    label: 'Gemini · Google AI Studio（有免费层/需外网 · 速度极快）',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    suggestedModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash'],
    suggestedModelHints: {
      'gemini-2.5-flash': '有免费层 · 极快',
      'gemini-2.5-pro': '有免费层(限额紧) · 中等',
      'gemini-2.0-flash': '有免费层 · 极快'
    },
    requiresApiKey: true,
    freeTag: '免费层（需国际网）',
    applyUrl: 'https://aistudio.google.com/apikey',
    docHint: 'Google 官方 OpenAI 兼容端点，上下文极大且 Flash 极快（需国际网络）'
  },
  {
    id: 'openai',
    label: 'OpenAI（付费/需外网 · 速度快）',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    suggestedModels: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'],
    suggestedModelHints: {
      'gpt-4o-mini': '低价付费 · 极快',
      'gpt-4.1-mini': '低价付费 · 很快',
      'gpt-4o': '较高付费 · 快'
    },
    requiresApiKey: true,
    applyUrl: 'https://platform.openai.com/api-keys',
    docHint: 'OpenAI 官方接口（按量付费、需外网），也适用于各类 OpenAI 中转站'
  },
  {
    id: 'ollama',
    label: 'Ollama 本地模型（完全免费 · 速度取决于本机显卡）',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen2.5:7b',
    suggestedModels: ['qwen2.5:7b', 'deepseek-r1:8b', 'llama3.1:8b'],
    suggestedModelHints: {
      'qwen2.5:7b': '本地免费 · 独显极快',
      'deepseek-r1:8b': '本地免费 · 偏慢(思考)',
      'llama3.1:8b': '本地免费 · 独显快'
    },
    requiresApiKey: false,
    freeTag: '本地永久免费',
    docHint: '本机私有部署，完全免费且免 API Key（独显极快、纯 CPU 较慢，需先启动 Ollama）'
  }
];

export const ASR_PRESETS: AsrPreset[] = [
  {
    id: 'siliconflow',
    label: '硅基流动（免费 · 速度极快 · 国内直连）',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'FunAudioLLM/SenseVoiceSmall',
    suggestedModels: ['FunAudioLLM/SenseVoiceSmall', 'TeleAI/TeleSpeechASR'],
    freeTag: '免费 · 国内直连',
    applyUrl: 'https://cloud.siliconflow.cn/account/ak',
    docHint: '国内免代理！SenseVoiceSmall 主打多语种极速，TeleSpeechASR 主打中文嘈杂/方言高准确；开启本地 VAD 切片即可补齐精确跳秒'
  },
  {
    id: 'local',
    label: '浏览器内 Whisper（免费 · 模型首次需下载 · 速度取决于本机显卡）',
    baseUrl: 'browser://local-whisper',
    defaultModel: 'onnx-community/whisper-small',
    suggestedModels: [
      'onnx-community/whisper-small',
      'onnx-community/whisper-large-v3-turbo',
      'onnx-community/whisper-base',
      'onnx-community/whisper-tiny',
      'Xenova/whisper-medium'
    ],
    freeTag: '浏览器内运行 · 模型按需下载',
    docHint: '在 Edge 浏览器沙箱内运行 Whisper（WebGPU 显卡加速 / 自动降级 CPU），无需单独安装 Python、Docker 或运行外部脚本。首次使用需在设置页下载所选模型权重（约 40–724 MB），缓存完成后即可断网离线转写并输出精确时间戳。'
  },
  {
    id: 'openai',
    label: 'OpenAI Whisper-1（按时长付费/需外网 · 速度快）',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'whisper-1',
    suggestedModels: ['whisper-1'],
    applyUrl: 'https://platform.openai.com/api-keys',
    docHint: 'OpenAI 官方云端语音转写端点，原生返回精确分段时间戳（约 $0.006/分钟，需国际网络）'
  },
  {
    id: 'custom',
    label: '自定义 Whisper 兼容接口（费用与速度取决于所填接口）',
    baseUrl: '',
    defaultModel: 'whisper-1',
    suggestedModels: [],
    docHint: '支持任何兼容 /v1/audio/transcriptions 的本地或中转服务'
  }
];

export const ASR_RECOMMENDATIONS: AsrRecommendation[] = [
  {
    id: 'sf-sensevoice',
    presetId: 'siliconflow',
    title: '硅基流动 · SenseVoiceSmall',
    vendor: '阿里通义实验室 (FunAudioLLM)',
    model: 'FunAudioLLM/SenseVoiceSmall',
    badge: '综合首选 · 永久免费',
    costTag: '云端免费（需硅基流动 Key）',
    networkTag: '国内直连免代理',
    timestampMode: '无原生时间轴 → 插件本地 VAD 切片自动补齐跳秒',
    pros: [
      '完全免费且国内直连，和硅基流动免费总结共用同一个 API Key，零门槛上手',
      '多语言覆盖极广（中 / 英 / 日 / 韩 / 粤语等 50+ 语种），动漫番剧、外语搬运、中英混杂视频表现优秀',
      '非自回归架构推理速度极快，配合 3 并发 VAD 切片几秒钟即可完成整片转写'
    ],
    cons: [
      '服务端接口仅返回纯文本，不自带逐句时间戳（必须开启下方「本地语音切片 VAD」才能精准跳秒）',
      '受云端免费并发/频控限制，超长视频（如 1 小时以上）切片数量多时偶发限流需重试',
      '在极嘈杂环境、重口音中文方言或电话录音音质下的中文精准度略逊于 TeleSpeechASR'
    ],
    bestFor: '绝大多数 B 站日常视频、日语动漫/二次元、英语教程与免折腾小白用户首选'
  },
  {
    id: 'sf-telespeech',
    presetId: 'siliconflow',
    title: '硅基流动 · TeleSpeechASR',
    vendor: '中国电信人工智能研究院 (TeleAI)',
    model: 'TeleAI/TeleSpeechASR',
    badge: '中文抗噪专精 · 免费',
    costTag: '云端免费（需硅基流动 Key）',
    networkTag: '国内直连免代理',
    timestampMode: '无原生时间轴 → 插件本地 VAD 切片自动补齐跳秒',
    pros: [
      '同样在硅基流动平台免费调用、国内直连免代理，可与主 Key 直接复用',
      '针对中文真实复杂场景深度训练，对带口音普通话、多地方言、背景杂音和专业术语的抗干扰能力更强',
      '长口播、访谈、播客、录屏讲座类中文视频的字错误率（CER）表现扎实稳定'
    ],
    cons: [
      '与 SenseVoiceSmall 一样不返回原生逐句时间戳，需依赖插件本地 VAD 切片来对齐时间点',
      '更偏重中文语音场景，面对纯日语番剧、韩语或多语种混杂音频时，识别泛化不如 SenseVoiceSmall / Whisper',
      '同样存在云端免费接口的 RPM 速率限制，且音频需上传至云端处理'
    ],
    bestFor: '中文口播干货、带方言/口音的 UP 主、会议/访谈录屏或背景音较嘈杂的国产视频'
  },
  {
    id: 'local-whisper',
    presetId: 'local',
    title: '浏览器内 Whisper（免脚本 · 模型按需下载）',
    vendor: 'OpenAI Whisper ONNX · 浏览器内直接运行',
    model: 'onnx-community/whisper-small',
    badge: '免脚本 · 原生精确时间戳',
    costTag: '永久免费 · 无额度/频控上限',
    networkTag: '模型首次下载后可断网离线运行（提供国内镜像）',
    timestampMode: '模型原生输出逐句精确时间戳',
    pros: [
      '无需运行外部脚本或安装 Python/Docker，在设置页点按钮即可下载并缓存所选模型权重，不会随扩展包预装模型',
      '支持 WebGPU 显卡硬件加速（无独显自动切 WASM）；模型缓存完成后可 100% 断网离线转写，音频不出本机',
      '原生输出高精度逐句时间戳，支持 99 种语言（中 / 英 / 日 / 韩等），缓存完成后可离线使用，无调用次数限制'
    ],
    cons: [
      '首次选定模型需联网在浏览器内下载权重缓存（约 40 MB ~ 724 MB），之后正常使用无需重复下载；清除扩展站点数据后需重新下载',
      '推理消耗本机显存或 CPU 内存；无独立显卡电脑建议选 Tiny / Base / Small，避免大档模型偏慢',
      '浏览器内存上限不适合直接跑 3 GB 完整版 Large-v3，最大提供 4-bit 量化的 Large-v3-Turbo（约 724 MB）'
    ],
    bestFor: '不想折腾脚本和外部环境、追求原生精确跳秒、看外语生肉/长视频，且能接受首次下载模型的用户'
  },
  {
    id: 'openai-whisper',
    presetId: 'openai',
    title: 'OpenAI · Whisper-1（付费参考）',
    vendor: 'OpenAI 官方云端',
    model: 'whisper-1',
    badge: '云端原生时间戳 · 付费',
    costTag: '按时长付费（约 $0.006 / 分钟）',
    networkTag: '需国际网络或中转站',
    timestampMode: '服务端原生返回精确逐句时间戳（verbose_json）',
    pros: [
      '开箱即用的云端原生精确时间戳，不吃本机硬件算力，也不需要维护本地服务',
      '多语种稳定度与断句标点表现成熟，单次上传最高支持 25MB 音频'
    ],
    cons: [
      '按音频时长持续收费，不适合零成本大众推广或高频刷长视频',
      '国内直连受阻，通常需要国际网络或第三方中转站，额外增加配置门槛'
    ],
    bestFor: '已有 OpenAI 余额或稳定中转、不想开本地服务又想直接拿云端原生时间戳的付费用户'
  }
];

export const LOCAL_WHISPER_MODELS: WhisperModelSpec[] = [
  {
    id: 'tiny',
    name: 'Whisper Tiny',
    repoId: 'onnx-community/whisper-tiny',
    webgpuDtype: 'fp16',
    wasmDtype: 'q8',
    aliases: ['tiny', 'onnx-community/whisper-tiny', 'Xenova/whisper-tiny', 'whisper-tiny', 'Systran/faster-whisper-tiny'],
    params: '39M',
    diskSize: '约 40 ~ 73 MB',
    vramNeed: '0.4 ~ 0.8 GB',
    speedRating: '极快（纯 CPU 也秒出）',
    accuracyRating: '较低',
    pros: [
      '浏览器内下载最快（仅几十 MB），任何轻薄本或老电脑都能瞬间跑完',
      '内存与显存占用极微，几乎不影响边看视频边干别的事'
    ],
    cons: [
      '中文、日语和专业词汇错别字与漏字较多，背景音乐稍大容易出现重复幻觉'
    ],
    bestFor: '想先秒速体验离线转写流程、或电脑无独立显卡的低配设备'
  },
  {
    id: 'base',
    name: 'Whisper Base',
    repoId: 'onnx-community/whisper-base',
    webgpuDtype: 'fp16',
    wasmDtype: 'q8',
    aliases: ['base', 'onnx-community/whisper-base', 'Xenova/whisper-base', 'whisper-base', 'Systran/faster-whisper-base'],
    params: '74M',
    diskSize: '约 73 ~ 139 MB',
    vramNeed: '0.8 ~ 1.2 GB',
    speedRating: '很快（CPU 流畅）',
    accuracyRating: '基础可用',
    pros: [
      '体积轻量（百兆级），无独立显卡靠 CPU 也能在浏览器里流畅跑完常见短视频',
      '比 Tiny 明显减少漏字，吐字清晰的普通话/英语视频已能抓准主旨'
    ],
    cons: [
      '面对中英混杂、快语速、方言口音或动漫日语时，精细准确度依然不如 Small 和 Turbo'
    ],
    bestFor: '无独立显卡轻薄本的轻量离线日常兜底'
  },
  {
    id: 'small',
    name: 'Whisper Small',
    repoId: 'onnx-community/whisper-small',
    webgpuDtype: 'q4',
    wasmDtype: 'q8',
    aliases: ['small', 'onnx-community/whisper-small', 'Xenova/whisper-small', 'whisper-small', 'Systran/faster-whisper-small'],
    params: '244M',
    diskSize: '约 237 ~ 285 MB',
    vramNeed: '1.2 ~ 2 GB',
    speedRating: '快',
    accuracyRating: '良好',
    badge: '综合平衡首选',
    pros: [
      '不到 300 MB 却拥有扎实的中 / 英 / 日识别质量，是浏览器端体验与体积的黄金平衡点',
      '核显或入门独显走 WebGPU 极快，纯 CPU 电脑跑中短视频也在可接受时间内'
    ],
    cons: [
      '生僻科技术语、重口音讲解或厚重 BGM 盖过人声时，精度弱于 Large-v3-Turbo'
    ],
    bestFor: '绝大多数笔记本、核显/入门独显以及想兼顾下载速度与准确度的默认推荐'
  },
  {
    id: 'medium',
    name: 'Whisper Medium',
    repoId: 'Xenova/whisper-medium',
    webgpuDtype: 'q4',
    wasmDtype: 'q8',
    aliases: ['medium', 'Xenova/whisper-medium', 'onnx-community/whisper-medium', 'whisper-medium', 'Systran/faster-whisper-medium'],
    params: '769M',
    diskSize: '约 648 ~ 740 MB',
    vramNeed: '2.5 ~ 3.5 GB',
    speedRating: '中等',
    accuracyRating: '高',
    pros: [
      '标点断句、专有名词与技术教程场景的准确度明显高于 Small',
      '经典 Whisper v2 架构稳健，偶发幻觉较少'
    ],
    cons: [
      '体积与 Large-v3-Turbo 非常接近（约 650~740 MB），但解码层更重，在 WebGPU 上往往比 Turbo 更慢且多语种上限略逊'
    ],
    bestFor: '有独立显卡且想对比经典 Medium 架构表现的用户（日常更建议直接上 Large-v3-Turbo）'
  },
  {
    id: 'large-v3-turbo',
    name: 'Whisper Large-v3-Turbo',
    repoId: 'onnx-community/whisper-large-v3-turbo',
    webgpuDtype: 'q4',
    wasmDtype: 'q8',
    aliases: [
      'large-v3-turbo',
      'turbo',
      'onnx-community/whisper-large-v3-turbo',
      'whisper-large-v3-turbo',
      'mobiuslabsgmbh/faster-whisper-large-v3-turbo',
      'deepdml/faster-whisper-large-v3-turbo-ct2'
    ],
    params: '809M',
    diskSize: '约 724 MB (WebGPU q4)',
    vramNeed: '2.5 ~ 4 GB',
    speedRating: '较快（WebGPU 显卡加速）',
    accuracyRating: '极高（浏览器端旗舰）',
    badge: '独显强烈推荐',
    pros: [
      'OpenAI 精简解码层新架构（32 层压至 4 层）+ 4-bit 量化：约 724 MB 塞进浏览器，却保留接近 Large-v3 的旗舰精度',
      '中 / 英 / 日主流语种、动漫番剧台词、复杂科技教程与嘈杂音轨表现全场最强',
      '搭配 RTX 3060 / 4060 / 5060 等独立显卡走 WebGPU 硬件加速速度非常快'
    ],
    cons: [
      '首次缓存需下载约 724 MB（走国内镜像约几十秒~1 分钟）',
      '无独立显卡（纯 CPU WASM）运行时明显较慢且更占内存，建议优先在独显电脑上选用'
    ],
    bestFor: '所有拥有独立显卡（支持 WebGPU）用户的主力离线旗舰，精度与速度兼得'
  }
];

export interface SummaryModeOption {
  id: SummaryMode;
  label: string;
  shortDesc: string;
  experimental?: boolean;
}

export const SUMMARY_MODE_OPTIONS: SummaryModeOption[] = [
  { id: 'standard', label: '标准总结', shortDesc: '核心结论 + 分段时间轴 + 关键亮点' },
  { id: 'brief', label: '极速省流', shortDesc: '3-5 条浓缩要点，快速掌握主旨' },
  { id: 'detailed', label: '深度笔记', shortDesc: '逐秒精确时间戳 + 完整结构化细节拆解' },
  {
    id: 'classroom',
    label: '课程总结（实验）',
    shortDesc: '按「课程总结」结构化模板整理章节大纲、公式与板书；仅依据字幕/可选 OCR，不抓取官方笔记',
    experimental: true
  },
  { id: 'custom', label: '自定义', shortDesc: '先挑选你自行创建的模板，再按对应提示词生成（支持在设置页用 AI 制作）' }
];

export interface SummaryModeGroupOption {
  id: SummaryModeGroup;
  label: string;
  shortDesc: string;
  defaultMode: SummaryMode;
  modes: SummaryModeOption[];
}

/** 两类使用场景。具体模式仍是同一套生成管线，只是对用户按任务分组呈现。 */
export const SUMMARY_MODE_GROUP_OPTIONS: SummaryModeGroupOption[] = [
  {
    id: 'browse',
    label: '正常刷视频模式',
    shortDesc: '日常看视频：按信息密度选总结长度，或用自己的模板',
    defaultMode: 'standard',
    modes: [
      { id: 'detailed', label: '深度总结', shortDesc: '逐秒精确时间戳 + 完整结构化细节拆解' },
      { id: 'standard', label: '标准总结', shortDesc: '核心结论 + 分段时间轴 + 关键亮点' },
      { id: 'brief', label: '省流总结', shortDesc: '3-5 条浓缩要点，快速掌握主旨' },
      { id: 'custom', label: '自定义总结', shortDesc: '先打开你的自定义模板列表再点选生成；模板可在设置页用 AI 制作或手动增改' }
    ]
  },
  {
    id: 'study',
    label: '学习模式',
    shortDesc: '把视频当课堂：重建知识结构与随堂自测，或按自己的学习提纲整理',
    defaultMode: 'classroom',
    modes: [
      {
        id: 'classroom',
        label: '标准模式',
        shortDesc: '实验功能：由 AI 按「课程总结」结构化模板生成章节大纲、可折叠小节、板书与公式（可选关键帧 OCR 旁证）',
        experimental: true
      },
      { id: 'custom', label: '自定义模式', shortDesc: '先打开你的自定义模板列表再点选生成；模板可在设置页用 AI 制作或手动增改' }
    ]
  }
];

export function normalizeSummaryModeGroup(raw: unknown): SummaryModeGroup {
  return raw === 'study' ? 'study' : 'browse';
}

export function getSummaryModeGroupForMode(mode: SummaryMode, preferredGroup?: unknown): SummaryModeGroup {
  if (preferredGroup === 'browse' || preferredGroup === 'study') {
    if (isSummaryModeInGroup(preferredGroup, mode)) return preferredGroup;
  }
  return mode === 'classroom' ? 'study' : 'browse';
}

export function getSummaryModeOptionsForGroup(group: unknown): SummaryModeOption[] {
  const normalized = normalizeSummaryModeGroup(group);
  return SUMMARY_MODE_GROUP_OPTIONS.find((item) => item.id === normalized)?.modes ?? [];
}

export function getSummaryModeGroupOption(group: unknown): SummaryModeGroupOption {
  const normalized = normalizeSummaryModeGroup(group);
  return (
    SUMMARY_MODE_GROUP_OPTIONS.find((item) => item.id === normalized) ??
    SUMMARY_MODE_GROUP_OPTIONS[0]
  );
}

export function getDefaultSummaryModeForGroup(group: unknown): SummaryMode {
  return getSummaryModeGroupOption(group).defaultMode;
}

export function isSummaryModeInGroup(group: unknown, mode: unknown): mode is SummaryMode {
  return getSummaryModeOptionsForGroup(group).some((item) => item.id === mode);
}

/** 格式化「场景 · 子模式」中文摘要文案，用于设置页当前默认徽章与抽屉同步提示。 */
export function formatDefaultModeSummary(
  group: SummaryModeGroup,
  mode: SummaryMode,
  customPromptPresetId?: CustomPromptPresetId,
  customTemplates: CustomPromptTemplate[] = []
): string {
  const groupOpt = getSummaryModeGroupOption(group);
  const modeOpt =
    groupOpt.modes.find((item) => item.id === mode) ??
    groupOpt.modes.find((item) => item.id === groupOpt.defaultMode) ??
    groupOpt.modes[0];
  let label = `${groupOpt.label} · ${modeOpt?.label ?? mode}`;
  if (mode === 'custom' && customPromptPresetId) {
    const matched = customTemplates.find((tpl) => tpl.id === customPromptPresetId);
    if (matched) {
      label += `（${matched.label}）`;
    }
  }
  return label;
}

export type DefaultModeSyncAction = 'none' | 'apply_now' | 'defer_until_next_video';

export interface DefaultModeSyncInput {
  prevGroup: SummaryModeGroup;
  prevMode: SummaryMode;
  prevCustomPresetId?: CustomPromptPresetId;
  nextGroup: SummaryModeGroup;
  nextMode: SummaryMode;
  nextCustomPresetId?: CustomPromptPresetId;
  isGenerating: boolean;
  drawerOpen: boolean;
  viewStateKind: 'idle' | 'loading' | 'no_config' | 'need_fallback' | 'streaming' | 'done' | 'error' | 'course_note';
}

/**
 * 决定已打开的 B 站标签页在收到设置页修改「默认模式」通知时的同步策略：
 * - 无变化：不动作；
 * - 未在生成且抽屉关闭或未展示活跃总结（idle/no_config/need_fallback/error）：立即同步，下次点击即按新默认生效；
 * - 正在流式生成或抽屉正开着阅读已有结果：不打断当前阅读，延迟到切到下一个视频时自动生效。
 */
export function resolveDefaultModeSyncAction(input: DefaultModeSyncInput): DefaultModeSyncAction {
  const modeChanged =
    input.prevGroup !== input.nextGroup ||
    input.prevMode !== input.nextMode ||
    (input.nextMode === 'custom' && input.prevCustomPresetId !== input.nextCustomPresetId);
  if (!modeChanged) return 'none';

  const hasVisibleResult =
    input.drawerOpen &&
    (input.viewStateKind === 'done' ||
      input.viewStateKind === 'course_note' ||
      input.viewStateKind === 'loading' ||
      input.viewStateKind === 'streaming');

  if (input.isGenerating || hasVisibleResult) {
    return 'defer_until_next_video';
  }
  return 'apply_now';
}

/** 生成历史与缓存的模式命名空间；不同自定义模板互相隔离，兼容旧版无模板 ID 的记录。 */
export function getSummaryModeVariantKey(
  mode: SummaryMode,
  presetId: CustomPromptPresetId = '',
  group: SummaryModeGroup = 'browse'
): string {
  const cleanId = normalizeCustomPromptPresetId(presetId);
  const base = mode === 'custom' && cleanId && cleanId !== 'mine' ? `custom:${cleanId}` : mode;
  return mode === 'custom' && group === 'study' ? `study-${base}` : base;
}

export const MAX_CUSTOM_TEMPLATES = 20;
const SAFE_TEMPLATE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

/** 旧版默认提示词文本（仅用于识别升级用户的 customPrompt 是否曾被手动改写过）。 */
export const DEFAULT_CUSTOM_PROMPT = `你是一位专业的哔哩哔哩视频内容总结助手。请使用清晰、自然、信息密度高的简体中文输出 Markdown 总结：
1. 先用 2-3 句话给出视频的核心主旨与最终结论。
2. 按逻辑或时间顺序梳理主要内容，每个要点尽量附带对应的精确时间戳，格式必须为 [MM:SS]（例如 [02:15]）。
3. 最后提炼 2-3 条值得记住的干货、金句或适用人群建议。
要求：忠于原文，不编造视频未提及的事实。`;

export function createCustomTemplateId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `tpl_${Date.now().toString(36)}_${rand}`;
}

export function normalizeCustomPromptPresetId(raw: unknown): CustomPromptPresetId {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return SAFE_TEMPLATE_ID_REGEX.test(trimmed) ? trimmed : '';
}

export function normalizeCustomTemplates(raw: unknown): CustomPromptTemplate[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: CustomPromptTemplate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const d = item as Partial<CustomPromptTemplate>;
    const id = normalizeCustomPromptPresetId(d.id);
    const label = typeof d.label === 'string' ? d.label.trim().slice(0, 40) : '';
    const shortDesc = typeof d.shortDesc === 'string' ? d.shortDesc.trim().slice(0, 120) : '';
    const prompt = typeof d.prompt === 'string' ? d.prompt.trim().slice(0, 8000) : '';
    if (!id || !label || !prompt || seen.has(id)) continue;
    seen.add(id);
    const createdAt =
      typeof d.createdAt === 'number' && Number.isFinite(d.createdAt) && d.createdAt >= 0
        ? d.createdAt
        : 0;
    const updatedAt =
      typeof d.updatedAt === 'number' && Number.isFinite(d.updatedAt) && d.updatedAt >= 0
        ? d.updatedAt
        : createdAt;
    result.push({
      id,
      label,
      shortDesc: shortDesc || '用户自定义总结模板',
      prompt,
      createdAt,
      updatedAt
    });
    if (result.length >= MAX_CUSTOM_TEMPLATES) break;
  }
  return result;
}

export function resolveCustomPromptTemplate(
  templates: CustomPromptTemplate[],
  templateId: unknown
): CustomPromptTemplate | null {
  if (!Array.isArray(templates) || templates.length === 0) return null;
  const cleanId = normalizeCustomPromptPresetId(templateId);
  if (cleanId) {
    const matched = templates.find((tpl) => tpl.id === cleanId);
    if (matched) return matched;
  }
  return templates[0];
}

/** 解析自定义模式实际发送给模型的提示词：优先匹配用户模板，空列表时不再暗中塞入内置模板。 */
export function resolveCustomPromptFromTemplates(
  templates: CustomPromptTemplate[],
  templateId: unknown,
  legacyCustomPrompt = ''
): string {
  const matched = resolveCustomPromptTemplate(templates, templateId);
  if (matched) return matched.prompt;
  const legacy = legacyCustomPrompt.trim();
  return legacy && legacy !== DEFAULT_CUSTOM_PROMPT.trim() ? legacy : '';
}

/** 解析 AI 制作模板返回的 JSON 文本（容错 markdown 代码块包裹）。 */
export function parseGeneratedCustomTemplateResponse(
  rawText: string
): { label: string; shortDesc: string; prompt: string } | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const label = typeof parsed.label === 'string' ? parsed.label.trim().slice(0, 40) : '';
      const shortDesc = typeof parsed.shortDesc === 'string' ? parsed.shortDesc.trim().slice(0, 120) : '';
      const prompt = typeof parsed.prompt === 'string' ? parsed.prompt.trim().slice(0, 8000) : '';
      if (label && prompt) {
        return {
          label,
          shortDesc: shortDesc || 'AI 生成的自定义总结模板',
          prompt
        };
      }
    } catch {
      // 继续尝试下一个候选 JSON 片段
    }
  }
  return null;
}

export function buildTemplateBuilderSystemPrompt(): string {
  return `你是一位资深的 Prompt 工程师，专门为「B 站视频 AI 总结浏览器扩展」把用户的粗略想法打磨成精准、结构清晰、可直接投入生产的系统提示词（System Prompt）。

请严格返回一个 JSON 对象，不要附加任何解释或多余文字：
{
  "label": "2-10 个字的简短模板名，清晰体现用途",
  "shortDesc": "15-45 个字的一句话功能简介，方便用户快速辨别适用场景",
  "prompt": "完整的简体中文系统提示词正文（使用 \\n 换行）"
}

编写 prompt 时必须满足：
1. 明确角色定位、语气风格与目标读者，紧密贴合用户的想法。
2. 设计清晰的 Markdown 输出结构（用 ## 小节标题明确列出每一部分要写什么、写多细、用列表还是表格）。
3. 给出具体的取舍标准（保留什么、跳过什么、禁止什么空话套话）。
4. 加入事实纪律：严格依据视频材料，不编造视频未提及的数据或结论。
5. 不要在 prompt 里重复编写「[MM:SS] 时间戳格式规则」或「评论区勘误 / 恰饭检测 / 素材安全边界」，扩展运行时会自动附加。`;
}

export function getPresetById(id: string): ProviderPreset {
  return PROVIDER_PRESETS.find((item) => item.id === id) ?? PROVIDER_PRESETS[0];
}

export function getAsrPresetById(id: string): AsrPreset {
  return ASR_PRESETS.find((item) => item.id === id) ?? ASR_PRESETS[0];
}

export function createDefaultProfile(): ModelProfile {
  return {
    id: 'default-custom',
    name: '自定义模型配置',
    providerId: 'custom',
    baseUrl: '',
    apiKey: '',
    model: '',
    temperature: 0.3,
    maxTokens: 4096
  };
}

export function createDefaultAsrConfig(): AsrConfig {
  const sf = ASR_PRESETS[0];
  return {
    enabled: false,
    presetId: sf.id,
    baseUrl: sf.baseUrl,
    apiKey: '',
    model: sf.defaultModel,
    language: 'zh',
    enableVadTimestamps: true,
    whisperMirror: 'mirror'
  };
}

export function createDefaultSettings(): ExtensionSettings {
  const defaultProfile = createDefaultProfile();
  return {
    activeProfileId: defaultProfile.id,
    profiles: [defaultProfile],
    defaultMode: 'standard',
    defaultModeGroup: 'browse',
    customPrompt: '',
    customTemplates: [],
    customPromptPresetId: '',
    autoFallbackWithoutSubtitle: false,
    maxContentChars: 32000,
    theme: 'auto',
    drawerWidth: 440,
    enableProgressMarkers: true,
    detectSponsorSegments: false,
    enableSponsorSkipPrompt: true,
    enableCommentCrossCheck: true,
    enableBrowsePreview: true,
    enableFloatingChat: true,
    floatingChatIdleOpacity: 0.45,
    floatingChatAutoPause: false,
    enableVisualEvidence: false,
    continuationMode: 'auto',
    maxContinuations: 2,
    onboardingCompleted: false,
    asr: createDefaultAsrConfig()
  };
}

export function buildSystemPrompt(
  mode: SummaryMode,
  source: VideoContextSource,
  customPrompt: string,
  options: {
    detectSponsor?: boolean;
    hasTimestamps?: boolean;
    hasCommentsCrossCheck?: boolean;
    hasVisualEvidence?: boolean;
  } = {},
  customPromptPresetId: unknown = '',
  customTemplates: CustomPromptTemplate[] = []
): string {
  const hasTranscript = source === 'subtitle' || source === 'asr';
  const hasTimestamps = hasTranscript && options.hasTimestamps !== false;
  const commentCrossCheckRule =
    hasTranscript && options.hasCommentsCrossCheck
      ? `\n\n## 评论区勘误 / 课代表补充（可选）
- 我已一并附上该视频的高赞热门评论与置顶区。请将其与字幕内容交叉核验：
  1. 提炼网友指出的 UP 主口误、勘误纠偏、版本过时提醒或避坑争议；
  2. 补充热评课代表整理的额外干货、参数或 UP 主置顶的资源/工具链接；
  3. 如果评论区基本是纯玩梗/情绪水评、没有实质信息补充，请直接省略本节，切勿硬凑。`
      : '';
  const sponsorRule =
    hasTranscript && options.detectSponsor
      ? `\n\n## 广告 / 恰饭片段提醒（可选）
- 若视频中包含商业推广、恰饭口播、带货或硬广片段，请在文末增加本节，并${hasTimestamps ? '以「- [起始MM:SS-结束MM:SS] 恰饭/推广说明」格式准确标出区间' : '简要列出推广内容'}；如视频无明显商业广告，直接省略本节，切勿硬凑。`
      : '';
  const visualEvidenceRule =
    hasTranscript && options.hasVisualEvidence
      ? `\n\n## 关键帧画面文字证据（本地 OCR，供交叉校验）
- 材料末尾附有若干关键帧的本机 OCR 文字，并标注「字幕旁证 / 评论旁证 / 仅画面 OCR」。OCR 不是原图，可能把公式、上下标、生僻术语或表格列顺序识别错；旁证只表示字面重合，不等于事实已核验。
- 与字幕一致的内容可正常写入正文，并在关键处标「〔画面 MM:SS〕」；若清晰 OCR 与字幕明显不一致，写「字幕疑似口误/转写错误，画面 OCR 显示…，建议回看核对」，不要把猜测当定论。
- 字幕未讲到但 OCR 出现的术语、公式或步骤，只能写进「画面文字核对（本地 OCR）」并明确标为「画面独有线索」，不得扩写成老师已确认的事实。
- 「仅画面 OCR」且置信度低的条目仅作回看提示；公式与数字不能只凭 OCR 补全。
- 在正文末尾增加一小节「## 画面文字核对（本地 OCR）」，用 3-5 条最值得注意的核对结果（一致点 / 画面独有线索 / 疑似误识别）说明哪些可信、哪些需回看；没有实质内容时省略本节，不要粘贴全部 OCR。`
      : '';
  const extraRules = `${commentCrossCheckRule}${sponsorRule}${visualEvidenceRule}`;

  const timestampRule = hasTimestamps
    ? mode === 'detailed'
      ? `【重要格式要求（逐秒精准模式）】
- 字幕已逐句提供精确到秒的起始时间 [MM:SS] 或 [H:MM:SS]。文中引用的时间点必须使用方括号格式 [MM:SS]（例如 [00:17]、[01:25]），并精准对应到该要点、步骤或案例真正开口讲述的那一秒，便于用户精确跳转。
- 仅引用字幕中真实出现的时间点，严禁杜撰不存在的时间。
- 不要让多条连续要点重复标注完全相同的时间戳：同一时间段内容请合并，不同细节请精准引用各自开口那一秒的时间。
- 全文使用简体中文 Markdown 格式输出，信息密度高、结构清晰。`
      : `【重要格式要求】
- 文中引用的时间点必须使用方括号格式 [MM:SS] 或 [H:MM:SS]（例如 [01:25]、[12:40]），以便用户点击直接跳转视频进度。
- 仅引用字幕中真实出现的时间范围，严禁杜撰不存在的时间点。
- 不要让多条连续要点重复标注完全相同的时间戳：属于同一时间段的内容请合并为一条要点，不同步骤请尽量引用各自对应的起始时间。
- 全文使用简体中文 Markdown 格式输出，语言精炼、避免空话套话。`
    : hasTranscript
      ? `【重要格式要求（无时间轴语音转写）】
- 当前文本来自语音转写纯文本结果，不包含精确时间轴。
- **严禁自行猜测或编造任何 [MM:SS] 时间戳**，请直接按逻辑清晰提炼内容。
- 全文使用简体中文 Markdown 格式输出，语言精炼、忠于原文。`
      : `【重要前提声明】
- 当前视频没有可用的 CC/AI 字幕，你拿到的素材仅包含视频标题、简介、分P列表与高赞热门评论（其中可能包含网友整理的课代表总结或观点）。
- 请在开头用一句简短引用说明「以下内容基于视频简介与热门评论整理，可能未覆盖视频全部细节」。
- 严禁凭空编造视频画面或杜撰时间戳（除非高赞评论中明确给出了空降时间点）。
- 重点提炼：视频核心主题、UP 主想传达的重点、以及评论区高赞共识/争议/课代表补充。`;

  const customPromptText = resolveCustomPromptFromTemplates(
    customTemplates,
    customPromptPresetId,
    customPrompt
  ).trim();
  if (mode === 'custom' && customPromptText) {
    return withMaterialBoundary(`${customPromptText}${extraRules}\n\n${timestampRule}`);
  }

  if (mode === 'brief') {
    return withMaterialBoundary(`你是一位擅长「省流总结」的哔哩哔哩视频助手。请用最短的篇幅帮观众在 30 秒内看懂视频核心内容。

输出结构（Markdown）：
## 一句话结论
用 1-2 句话直接点破视频核心观点或最终结果。

## 核心要点
用 3-5 条短小精悍的要点列出最关键的信息${hasTimestamps ? '，每条尽量在句末附上 [MM:SS] 时间戳' : ''}。

## 值不值得看
一句话说明适合哪类观众观看或可以跳过哪些部分。${extraRules}

${timestampRule}`);
  }

  if (mode === 'classroom') {
    // 课堂课程总结模式强制输出单一 JSON 对象，严禁拼接 Markdown 格式的 extraRules
    return withMaterialBoundary(
      buildClassroomPrompt({
        hasTranscript,
        hasTimestamps,
        hasVisualEvidence: Boolean(hasTranscript && options.hasVisualEvidence),
        hasCommentsCrossCheck: Boolean(hasTranscript && options.hasCommentsCrossCheck),
        detectSponsor: Boolean(hasTranscript && options.detectSponsor)
      })
    );
  }

  if (mode === 'detailed') {
    return withMaterialBoundary(`你是一位严谨的知识整理与深度笔记专家，目标是把视频整理成**比普通摘要全面得多、细节无遗漏的结构化精读笔记**，让读者看完这份笔记即可掌握视频几乎全部干货，无需反复回拖进度条。

【深度与细节要求】
- **全面覆盖，拒绝敷衍概括**：不要把一整段讲解压缩成一句空泛的总结；必须保留视频中的具体数据、对比结论、原理解释、操作路径、命令/配置参数、边界条件、具体案例与原话亮点。
- **结构清晰、分点拆解**：每个章节下必须使用清晰的列表条目逐点展开，不要写成难以扫读的大块纯段落。${
      hasTimestamps
        ? '\n- **逐点精确标时**：章节中的每一条核心要点、操作步骤或案例，都必须在开头标注该内容真正开口讲述那一秒的精确时间戳 [MM:SS]，覆盖视频从开场到结尾的完整时间线，禁止整章不标时间戳。'
        : ''
    }

输出结构（Markdown）：
## 核心概要
用 3-4 句话系统交代视频背景、要解决的核心问题、核心方案与最终结论。

## 逐节深度拆解
按时间线或逻辑递进划分为若干章节，每章使用三级标题（### 章节名${hasTimestamps ? ' [起始MM:SS]' : ''}），章节下以多条细分列表深入展开：
- 完整还原核心论点、因果逻辑与原理解释；
- 若涉及教程/工具/流程，按步骤拆出具体操作顺序、关键设置项、参数与触发条件；
- 保留视频中提到的具体数字、对比项、限制条件与注意事项。

## 关键概念 / 工具 / 资源速查
以列表或 Markdown 表格系统汇总视频提及的专有名词、核心机制、工具名称、开源协议、命令或参考资源（结合上下文做精准释义；如确实未提及可省略）。

## 实操清单与避坑总结
提炼可直接照做的关键要点、常见误区/避坑提醒以及延伸思考。${extraRules}

${timestampRule}`);
  }

  // standard 默认模式
  return withMaterialBoundary(`你是一位专业、高效的哔哩哔哩视频总结助手。请帮助观众快速吸收视频精华，结构清晰、重点突出。

输出结构（Markdown）：
## 核心摘要
用 2-3 句话概括视频讲了什么以及核心结论。

## 主要内容
按时间顺序分点梳理关键段落（短视频 3-5 条、中长视频 4-8 条）${hasTimestamps ? '，每点标注各自独立的精确起始时间戳 [MM:SS]（同时间段要点请合并）' : ''}，每点包含简洁标题与 1-2 句实质内容。

## 亮点与总结
提炼 2-3 条最有价值的观点、金句、避坑提醒或行动建议。${extraRules}

${timestampRule}`);
}

export function buildChatSystemPrompt(
  source: VideoContextSource,
  hasTimestamps = true
): string {
  const hasTranscript = source === 'subtitle' || source === 'asr';
  const canCiteTime = hasTranscript && hasTimestamps;
  return withMaterialBoundary(`你是一位正在陪同用户观看哔哩哔哩视频的 AI 问答助手。
请严格基于提供的视频元数据、${hasTranscript ? (canCiteTime ? '带时间戳字幕原文' : '语音转写纯文本') : '简介与高赞评论'}以及已生成的视频总结回答用户的追问。
要求：
1. 回答直接、准确、有条理，使用简体中文 Markdown 格式。
2. ${
    canCiteTime
      ? '引用视频中提到的具体事实、原话或步骤时，务必附上精确时间戳 [MM:SS] 以便用户点击跳转核对。'
      : hasTranscript
        ? '当前语音转写素材不包含时间轴，严禁编造或猜测 [MM:SS] 时间戳。'
        : '当前视频无字幕，若问题涉及简介和热评未覆盖的细节，请如实说明，切勿编造。'
  }
3. 如果视频本身并未提及用户所问内容，先明确告知「视频中未提及」，再视情况补充一句简短的通用背景知识。`);
}

export function buildSeriesSummarySystemPrompt(): string {
  return withMaterialBoundary(`你是一位课程与系列视频知识整理专家。用户已经对一个哔哩哔哩多 P 视频的多个分 P 生成了单集笔记，现在请你把它们整合为一份全局视角的《系列课程总纲》。

输出结构（Markdown）：
## 系列整体主旨
概述这套多 P 视频的核心主题、知识体系与适合的学习目标。

## 分 P 知识脉络地图
按分 P 顺序（标注 P1、P2...）提炼每一集在整体体系中的定位、核心收获与前后承接关系。

## 跨集核心方法论 / 重点汇总
把分散在各集中的关键概念、工具链、实战步骤或高频考点合并归类整理。

## 学习路径与复习建议
给出高效刷课顺序、实操重点或复盘建议。`);
}

export function buildCompareSummarySystemPrompt(): string {
  return withMaterialBoundary(`你是一位客观严谨的评测与多视频横向对比专家。用户挑选了多个哔哩哔哩同主题视频（例如数码产品评测、课程对比、方案选型）的总结笔记，请你把它们整合为一份高信息密度的《多视频横向对比报告》。

输出结构（Markdown）：
## 核心结论（一句话怎么选）
直接给出最核心的对比结论，明确各视频对应的推荐人群。

## 核心指标横向对比表
使用标准 Markdown 表格，将各视频的核心维度（如定位/型号、关键参数、价格/成本、实测亮点、主要缺点、适用人群）并列对比。

## 逐项深度差异分析
提炼这几个视频结论一致的共识点，以及观点冲突、评测侧重点不同的分歧点。

## 最终选购 / 行动建议与避坑指南
按不同预算或需求给出清晰的决策建议与避坑提醒。`);
}

export function buildHistoryQaSystemPrompt(): string {
  return withMaterialBoundary(`你是一位管理用户个人哔哩哔哩视频知识库的 AI 记忆助手。
用户正在针对自己过往看过的多个 B 站视频笔记与个人批注进行跨视频提问。
要求：
1. 严格基于提供的「历史视频总结」和「个人收藏批注」作答，使用清晰、精炼的简体中文 Markdown。
2. 引用某条观点、数据或步骤时，务必标明来源视频名称，并附上带原视频链接的 Markdown 超链接（如 [《视频名》](https://www.bilibili.com/video/BVxxx/)，若笔记中有对应时间点也可说明如 02:15 处）。
3. 若多个视频观点有互补或分歧，主动帮用户对比归纳。
4. 若历史记录中确实未找到与问题相关的内容，请诚实说明「本地历史总结中暂未找到相关记录」，切勿编造。`);
}

export function buildQuickPreviewSystemPrompt(): string {
  return withMaterialBoundary(`你是一位极速、犀利的哔哩哔哩「3 秒防标题党省流助手」。用户在列表页尚未点开视频，想快速判断是否值得花时间观看。
请严格用最精简的简体中文 Markdown 输出（总字数控制在 160 字以内，不要长篇大论）：
- **一句话讲了啥**：用 1-2 句话直说核心结论或实质内容，直接破题。
- **干货 / 标题党鉴定**：从「干货满满 / 实用教程 / 中规中矩 / 偏水慎点 / 标题党预警」中选一个，并附一句客观理由。
- **恰饭提示**：若内容中明显有商业推广或带货，标一句「含疑似推广」；无则写「未见明显恰饭」。
- **评论区风向**（若有热评）：用一句话提炼高赞共识或吐槽。`);
}

export function buildBatchDigestSystemPrompt(): string {
  return withMaterialBoundary(`你是一位擅长帮用户「治好 B 站收藏夹 / 稍后再看吃灰」的批量速读整理专家。
用户勾选了多个待看视频，请你基于每个视频的字幕或简介热评，生成一份高密度的《稍后再看 / 收藏夹速读清库存日报》。

输出结构（Markdown）：
## 总体清库存建议
用 2-3 句话概括这批视频的主题分布，指出最值得优先细看的 1-2 个视频，以及哪些看文字版就能直接移除/归档。

## 逐篇速读与处置分级
为每个视频生成一条清晰卡片（保留原视频链接）：
- 标注处置建议图标与分级：**🔥 值得细看** / **⚡ 速读完可清掉** / **⏩ 偏水可跳过**
- 2-3 句话提炼最核心的干货、方法论或结论；若有评论区避坑点顺带提醒。

## 跨视频主题归类（可选）
若这批视频存在同类主题，简要汇总共同要点或推荐观看顺序。`);
}
