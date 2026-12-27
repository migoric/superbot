/**
 * 主代理直挂的只读本地文件读取菜单：只含 read_text_file（免审批只读）。
 * 独立成 provider 的原因：toolSources 只支持 provider 级引用，而 research-tools 整片含 bash（与 local-tools 的 bash 重名）。
 * 让 Router 在给纯文本 0 工具的 translator（信雅）派「翻译本地文件」前，直接免审批读出原文放入 text，
 * 不必借用带审批闸的 bash cat，也不必多派一趟 researcher 子代理。
 */
import { Tool } from '@migor/agentia';
import { ResearchTools } from './research-tools.js';

export class FileReadTools {
  private readonly inner = new ResearchTools();

  @Tool({
    name: 'read_text_file',
    description:
      '读取本机一个文本文件内容（带行号，支持 offset/limit 分页读大文件）。密钥、证书、.env 等敏感文件会被拒绝。给纯文本专员（如信雅翻译）准备本地文件原文，或自己核对单个已知文件内容时使用；批量找文件位置/搜关键词请派 researcher。',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件绝对路径（可写 ~ 开头的家目录路径）' },
        offset: { type: 'number', description: '从第几行开始读（1 起，默认 1）。大文件配合返回的下一行 offset 翻页' },
        limit: { type: 'number', description: '本次最多读取多少行（可选，不填按字符预算读满）' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    strict: true,
    metadata: { risk: 'read', sideEffect: 'none' },
  })
  async read_text_file(input: { path: string; offset?: number; limit?: number }): Promise<string> {
    return this.inner.read_text_file(input);
  }
}
