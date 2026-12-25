import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';

/**
 * 内置专员昵称规范与 @ 旧名别名兼容回归：
 * - 新名统一二字雅称，脱离「小研/小墨」叠字昵称；
 * - 老用户手打的 @小研 / @小码 等历史习惯与模板仍能正确点名到对应 botId，且标题剥离干净。
 */

const dir = mkdtempSync(join(tmpdir(), 'sb-bot-names-'));
process.env.SUPERDESK_BOTS = join(dir, 'bots.json');
process.env.SUPERDESK_BOT_OVERRIDES = join(dir, 'bot-overrides.json');

const { listBots } = await import('../src/bots/bots.js');
const { resolveMention, stripMention } = await import('../src/bots/rules.js');

try {
  const bots = listBots();
  const byId = Object.fromEntries(bots.map((b) => [b.id, b]));

  assert.equal(byId.research.name, '知微');
  assert.equal(byId.writer.name, '主笔');
  assert.equal(byId.ops.name, '妙手');
  assert.equal(byId.coder.name, '鲁班');
  assert.equal(byId.translator.name, '信雅');

  // 职能副标签保持不变，便于一眼看懂分工
  assert.equal(byId.research.role, '调研分析');
  assert.equal(byId.coder.role, '写代码');

  // 新名字 @ 点名与剥离
  const newMention = resolveMention('@知微 帮我对比一下方案 A 和 B', bots);
  assert.equal(newMention?.id, 'research');
  assert.equal(stripMention('@知微 帮我对比一下方案 A 和 B', newMention), '帮我对比一下方案 A 和 B');

  // 旧昵称 @ 别名全部仍能解析到同一个 bot，且剥离时不残留
  const legacyCases: Array<[string, string]> = [
    ['小研', 'research'],
    ['小墨', 'writer'],
    ['小操', 'ops'],
    ['小码', 'coder'],
    ['小翻', 'translator'],
  ];
  for (const [oldName, id] of legacyCases) {
    const text = `@${oldName} 以后交付先给结论`;
    const hit = resolveMention(text, bots);
    assert.equal(hit?.id, id, `旧昵称 @${oldName} 应指向 ${id}`);
    assert.equal(stripMention(text, hit), '以后交付先给结论', `@${oldName} 剥离后不应残留`);
  }

  // id 点名同样兼容
  assert.equal(resolveMention('@coder 修一下这个报错', bots)?.id, 'coder');

  console.log('bot-names OK：新昵称全部生效，5 个旧昵称 @ 别名与剥离全部兼容');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
