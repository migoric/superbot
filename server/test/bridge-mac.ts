/**
 * 本机执行桥（Mac Accessibility）真实集成回归：
 *   npx tsx test/bridge-mac.ts
 * 不经过模型与网络，直接驱动真实原生窗口验证 snapshot / click / setText / 失效 id 保护。
 * 测试结束恢复原先前台应用并清理临时文件与测试窗口。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { MacBridge, localBridgeAvailable } from '../src/bridge/mac.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function shQuiet(cmd: string, args: string[]): boolean {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

if (!localBridgeAvailable() || (process.env.CI && process.env.SUPERDESK_GUI_TESTS !== '1')) {
  console.log('跳过：计算器跨应用真实点击测试需要本机交互式图形会话与辅助功能授权（CI 无头环境自动跳过；本机可设 SUPERDESK_GUI_TESTS=1 显式开启）');
  process.exit(0);
}

const bridge = new MacBridge();
const origApp = (await bridge.snapshot()).app;

try {
  // 1. 快照：按中文别名切换并激活计算器
  const s0 = await bridge.snapshot('计算器');
  assert.equal(s0.app === '计算器' || s0.app === 'Calculator', true, `前台应为计算器，实际 ${s0.app}`);
  assert.ok(s0.items.length >= 15, `计算器按钮数量异常：${s0.items.length}`);
  assert.ok(s0.items.every((i) => /^e\d+$/.test(i.id)), '元素 id 应为 eXX 格式');

  // 2. 点击：7 + 5 = → 屏幕可见文字含 12
  const findBtn = (labels: string[], snap = s0) => {
    const hit = snap.items.find((i) => i.role === 'AXButton' && labels.includes(i.title ?? ''));
    assert.ok(hit, `找不到按钮 ${labels.join('/')}`);
    return hit!.id;
  };
  await bridge.click(findBtn(['全部清除', 'AC', 'C']));
  await sleep(120);
  for (const labels of [['7'], ['加', '+'], ['5'], ['等于', '=']]) {
    const r = await bridge.click(findBtn(labels));
    assert.equal(r.ok, true, `点击 ${labels[0]} 失败：${r.error ?? ''}`);
    await sleep(150);
  }
  const sAfter = await bridge.snapshot('计算器');
  assert.ok(sAfter.rev! > s0.rev!, '每次快照 rev 应递增');
  assert.ok((sAfter.texts ?? []).includes('12'), `计算结果应为 12，屏幕文字为 ${JSON.stringify(sAfter.texts)}`);
  await bridge.click(findBtn(['全部清除', 'AC', 'C'], sAfter));
  console.log('✓ 计算器跨应用激活 + 4 次真实点击 7+5=12 并读回结果');

  // 3. 写入：TextEdit 临时文件 setText 后读回一致
  const tmpFile = `/tmp/superbot-bridge-test-${process.pid}.txt`;
  const wasTextEditRunning = shQuiet('pgrep', ['-x', 'TextEdit']);
  writeFileSync(tmpFile, '初始');
  try {
    assert.equal(shQuiet('open', ['-a', 'TextEdit', tmpFile]), true);
    await sleep(1400);
    const st = await bridge.snapshot('TextEdit');
    const ta = st.items.find((i) => i.role === 'AXTextArea');
    assert.ok(ta, 'TextEdit 窗口应包含 AXTextArea');
    const text = `妙手写入成功：蓝莓 7391 (${process.pid})`;
    const wr = await bridge.setText(ta!.id, text);
    assert.equal(wr.ok, true, `setText 失败：${wr.error ?? ''}`);
    await sleep(300);
    const st2 = await bridge.snapshot('TextEdit');
    const cur = st2.items.find((i) => i.id === ta!.id)?.value;
    assert.ok(cur?.includes(text), `写入后文本不一致：${cur ?? '空'}`);
    console.log('✓ TextEdit setText 中文混合文本写入并读回一致');

    // 4. 失效 id 保护：旧快照之外的 id 返回 ok:false 不崩溃
    const bad = await bridge.click('e99_nonexistent');
    assert.equal(bad.ok, false);
    assert.ok((bad.error ?? '').length > 0);
    console.log('✓ 失效元素 id 保护性返回错误说明');
  } finally {
    shQuiet('osascript', [
      '-e',
      `tell application "TextEdit" to close (every document whose name is "${tmpFile.split('/').pop()}") saving no`,
    ]);
    if (!wasTextEditRunning) {
      shQuiet('osascript', ['-e', 'tell application "TextEdit" to quit saving no']);
    }
    rmSync(tmpFile, { force: true });
  }
} finally {
  // 尽量恢复测试前的前台应用，不打扰用户当前工作
  await bridge.snapshot(origApp).catch(() => {});
  bridge.dispose();
}
