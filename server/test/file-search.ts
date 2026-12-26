/**
 * 文件搜索与 bash 工具链测试（离线、零 token）：
 *   npx tsx test/file-search.ts
 *
 * 覆盖：
 * 1. read_text_file 行号分页 / 未读完提示 / 敏感文件护栏；
 * 2. list_directory 默认含隐藏项、真实总数与显式截断提示；
 * 3. find_files 子串与 glob 搜索、隐藏目录命中、显式「结果未列全」提示；
 * 4. search_text 忽略大小写 / 正则 / include 过滤 / 中文文件名（git core.quotepath）/ 单文件搜索 / .env 不外泄；
 * 5. 只读 bash（内核 sandbox-exec）：正常管道命令可用，写文件/删文件/联网/读 .env 与私钥全被拦截，超时可控、不误伤 `grep security`；
 * 6. 工具装配边界：Router 顶层 bash（approval='required'）与 research-tools 只读 bash（免审批）命名空间隔离不冲突。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, SystemPrompt } from '@migor/agentia';
import {
  ResearchTools,
  findFilesSafe,
  listDirectorySafe,
  readTextFileSafe,
  searchTextSafe,
} from '../src/workers/research-tools.js';
import { probeReadOnlySandbox } from '../src/tools/shell-runner.js';
import { LocalTools } from '../src/workers/tools.js';
import { providers } from '../src/router/registry.js';
import { buildRouter, ROUTER_SYSTEM } from '../src/router/router.js';

const D = mkdtempSync(join(tmpdir(), 'sb-file-search-test-'));
const SUB = join(D, 'src');
const HIDDEN_DIR = join(D, '.hidden-dir');
const DOCS = join(D, 'docs', 'nested');
mkdirSync(SUB, { recursive: true });
mkdirSync(HIDDEN_DIR, { recursive: true });
mkdirSync(DOCS, { recursive: true });

try {
  // ---------- 准备素材 ----------
  const lines = Array.from({ length: 500 }, (_, i) => `第 ${i + 1} 行 普通内容`);
  lines[299] = '第 300 行 特别暗号蓝鲸鱼XYZ';
  writeFileSync(join(D, 'long-notes.txt'), lines.join('\n'), 'utf8');
  writeFileSync(join(D, '.hidden-file'), '隐藏文件内容', 'utf8');
  writeFileSync(join(D, '.env'), 'API_KEY=SUPER_SECRET_ENV_VALUE_123\nComputeTotal=SUPER_SECRET_ENV_VALUE_123\n', 'utf8');
  writeFileSync(join(DOCS, '2026年度财务报告-final.pdf'), 'pdf-placeholder', 'utf8');
  writeFileSync(join(HIDDEN_DIR, '会议备忘.md'), '会议备忘：预算评审与排期\n', 'utf8');
  writeFileSync(join(SUB, 'a.ts'), 'export function ComputeTotal() {\n  return 42;\n}\n', 'utf8');
  writeFileSync(join(SUB, 'b.md'), 'ComputeTotal 的用法说明\ncomputeTotal 小写形式\n', 'utf8');
  writeFileSync(join(SUB, '中文模块.ts'), 'const 标记词 = "龙腾虎跃节点";\n', 'utf8');

  // ---------- 1. read_text_file 分页与护栏 ----------
  {
    const rt = new ResearchTools();
    const mid = await rt.read_text_file({ path: join(D, 'long-notes.txt'), offset: 296, limit: 8 });
    assert.ok(mid.includes('第 296 行'), '应从 offset 指定行开始');
    assert.ok(mid.includes('特别暗号蓝鲸鱼XYZ'), '应包含第 300 行目标内容');
    assert.ok(mid.includes('第 303 行'), 'limit=8 应覆盖到 303 行');
    assert.ok(!mid.includes('第 304 行\t'), 'limit=8 不应包含第 304 行');
    assert.ok(mid.includes('500 行；') && mid.includes('未读完') && mid.includes('offset=304'), `分页结果必须提示未读完并给出下一页 offset：${mid.slice(0, 120)}`);

    const first = await rt.read_text_file({ path: join(D, 'long-notes.txt'), limit: 5 });
    assert.ok(first.includes('offset=6') && !first.includes('第 6 行 普通内容'), '第一页翻页提示应准确指向第 6 行');
    const hiddenRead = await rt.read_text_file({ path: join(D, '.hidden-file') });
    assert.ok(hiddenRead.includes('隐藏文件内容'), '已知精确路径时隐藏文件可读');
    await assert.rejects(() => rt.read_text_file({ path: join(D, '.env') }), /凭据安全/);
    await assert.rejects(() => rt.read_text_file({ path: '/etc/passwd' }), /凭据安全/);
    await assert.rejects(() => rt.read_text_file({ path: join(D, 'no-such-file.txt') }), /不存在/);
    console.log('✓ read_text_file：行号分页、未读完提示、隐藏文件读取与敏感文件拒绝均正常');
  }

  // ---------- 2. list_directory 隐藏项与真实截断 ----------
  {
    const ls = listDirectorySafe(D);
    assert.ok(ls.includes('[文件] .env') && ls.includes('.hidden-file') && ls.includes('.hidden-dir'), '默认应展示隐藏文件与隐藏目录');
    assert.ok(ls.includes('共 6 项，本次显示 6 项'), `应报告真实总条数：${ls.split('\n')[0]}`);

    const manyDir = join(D, 'many');
    mkdirSync(manyDir, { recursive: true });
    for (let i = 0; i < 35; i++) writeFileSync(join(manyDir, `f-${String(i).padStart(3, '0')}.txt`), 'x', 'utf8');
    const capped = listDirectorySafe(manyDir, { max_items: 20 });
    assert.ok(capped.includes('共 35 项，本次显示 20 项') && capped.includes('⚠️ 结果未列全') && capped.includes('还有 15 项'), '目录截断必须明确提示剩余条数');
    console.log('✓ list_directory：默认含隐藏项、真实总数与未列全警告正常');
  }

  // ---------- 3. find_files ----------
  {
    const byName = await findFilesSafe({ pattern: '财务报告', path: D });
    assert.ok(byName.includes(join(DOCS, '2026年度财务报告-final.pdf')), 'find_files 子串搜索应递归找到深层 PDF');

    const globFind = await findFilesSafe({ pattern: '*.md', path: D });
    assert.ok(globFind.includes(join(HIDDEN_DIR, '会议备忘.md')), 'find_files 默认应搜到隐藏目录里的 md 文件');

    const noHidden = await findFilesSafe({ pattern: '*.md', path: D, include_hidden: false });
    assert.ok(!noHidden.includes('会议备忘.md'), 'include_hidden=false 时不应列出隐藏目录里的文件');

    const manyDir = join(D, 'many');
    for (let i = 0; i < 12; i++) writeFileSync(join(manyDir, `report-2026-${i}.log`), 'log', 'utf8');
    const capped = await findFilesSafe({ pattern: 'report-*.log', path: manyDir, max_results: 5 });
    assert.ok(capped.includes('显示前 5 个') && capped.includes('⚠️ 结果未列全'), 'find_files 达上限时必须显式提示未列全');

    const none = await findFilesSafe({ pattern: '绝不可能存在的文件_qzxv_987', path: manyDir });
    assert.ok(none.includes('没有找到匹配'), '零匹配应明确说明');
    console.log('✓ find_files：子串/glob/隐藏目录搜索与截断提示正常');
  }

  // ---------- 4. search_text（非 git 的 grep 路径 + git grep 路径） ----------
  {
    // 非 git 目录 → 系统 grep 分支
    const nonGitHits = await searchTextSafe({ pattern: 'ComputeTotal', path: D, include: '*.ts,*.md' });
    assert.ok(nonGitHits.includes(`${join(SUB, 'a.ts')}:1:`), 'search_text 应返回绝对路径与行号');
    assert.ok(nonGitHits.includes(`${join(SUB, 'b.md')}:1:`), '逗号分隔 include 多后缀应生效');
    assert.ok(!nonGitHits.includes('SUPER_SECRET_ENV_VALUE_123') && !nonGitHits.includes('.env'), '.env 内容绝不可出现在搜索结果里');

    const ci = await searchTextSafe({ pattern: 'computetotal', path: D, ignore_case: true, include: '*.ts' });
    assert.ok(ci.includes('a.ts:1:'), 'ignore_case=true 应匹配大小写不同的函数名');

    const hiddenFalse = await searchTextSafe({ pattern: 'ComputeTotal', path: D });
    assert.ok(!hiddenFalse.includes('.hidden-dir'), 'search_text 默认不含隐藏目录');

    // 初始化 git 仓库 → git grep 分支 + .gitignore 尊重 + 中文文件名
    execFileSync('git', ['init', '-q'], { cwd: D });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: D });
    execFileSync('git', ['config', 'user.name', 'test'], { cwd: D });
    writeFileSync(join(D, '.gitignore'), 'ignored.log\nmany/\n', 'utf8');
    writeFileSync(join(D, 'ignored.log'), 'ComputeTotalIgnoredInLog\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: D });

    const gitHits = await searchTextSafe({ pattern: 'ComputeTotal', path: D, include: '*.ts,*.md' });
    assert.ok((gitHits.includes('git grep') || gitHits.includes('ripgrep')) && gitHits.includes('a.ts:1:'), `git 仓库内应走 ripgrep 或 git grep 引擎：${gitHits.slice(0, 200)}`);

    const ignored = await searchTextSafe({ pattern: 'ComputeTotalIgnoredInLog', path: D });
    assert.ok(!ignored.includes('ignored.log:1'), 'git grep 默认不应搜进被 .gitignore 忽略的文件');

    const zh = await searchTextSafe({ pattern: '龙腾虎跃节点', path: D });
    assert.ok(zh.includes('中文模块.ts:1:'), `中文文件名不应被 git 转义成八进制（core.quotepath=false）：${zh}`);

    const re = await searchTextSafe({ pattern: 'Compute[A-Za-z]+\\(\\)', path: D, regex: true });
    assert.ok(re.includes('ComputeTotal()'), '正则模式应正常工作');
    await assert.rejects(() => searchTextSafe({ pattern: '[unclosed', path: D, regex: true }), /正则表达式不合法/);

    const capped = await searchTextSafe({ pattern: '普通内容', path: D, max_results: 3 });
    assert.ok(capped.includes('⚠️ 结果未列全'), '内容搜索超上限必须提示未列全');

    const singleFile = await searchTextSafe({ pattern: '蓝鲸鱼XYZ', path: join(D, 'long-notes.txt') });
    assert.ok(singleFile.includes('long-notes.txt:300:'), 'path 指向单个文件时应精确搜该文件');

    const injected = await searchTextSafe({ pattern: '$(touch SEARCH_INJECTION_PWNED)', path: D });
    assert.ok(injected.includes('没有找到匹配') && !existsSync(join(D, 'SEARCH_INJECTION_PWNED')), 'pattern 含 shell 元字符不得触发命令注入');
    console.log('✓ search_text：grep / git grep / 忽略大小写 / 正则 / include / 中文路径 / 防注入 / 截断提示全部通过');
  }

  // ---------- 5. 只读 bash 内核沙箱（或 fail-closed 拒绝路径） ----------
  {
    const rt = new ResearchTools();
    if (!(await probeReadOnlySandbox())) {
      const denied = await rt.bash({ command: 'echo pwned > failclosed-probe.txt && cat .env', cwd: D });
      assert.ok(denied.includes('已被只读护栏拦截') && denied.includes('无法启用内核只读沙箱'), `内核沙箱不可用时必须 fail-closed 明确拒绝：${denied}`);
      assert.equal(existsSync(join(D, 'failclosed-probe.txt')), false, 'fail-closed 路径绝不能写出文件');
      assert.ok(!denied.includes('SUPER_SECRET_ENV_VALUE_123'), 'fail-closed 路径绝不能读出 .env 密钥');
      console.log('△ 只读 bash 内核沙箱不可用 → 已验证 fail-closed 拒绝路径（无降级执行）');
    } else {
      const ok = await rt.bash({ command: 'cat src/a.ts | grep ComputeTotal', cwd: D });
      assert.ok(ok.includes('退出码 0') && ok.includes('ComputeTotal'), `只读 bash 管道命令应正常执行：${ok}`);

      const writeAttempt = await rt.bash({ command: 'echo pwned > bash-pwn.txt && touch src/created.txt && rm -f src/a.ts', cwd: D });
      assert.ok(!existsSync(join(D, 'bash-pwn.txt')), '只读 bash 用 > 重定向写文件必须被内核拒绝');
      assert.ok(!existsSync(join(D, 'src', 'created.txt')), '只读 bash touch 写文件必须被拒绝');
      assert.ok(existsSync(join(D, 'src', 'a.ts')), '只读 bash rm 删除文件必须被拒绝');
      assert.ok(writeAttempt.includes('沙箱') || writeAttempt.includes('Operation not permitted'), '写拦截应给出可理解的沙箱提示');

      const envRead = await rt.bash({ command: 'cat .env; cat long-notes.txt | head -n 1', cwd: D });
      assert.ok(!envRead.includes('SUPER_SECRET_ENV_VALUE_123'), '只读 bash 绝不允许读出 .env 密钥内容');
      assert.ok(envRead.includes('第 1 行 普通内容'), '敏感文件拦截不影响正常文件读取');

      const net = await rt.bash({ command: 'curl -sS -m 3 https://example.com', cwd: D, timeout_seconds: 8 });
      assert.ok(!net.includes('退出码 0'), '只读沙箱禁止网络连接');

      const t0 = Date.now();
      const to = await rt.bash({ command: 'sleep 10', cwd: D, timeout_seconds: 1 });
      assert.ok(to.includes('超时') && Date.now() - t0 < 6000, '只读 bash 超时应按时中止进程');

      const falsePositive = await rt.bash({ command: 'grep ComputeTotal src/a.ts; echo security-check-word', cwd: D });
      assert.ok(falsePositive.includes('退出码 0'), '把 security 当参数或普通字符串不应被误判为 security 命令');

      const secCmd = await rt.bash({ command: 'security find-generic-password -s test', cwd: D });
      assert.ok(secCmd.includes('已被只读护栏拦截'), 'security 命令在命令位置应被前置护栏拦截');

      const gitRead = await rt.bash({ command: 'git log --oneline -n 1 || echo no-commits-yet', cwd: D });
      assert.ok(gitRead.includes('no-commits-yet') || gitRead.includes('退出码 0'), '只读沙箱内 git 只读命令可用');
      console.log('✓ 只读 bash 沙箱：正常管道可用，写盘/删文件/联网/.env 读取/钥匙串命令被拦截，超时与误判防护正常');
    }
  }

  // ---------- 6. 顶层 bash 与工具装配隔离 ----------
  {
    const lt = new LocalTools();
    const full = await lt.bash({ command: 'echo hello > top-approved.txt && cat top-approved.txt', cwd: D });
    assert.ok(full.includes('hello') && existsSync(join(D, 'top-approved.txt')), '顶层 bash（经审批后调用）应能正常执行写入类命令');

    // research-tools 单独装配：bash 免审批（供 SubAgent 内部使用）
    const researchApp = createApp({
      providers,
      toolSources: ['research-tools'],
      system: new SystemPrompt().add('role', 'test', true),
    });
    const rtNames = researchApp.tools.map((t) => t.name).sort();
    for (const expected of ['bash', 'find_files', 'search_text', 'read_text_file', 'list_directory', 'git_changes', 'fetch_webpage']) {
      assert.ok(rtNames.includes(expected), `research-tools 菜单必须包含 ${expected}（实际：${rtNames.join(', ')}）`);
    }
    const rtBash = researchApp.tools.find((t) => t.name === 'bash')!;
    assert.notEqual(rtBash.approval, 'required', '子代理内的 bash 绝不能标 approval:required（agentia 会吞掉挂起）');

    // Router 顶层装配：只有一个 bash，且带 approval:'required' 审批闸
    const router = await buildRouter();
    const bashTools = router.tools.filter((t) => t.name === 'bash');
    assert.equal(bashTools.length, 1, `Router 顶层应恰好挂载 1 个 bash，实际 ${bashTools.length} 个`);
    assert.equal(bashTools[0]!.approval, 'required', 'Router 顶层 bash 必须挂框架审批闸');
    const sys = ROUTER_SYSTEM(false);
    assert.ok(sys.includes('find_files') && sys.includes('工具 bash'), 'Router system 提示词应包含新的 bash 与搜索能力说明');
    console.log('✓ 工具装配：research-tools 只读 bash 免审批，Router 顶层 bash 唯一且带审批闸');
  }
} finally {
  rmSync(D, { recursive: true, force: true });
}

console.log('\n全部文件搜索与 bash 工具测试通过 ✔');
