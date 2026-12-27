/**
 * 专员能力菜单单一事实源（修复深度评审 B1「专员菜单不正交」）。
 *
 * 四个纯文本 @SubAgent 对应四条正交通道，能力菜单与 system 工具说明由同一份菜单生成，
 * 绝不允许「菜单里没挂某工具、prompt 却告诉模型有」或「换皮不换工具」：
 * - research（知微）：找事实 —— 网页检索/精读 + 本地检索/只读 bash + 技能 SOP；
 * - writer（主笔）：基于素材成稿 —— 本地素材读取与 git 改动 + 技能 SOP；不挂网页检索与 bash，联网调研由前置 researcher 或 Router 完成；
 * - translator（信雅）：纯文本语言映射 —— 0 工具，输入 text 即全部素材；
 * - delegate（自建助手）：自定义 SOP 纯文本成稿 —— 仅技能 SOP 工具，不读本机文件、不跑 bash、不抓网页（与 README「自建专员只做纯文本工作」一致）。
 *
 * agentia `tools` 支持 `'provider/工具名'` 能力级引用，装配期（createApp）即校验工具名存在。
 */
export const LOCAL_MATERIAL_TOOL_REFS = [
  'research-tools/find_files',
  'research-tools/search_text',
  'research-tools/read_text_file',
  'research-tools/list_directory',
  'research-tools/git_changes',
] as const;

export const WEB_RESEARCH_TOOL_REFS = [
  'research-tools/web_search',
  'research-tools/fetch_webpage',
] as const;

export const SKILL_SOP_TOOL_REFS = ['skill-tools/list_skills', 'skill-tools/load_skill'] as const;

export const READONLY_BASH_TOOL_REF = 'research-tools/bash' as const;

export type WorkerChannel = 'research' | 'writer' | 'translator' | 'delegate';

export const WORKER_TOOL_MENUS: Record<WorkerChannel, readonly string[]> = {
  research: [...WEB_RESEARCH_TOOL_REFS, ...LOCAL_MATERIAL_TOOL_REFS, READONLY_BASH_TOOL_REF, ...SKILL_SOP_TOOL_REFS],
  writer: [...LOCAL_MATERIAL_TOOL_REFS, ...SKILL_SOP_TOOL_REFS],
  translator: [],
  delegate: [...SKILL_SOP_TOOL_REFS],
};

/** Router system 中描述各纯文本子代理能力边界的行，与上方菜单单源维护（防止 Router 菜单宣传与子代理实际挂载漂移） */
export const ROUTER_WORKER_SUMMARY_LINES: readonly string[] = [
  '- researcher 专员（找事实通道）：查资料、深度调研、找本机文件、搜文件内容、读本地材料、汇总 git 改动（挂 web_search / fetch_webpage / find_files / search_text / read_text_file / list_directory / git_changes / 只读 bash 与技能 SOP）。派网页调研让它自己用 web_search，不要指定一串 RSS 地址逐个抓。',
  '- writer 专员（素材成稿通道）：把已有素材写成成品文本（邮件、摘要、周报、润色；只读本地素材文件与 git 改动，不挂网页检索或 bash——需要外部事实时你先查清或先派 researcher 再把素材放进 brief）。',
  '- translator 专员（纯文本翻译通道）：翻译与译成目标语言润色（纯文本通道不挂工具，text 里必须直接带原文文本而非本地文件路径；用户给文件路径时你先自己用 read_text_file 读出原文再放入 text）。',
  '- delegate 专员（自建助手纯文本 SOP 通道）：把纯文本活交给用户新建的助手，botId 取自下方名单；只加载技能 SOP，不能读本地文件、跑命令或抓网页。',
];

const TOOL_BLURBS: Record<string, string> = {
  'research-tools/web_search': 'web_search（关键词网页搜索，返回标题/链接/摘要候选，查网页资料首选）',
  'research-tools/fetch_webpage': 'fetch_webpage（精读已知网页正文，RSS 自动整理为条目）',
  'research-tools/find_files': 'find_files（按文件名子串/glob 全盘或指定目录找文件位置，首选）',
  'research-tools/search_text': 'search_text（搜文件内容，支持 ignore_case/include/regex，返回绝对路径:行号）',
  'research-tools/read_text_file': 'read_text_file（读文本，支持 offset/limit 行号分页）',
  'research-tools/list_directory': 'list_directory（看单层目录，含隐藏项）',
  'research-tools/git_changes': 'git_changes（git 近期提交与未提交改动）',
  'research-tools/bash': 'bash（只读沙箱 bash，可组合 find/grep/mdfind/ls/git log 等只读命令，禁写文件禁联网）',
  'skill-tools/list_skills': 'list_skills（查已授权技能简介）',
  'skill-tools/load_skill': 'load_skill（读取技能步骤全文，只读免审批）',
};

/** 由挂载菜单生成工具使用说明：未挂载的工具绝不出现在 prompt 中 */
export function toolGuidanceFor(menu: readonly string[], channel: WorkerChannel): string[] {
  if (menu.length === 0) {
    return ['本次通道为纯文本映射：未挂载任何工具，不要尝试调用工具或读取文件；只基于输入中给出的文本直接作答。'];
  }
  const has = (ref: string) => menu.includes(ref);
  const blurbs = menu.map((r) => TOOL_BLURBS[r]).filter((x): x is string => Boolean(x));
  const out = [`可用工具（仅限以下清单，未列出的工具一律未挂载）：${blurbs.join('、')}。`];
  if (channel === 'writer') {
    out.push(
      '本通道只处理本地素材与 git 改动，未挂载 web_search / fetch_webpage / bash：brief 与本地素材未提供的事实留空或标「待补」，不要凭想象补写，也不要假装联网查证。拿不准素材在哪个文件时优先一次 find_files 或 search_text 定位再 read_text_file 读取。',
      '按需加载技能：涉及特定领域流程时可先 list_skills 查简介再 load_skill 读步骤。',
    );
  } else if (channel === 'delegate') {
    out.push(
      '本通道为纯文本助手：只能加载技能 SOP 指南辅助成稿；背景与素材以交来的任务文本为准，不要尝试读取本机文件、执行命令或抓取网页（未挂载这些工具）。技能总调用控制在 2 次以内。',
    );
  } else {
    out.push(
      has('research-tools/bash')
        ? '找文件/找代码位置/搜某句话在哪个文件里：优先一次 find_files 或 search_text（或 bash 的 find/grep 组合）直接搜，不要靠猜目录反复 list_directory；拿到绝对路径后再用 read_text_file 按行读取。'
        : '找文件/搜内容优先一次 find_files 或 search_text 定位，再 read_text_file 按行读取。',
      '凡是涉及真实网页、用户给的本地路径、或「工作区/git 改动汇总」，必须先调对应工具拿到真实材料再作答；纯概念推理题可以不调用。工具报错或提示「结果未列全」时如实报告范围与未搜全的事实，不要假装搜遍了全盘。按需加载技能：涉及特定领域流程时可先 list_skills 查简介再 load_skill 读步骤。',
    );
  }
  return out;
}
