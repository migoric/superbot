/**
 * skill-store / trust-policy 损坏 JSON 隔离与防覆盖测试（零网络）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillStore, composeSkillMd } from '../src/runtime/skill-store.js';
import { TrustPolicyStore } from '../src/runtime/trust-policy.js';

const tmp = mkdtempSync(join(tmpdir(), 'sb-corrupt-guard-'));
try {
  // 1. SkillStore：store.json 损坏 -> 原文件隔离成 .corrupt-*.bak，后续写入新索引不覆盖损坏备份
  const skillDir = join(tmp, 'skills');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(skillDir, { recursive: true });
  const brokenText = '{ broken json !!! 原始现场不应被覆盖';
  writeFileSync(join(skillDir, 'store.json'), brokenText, 'utf8');
  const st = new SkillStore({ dir: skillDir });
  const baks = readdirSync(skillDir).filter((f) => f.startsWith('store.json.corrupt-') && f.endsWith('.bak'));
  assert.equal(baks.length, 1, '损坏 store.json 必须被改名隔离备份');
  assert.equal(readFileSync(join(skillDir, baks[0]!), 'utf8'), brokenText, '损坏备份内容保持原样');

  st.saveProposal({
    name: '隔离测试手艺',
    description: '验证损坏恢复后正常写入',
    content: composeSkillMd('隔离测试手艺', '验证损坏恢复后正常写入', '1. 先核对来源；2. 再按模板成稿；3. 最后自检格式。'),
    triggers: ['测试'],
    sourceTaskIds: ['task_corrupt_1'],
    distilledBy: 'llm',
  });
  // 二次打开新库能读到新提案，且损坏备份仍在
  const st2 = new SkillStore({ dir: skillDir });
  assert.equal(st2.list().some((s) => s.name === '隔离测试手艺'), true, '新索引正常落盘可读');
  assert.equal(readFileSync(join(skillDir, baks[0]!), 'utf8'), brokenText, '后续 persist 不会覆盖损坏备份文件');
  console.log('✓ skill-store 损坏 JSON 隔离备份与后续写入不覆盖原现场');

  // 2. TrustPolicyStore：损坏文件隔离 + 以空放权 fail-closed 启动 + 后续 save 不覆盖备份
  const trustFile = join(tmp, 'trust-policy.json');
  const trustBroken = '{"autoApprove":["screen_click" BROKEN';
  writeFileSync(trustFile, trustBroken, 'utf8');
  const tp = new TrustPolicyStore({ file: trustFile });
  assert.equal(tp.list().length, 0, '损坏放权配置绝不带着不明放权启动');
  tp.setAutoApprove('screen_click', true);
  const tBaks = readdirSync(tmp).filter((f) => f.startsWith('trust-policy.json.corrupt-') && f.endsWith('.bak'));
  assert.equal(tBaks.length, 1);
  assert.equal(readFileSync(join(tmp, tBaks[0]!), 'utf8'), trustBroken, 'trust-policy 损坏原文件已保留备份');
  const tp2 = new TrustPolicyStore({ file: trustFile });
  assert.ok(tp2.list().includes('screen_click'), '恢复后的正常放权写入可读');
  console.log('✓ trust-policy 损坏文件隔离 + fail-closed 空放权启动 + 备份不被覆盖');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
