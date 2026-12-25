/**
 * 主代理直挂的精简网页检索菜单：只含 web_search / fetch_webpage 两个免审批只读工具。
 * 独立成 provider 的原因：toolSources 只支持 provider 级引用，而 research-tools 整片含 bash（与 local-tools 的 bash 重名），
 * 拆开主菜单就能让主代理直接并行搜网页（快讯 30–60s 直出），不必为搜个网页去派慢子代理或用 bash 写爬虫。
 */
import { Tool } from '@migor/agentia';
import { ResearchTools } from './research-tools.js';

export class WebSearchTools {
  private readonly inner = new ResearchTools();

  @Tool({
    name: 'web_search',
    description:
      '按关键词做公开网页搜索，返回整理好的「标题 / 链接 / 摘要 / 时间」候选列表（无需先知道 URL）。查询词用 1–2 个核心词组合命中率最高（如「OpenAI 新模型」「Anthropic news」「DeepSeek 融资」），避免 3 个以上泛词导致只匹配首词；英文关键词查国际新闻时效性好。要查新闻、资料、产品动态时首选它；拿到候选后挑最相关的 1–2 篇原文用 fetch_webpage 精读或直接基于摘要成稿。',
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词（1–2 个核心词组合效果最佳，如「AI 新闻」或「OpenAI news」）' },
        max_results: { type: 'number', description: '返回候选条数（3–10，默认 8）' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async web_search(input: { query: string; max_results?: number }): Promise<string> {
    return this.inner.web_search(input);
  }

  @Tool({
    name: 'fetch_webpage',
    description:
      '精读一个已知的公开网页 URL 并提取纯文本正文（RSS/Atom 源自动整理成条目列表；同一 URL 5 分钟内自动用缓存副本）。先用 web_search 搜到具体文章链接后再用它打开原文；不要拿它反复抓搜索引擎结果页或猜测几十个 RSS 地址。',
    schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整的 https:// 或 http:// 链接' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async fetch_webpage(input: { url: string }): Promise<string> {
    return this.inner.fetch_webpage(input);
  }
}
