/**
 * 只读 bash 内核沙箱探活与 fail-closed 回归（离线、零 token）：
 *   npx tsx test/sandbox-probe.ts
 *
 * 修复背景：旧实现仅用 existsSync('/usr/bin/sandbox-exec') 判定沙箱可用，
 * 在二进制存在但内核拒绝 sandbox_apply 的 macOS 环境下不降级也不拒绝，
 * 导致只读 bash 恒返回 71 / Operation not permitted，命令从未真正执行。
 * 本用例验证：探活结果与执行行为严格一致，不可用时明确 fail-closed，
 * 写探针绝不落盘，且顶层（readOnly=false）bash 不受影响。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const {
  probeReadOnlySandbox,
  __resetSandboxProbeForTest,
  runBashSafeDetailed,
  runBashSafe,
} = await import('../src/tools/shell-runner.js');

const tmp = mkdtempSync(join(tmpdir(), 'sb-sandbox-probe-'));
try {
  const probe1 = await probeReadOnlySandbox();
  const probe2 = await probeReadOnlySandbox();
  assert.equal(probe1, probe2, '探活结果应被缓存且幂等');
  __resetSandboxProbeForTest();
  assert.equal(await probeReadOnlySandbox(), probe1, '清空缓存后真实探活结果应保持一致');

  const probeFile = join(tmp, 'must-not-exist.txt');
  const writeCmd = `echo pwned > "${probeFile}"`;

  const read = await runBashSafeDetailed({ command: 'echo ok' }, { readOnly: true });
  const write = await runBashSafeDetailed({ command: writeCmd }, { readOnly: true });
  assert.equal(existsSync(probeFile), false, '只读 bash 无论沙箱是否可用都绝不能写出文件');

  if (probe1) {
    assert.equal(read.code, 0, '沙箱可用时只读 echo 应正常返回 0');
    assert.match(read.text, /ok/, '沙箱可用时应返回真实命令输出');
    assert.equal(typeof write.blockedReason, 'undefined', '沙箱可用时写命令由内核拦截而非前置拒绝');
    assert.notEqual(write.code, 0, '沙箱可用时写命令应被内核拒绝');
    assert.match(write.text, /Operation not permitted|Read-only file system|Permission denied/);
    console.log('✓ 内核只读沙箱可用：只读命令正常、写盘由内核拦截');
  } else {
    assert.equal(read.code, null, '沙箱不可用时不得执行任何只读 bash 命令');
    assert.equal(read.text, '', '沙箱不可用时不得返回伪造的命令输出');
    assert.match(read.blockedReason ?? '', /无法启用内核只读沙箱/);
    assert.match(await runBashSafe({ command: 'echo ok' }, { readOnly: true }), /已被只读护栏拦截/);
    assert.match(write.blockedReason ?? '', /无法启用内核只读沙箱/);
    console.log('△ 内核只读沙箱不可用：已验证 fail-closed 拒绝路径（无弱降级执行）');
  }

  const top = await runBashSafeDetailed({ command: 'echo top-ok' }, { readOnly: false });
  assert.equal(top.code, 0, '顶层 bash（审批闸之外）不受只读沙箱探活影响');
  assert.match(top.text, /top-ok/);
  console.log('✓ 探活幂等、fail-closed 与顶层 bash 隔离全部通过');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
