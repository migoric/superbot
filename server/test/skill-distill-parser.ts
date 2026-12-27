/**
 * skill-distill 纯 Markdown 解析与无模板草稿纪律测试（零网络）。
 */
import assert from 'node:assert/strict';
import { parseMarkdownSkillDraft } from '../src/runtime/skill-distill.js';

let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, `断言失败：${name}`);
  passed += 1;
  console.log(`✓ ${name}`);
}

const longBody = '## 标准执行步骤\n1. 先列出本周已交付事项并逐项核对原始任务链接与完成时间。\n2. 按业务影响面与紧急程度排序输出三条核心结论。\n3. 未核实的数字与来源必须明确标注核实状态，不得编造。\n4. 最后按固定模板输出风险与下周计划各两条。\n';

{
  const p = parseMarkdownSkillDraft(`\`\`\`markdown\n# 周报提炼手艺\n适用：撰写周度工作总结\n${longBody}\`\`\``, '兜底名', '兜底描述');
  ok('剥离代码围栏并提取标题、适用说明与正文', Boolean(p && p.name === '周报提炼手艺' && p.description === '撰写周度工作总结' && p.body.includes('标准执行步骤') && !p.body.includes('适用：')));
}
{
  const p = parseMarkdownSkillDraft(longBody, ' 周报兜底名 ', '兜底描述');
  ok('无标题纯正文 Markdown 用兜底名且不丢正文', Boolean(p && p.name === '周报兜底名' && p.body.length >= 80));
}
{
  ok('正文不足 80 字时拒绝生成（不硬凑占位草稿）', parseMarkdownSkillDraft('# 短技能\n适用：测试\n只有一句话。', '兜底', '兜底') === null);
  ok('空文本返回 null', parseMarkdownSkillDraft('   ', '兜底', '兜底') === null);
}
ok('标题与描述中的换行与 frontmatter 分隔线被清洗', (() => {
  const p = parseMarkdownSkillDraft(`名称：坏---名字\n换行\n\n${longBody}`, '兜底', '兜底');
  return Boolean(p && !p.name.includes('\n') && !p.name.includes('---'));
})());

console.log(`\n${passed}/${passed} 项 skill-distill Markdown 解析测试通过`);
