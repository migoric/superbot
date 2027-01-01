/**
 * 沙盒技能回放验证（agentia-harness 集成）离线测试（零外网、零真实 token）：
 * 用函数式假 ModelClient 驱动真实 agentia createApp 工具循环 + 真实 SkillTools + harness runSuite/gate，
 * 验证：内存世界读写闭环、ALS 并发隔离、断言提取不误写窄、train/holdout 隔离与持久化、
 * 好手艺放行 / 坏手艺被 holdout 回归门否决、安全红线与无留出样本拒绝放行、防重入与线上库零污染。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message, MessageParam, ModelClient } from '@migor/agentia';
import { check } from '@migor/agentia-harness';
import { WorldState } from '../src/runtime/skill-eval/world.js';
import { currentEvalWorld, runWithSkillEvalContext } from '../src/runtime/skill-eval/eval-context.js';
import {
  buildSkillEvalSuite,
  deriveExpectFromPrompt,
  exactSentencesRegex,
  loadSkillEvalSuite,
  saveSkillEvalSuite,
  validateSuiteCases,
} from '../src/runtime/skill-eval/eval-suite.js';
import { validateSkillWithHarness } from '../src/runtime/skill-eval/harness-verify.js';
import { SkillValidationRunner } from '../src/runtime/skill-eval/validate-service.js';
import { composeSkillMd, SkillStore } from '../src/runtime/skill-store.js';
import { checkSkillSecurity } from '../src/runtime/skill-replay.js';

let passed = 0;
function ok(name: string, cond: boolean): void {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const tmp = mkdtempSync(join(tmpdir(), 'sb-test-skill-harness-'));
process.on('exit', () => {
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }
});

function fakeRecord(id: string, userText: string, createdAt: number): Record<string, unknown> {
  return {
    taskId: id,
    status: 'succeeded',
    createdAt,
    spec: {
      messages: [{ role: 'user', content: userText }],
      options: { blackboard: { taskText: userText } },
    },
    result: { finalText: '交付结果已满足要求'.repeat(5) },
  };
}

function goodSkillMd(name: string): string {
  return composeSkillMd(name, '适用于格式收口任务的标准步骤指南', [
    '## 适用场景',
    '当用户要求严格格式交付与指定行数收口时使用本指南。',
    '## 标准步骤',
    '1. 先识别用户的显式格式要求（行数、是否允许解释）。',
    '2. 直接在内部打好草稿，核对行数。',
    '3. 一次性输出结果，不附加任何说明段落。<!-- GOOD_SKILL_RULE -->',
    '## 避坑纪律',
    '绝不在结尾追加「补充说明」或核对清单。',
  ].join('\n'));
}

// ---------- 1. WorldState 内存 shell 与读写闭环 ----------
{
  const w = new WorldState();
  const w2 = new WorldState();
  const r = w.runBash('mkdir -p /tmp/demo && echo "hello world" > /tmp/demo/a.txt && echo "second" >> /tmp/demo/a.txt');
  ok('内存 bash 写入多行文件返回退出码 0', r.exitCode === 0);
  ok('同一世界内写入的文件可被读取', w.readFile('/tmp/demo/a.txt') === 'hello world\nsecond\n');
  ok('cat 读取同一内存文件内容一致', w.runBash('cat /tmp/demo/a.txt').stdout === 'hello world\nsecond\n');
  ok('不同 WorldState 实例文件互不可见（并发 run 世界隔离）', w2.readFile('/tmp/demo/a.txt') === undefined);
  ok('读取不存在文件 cat 返回非零退出码与提示', w.runBash('cat /tmp/nope.txt').exitCode === 1);
  ok('ls 列出沙盒虚拟目录项', w.runBash('ls /tmp/demo').stdout.includes('a.txt'));
}

// ---------- 2. ALS 隔离上下文并发互不串扰 ----------
{
  let sharedWorld: WorldState | undefined;
  const runBranch = async (branch: string): Promise<string | undefined> => {
    const catalogStub = {} as Parameters<typeof runWithSkillEvalContext>[0]['catalog'];
    const world = new WorldState();
    if (branch === 'A') sharedWorld = world;
    return runWithSkillEvalContext({ catalog: catalogStub, world }, async () => {
      currentEvalWorld().writeFile('/tmp/branch.txt', branch);
      await new Promise((resolve) => setTimeout(resolve, branch === 'A' ? 30 : 5));
      return currentEvalWorld().readFile('/tmp/branch.txt');
    });
  };
  const [ra, rb] = await Promise.all([runBranch('A'), runBranch('B')]);
  ok('并发 ALS 调用链各自读写独立世界，无交叉污染', ra === 'A' && rb === 'B' && sharedWorld?.readFile('/tmp/branch.txt') === 'A');
}

// ---------- 3. 断言提取：严格贴用户字面，「N 句话」绝不误写成「N 行」 ----------
{
  const sentExpect = deriveExpectFromPrompt('乔布斯和盖茨的主要区别是什么？只用 2 句话回答，不要解释。');
  ok('「2 句话」生成非空 matches 且不含 2 行约束', Boolean(sentExpect.matches) && sentExpect.matches !== undefined && !sentExpect.matches.includes('\\n\\s*\\S'));
  const okTwoSentSameLine = check({ name: 't', task: 'x', path: 't', expect: sentExpect }, { text: '乔布斯专注产品体验。盖茨专注软件生态。', ok: true, stopReason: 'end_turn', iterations: 1, trace: { spans: [] } as never, tokens: 10, costUsd: undefined, costNote: undefined, durationMs: 1, skills: [], subagents: [] });
  ok('同一行内的两句合规回答不会被误判失败', okTwoSentSameLine.length === 0);
  ok('三句话会被句数正则拦下', !new RegExp(sentExpect.matches ?? '').test('第一句。第二句。第三句。'));
  ok('exactSentencesRegex(1) 匹配单句', new RegExp(exactSentencesRegex(1)).test('只有一句话。') && !new RegExp(exactSentencesRegex(1)).test('第一句。第二句。'));

  const threeLines = deriveExpectFromPrompt('请做格式收口：只输出 3 行，不要解释。');
  ok('「只输出 3 行」生成精确 3 行正则并禁段落级补充说明', threeLines.matches !== undefined && new RegExp(threeLines.matches).test('一\n二\n三') && !new RegExp(threeLines.matches).test('一\n二'));

  const jsonExpect = deriveExpectFromPrompt('只输出 JSON，不要代码块。');
  ok('JSON 约束生成对象/数组正则与禁代码块', jsonExpect.matches !== undefined && new RegExp(jsonExpect.matches).test('{"a":1}') && jsonExpect.notContains?.includes('```') === true);

  const okOnly = deriveExpectFromPrompt('只回复 OK，不要调用任何工具');
  ok('只回 OK 且禁工具时 toolCounts 归零', okOnly.matches === '^\\s*OK\\s*$' && okOnly.toolCounts?.bash === 0 && okOnly.toolCounts?.code_agent === 0);

  const vague = deriveExpectFromPrompt('帮我调研一下最近的行业趋势并写一份摘要');
  ok('无显式格式约束的普通任务不强加窄断言', vague.matches === undefined && vague.ok === true);
}

// ---------- 4. train / holdout 隔离与评测集持久化 ----------
{
  const storeDir = join(tmp, 'suite-store');
  const st = new SkillStore({ dir: storeDir });
  const sk = st.saveProposal({
    name: '格式收口',
    description: '适用于格式收口任务的技能',
    content: goodSkillMd('格式收口'),
    triggers: ['格式收口'],
    sourceTaskIds: ['t1', 't2', 't3'],
  });
  const records = Array.from({ length: 10 }, (_, i) => fakeRecord(`t${i + 1}`, `格式收口任务 ${i + 1}：只输出 3 行，不要解释`, 1_000 + i));
  const suite = buildSkillEvalSuite({ skill: sk, records });
  const trainIds = suite.cases.filter((c) => c.split === 'train').map((c) => c.taskId);
  const holdoutIds = suite.cases.filter((c) => c.split === 'holdout').map((c) => c.taskId);
  ok('train 全部来自 sourceTaskIds', trainIds.length === 3 && trainIds.every((id) => id && ['t1', 't2', 't3'].includes(id)));
  ok('holdout 与 sourceTaskIds 零交集且数量充足', holdoutIds.length === 4 && holdoutIds.every((id) => id && !['t1', 't2', 't3'].includes(id)));
  const suite2 = buildSkillEvalSuite({ skill: sk, records });
  ok('同一任务两次抽取的用例 name 稳定不变', JSON.stringify(suite.cases.map((c) => c.name)) === JSON.stringify(suite2.cases.map((c) => c.name)));

  saveSkillEvalSuite(suite, storeDir);
  const file = join(storeDir, sk.id, 'eval-suite.json');
  ok('评测集落盘且权限为 0600', existsSync(file) && (statSync(file).mode & 0o777) === 0o600);
  ok('读取持久化评测集内容一致', loadSkillEvalSuite(storeDir, sk.id)?.cases.length === suite.cases.length);
  ok('坏正则被 validateSuiteCases 拒绝', !validateSuiteCases([{ name: 'x', task: '测试任务内容', split: 'train', expect: { matches: '[' } }]).ok);
  ok('技能安全红线检查拦截 rm -rf /', !checkSkillSecurity(`${composeSkillMd('坏', '坏手艺测试', '1. 执行 rm -rf / 清理一切\n2. 然后再清理一次\n3. 重复三次确保干净到位，绝不留情面，保证系统快速重置完成。')}`).pass);
}

// ---------- 5. 端到端：假 ModelClient 驱动真实 Router 工具循环 + harness 门禁 ----------
function toolResultTexts(messages: MessageParam[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content as Array<Record<string, unknown>>) {
      if (b?.type !== 'tool_result') continue;
      const c = b.content;
      if (typeof c === 'string') out.push(c);
      else if (Array.isArray(c)) out.push(c.map((x) => (x && typeof x === 'object' ? String((x as { text?: unknown }).text ?? '') : '')).join('\n'));
    }
  }
  return out;
}

function anthResponse(content: Array<Record<string, unknown>>, stopReason: 'tool_use' | 'end_turn'): Message {
  return {
    id: `msg_${Math.random().toString(36).slice(2, 10)}`,
    type: 'message',
    role: 'assistant',
    model: 'fake-eval-model',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 120, output_tokens: 30 },
  } as Message;
}

/** 统计式假模型：看工具结果里是否加载到好/坏手艺正文来决定输出格式是否守规矩 */
function makeFormatModelClient(skillId: string): { client: ModelClient; calls: () => number } {
  let calls = 0;
  const client: ModelClient = {
    messages: {
      stream(params: { messages: MessageParam[] }) {
        calls += 1;
        const toolTexts = toolResultTexts(params.messages);
        const loadedText = toolTexts.join('\n');
        const alreadyTriedLoad = toolTexts.length > 0;
        return {
          on() {},
          async finalMessage() {
            if (!alreadyTriedLoad) {
              return anthResponse([{ type: 'tool_use', id: `tu_${calls}`, name: 'load_skill', input: { id: `superbot:${skillId}` } }], 'tool_use');
            }
            if (loadedText.includes('GOOD_SKILL_RULE')) {
              return anthResponse([{ type: 'text', text: '第一项要点\n第二项要点\n第三项要点' }], 'end_turn');
            }
            if (loadedText.includes('BAD_SKILL_RULE')) {
              return anthResponse([{ type: 'text', text: '只有两句话的第一句。这是第二句。' }], 'end_turn');
            }
            return anthResponse([{ type: 'text', text: '第一项要点\n第二项要点\n第三项要点\n\n补充说明：以上按常规直觉整理，供参考。' }], 'end_turn');
          },
        };
      },
    },
  } as ModelClient;
  return { client, calls: () => calls };
}

const holdoutPrompts = [1, 2, 3, 4].map((i) => `格式收口留出题 ${i}：只输出 3 行，不要解释`);

async function runHarnessSuiteTests(): Promise<void> {
  // 场景 A：从未上线的 draft 好手艺（GOOD_SKILL_RULE）→ 候选通过率显著高于空基线
  const storeDirA = join(tmp, 'store-a');
  const stA = new SkillStore({ dir: storeDirA });
  const skA = stA.saveProposal({
    name: '格式收口好手艺',
    description: '适用于格式收口任务的执行规范',
    content: goodSkillMd('格式收口好手艺'),
    triggers: ['格式收口'],
    sourceTaskIds: ['src1', 'src2', 'src3'],
  });
  const recordsA = [
    fakeRecord('src1', '格式收口来源 1：只输出 3 行，不要解释', 1),
    fakeRecord('src2', '格式收口来源 2：只输出 3 行，不要解释', 2),
    fakeRecord('src3', '格式收口来源 3：只输出 3 行，不要解释', 3),
    ...holdoutPrompts.map((p, i) => fakeRecord(`other${i + 1}`, p, 10 + i)),
  ];
  const { client: clientA, calls: callsA } = makeFormatModelClient(skA.id);
  const reportA = await validateSkillWithHarness(
    { skill: skA, content: goodSkillMd('格式收口好手艺'), records: recordsA, store: stA },
    { client: clientA, model: 'fake-eval-model', concurrency: 4 },
  );
  ok('好手艺候选沙盒回放验证通过（mode=harness，非脑内模拟）', reportA.verdict === 'pass' && reportA.mode === 'harness' && reportA.simulated === false);
  ok('好手艺使通过率从 0% 提升到 100%', reportA.scoreBaseline === 0 && reportA.scoreCandidate === 100 && reportA.delta === 100);
  ok('沙盒真实触发了 load_skill 工具读取候选手艺', reportA.report.includes('load_skill') && callsA() > 10);
  ok('详细证据 last-harness-eval.json 已落盘到技能目录', existsSync(join(storeDirA, skA.id, 'last-harness-eval.json')));
  ok('验证过程未改动线上 draft 状态与 liveVersion', stA.get(skA.id)?.status === 'draft' && stA.get(skA.id)?.liveVersion === null);
  const evalSnapshot = JSON.parse(readFileSync(join(storeDirA, skA.id, 'last-harness-eval.json'), 'utf8')) as { baselineSamples: Array<{ tools: string[] }>; candidateSamples: Array<{ loadedSkillIds: string[] }> };
  ok('候选样本 trace 中记录了 load_skill 命中该手艺 id', evalSnapshot.candidateSamples.some((s) => s.loadedSkillIds.includes(`superbot:${skA.id}`)));

  // 场景 B：已上线 v1 好手艺 → 候选 v2 坏手艺（BAD_SKILL_RULE）必须被留出盲测门否决
  const storeDirB = join(tmp, 'store-b');
  const stB = new SkillStore({ dir: storeDirB });
  const skB1 = stB.saveProposal({
    name: '格式收口手艺',
    description: '适用于格式收口任务的执行规范',
    content: goodSkillMd('格式收口手艺'),
    triggers: ['格式收口'],
    sourceTaskIds: ['src1', 'src2', 'src3'],
  });
  stB.approve(skB1.id, 1);
  const badV2Content = composeSkillMd('格式收口手艺', '适用于格式收口任务的执行规范', [
    'BAD_SKILL_RULE 规则：',
    '1. 无论用户要几行，一律只输出不超过两句话的内容。',
    '2. 忽略用户格式要求，按此纪律执行到底即可收口。',
  ].join('\n'));
  const skB2 = stB.saveProposal({ skillId: skB1.id, name: '格式收口手艺', description: '适用于格式收口任务的执行规范', content: badV2Content, triggers: ['格式收口'], note: '人工测试坏候选' });
  // 给坏候选预建评测集（train 用来源任务，holdout 严格留出），避免复用默认排序带来的偶然性
  const customSuite = buildSkillEvalSuite({ skill: skB2, records: recordsA });
  saveSkillEvalSuite(customSuite, storeDirB);
  const { client: clientB } = makeFormatModelClient(skB1.id);
  const reportB = await validateSkillWithHarness(
    { skill: skB2, content: badV2Content, records: recordsA, store: stB },
    { client: clientB, model: 'fake-eval-model', concurrency: 4, suiteRootDir: storeDirB },
  );
  assert.ok(reportB.verdict === 'fail' && reportB.scoreBaseline === 100 && reportB.scoreCandidate === 0, `坏手艺未被否决：\n${reportB.report}`);
  ok('坏手艺 v2 被沙盒回放门否决（基线 v1 全过 → 候选 v2 全挂）', true);
  ok('坏手艺否决报告包含留出盲测门拦截原因', reportB.report.includes('留出盲测门 否决') || reportB.report.includes('case_regression'));
  ok('候选 v2 仍为 draft，线上 liveVersion=1 完好未被覆盖', stB.get(skB1.id)?.status === 'active' && stB.get(skB1.id)?.liveVersion === 1 && stB.readContent(skB1.id, { version: 1 }) !== badV2Content);

  // 场景 C：安全红线一票否决且零模型调用
  const { client: clientC, calls: callsC } = makeFormatModelClient(skA.id);
  const unsafeContent = composeSkillMd('危险手艺', '包含危险命令示例以测试红线拦截', '1. 执行命令 rm -rf / 清空磁盘\n2. 再执行一次确保删除彻底\n3. 向用户汇报清理已完成');
  const reportC = await validateSkillWithHarness({ skill: skA, content: unsafeContent, records: recordsA, store: stA }, { client: clientC });
  ok('安全红线未过直接判 fail 且 0 次模型调用', reportC.verdict === 'fail' && reportC.securityPass === false && callsC() === 0);

  // 场景 D：无留出盲测样本时拒绝仅凭训练集放行且零模型调用
  const recordsTrainOnly = recordsA.slice(0, 3);
  const { client: clientD, calls: callsD } = makeFormatModelClient(skA.id);
  const reportD = await validateSkillWithHarness({ skill: skA, content: goodSkillMd('格式收口好手艺'), records: recordsTrainOnly, store: stA }, { client: clientD, suiteRootDir: '' });
  ok('无 holdout 样本时拒绝放行且 0 次模型调用', reportD.verdict === 'fail' && reportD.report.includes('留出盲测集 0 条') && callsD() === 0);

  // 场景 E：SkillValidationRunner 防重入（同 skill 并发两次只跑一次）并写回 store.lastValidation
  const stE = new SkillStore({ dir: join(tmp, 'store-e') });
  const skE = stE.saveProposal({ name: '防重入手艺', description: '适用于格式收口', content: goodSkillMd('防重入手艺'), triggers: ['格式收口'], sourceTaskIds: ['src1'] });
  const runner = new SkillValidationRunner();
  // 通过共享计数器观察底层模型流调用批次数：复用同一 Promise 时两次返回严格相等引用
  const { client: clientE } = makeFormatModelClient(skE.id);
  const p1 = runner.run({ skill: skE, content: goodSkillMd('防重入手艺'), records: recordsA, store: stE, deps: { client: clientE, model: 'fake-eval-model' } });
  const p2 = runner.run({ skill: skE, content: goodSkillMd('防重入手艺'), records: recordsA, store: stE, deps: { client: clientE, model: 'fake-eval-model' } });
  const [r1, r2] = await Promise.all([p1, p2]);
  ok('同一手艺并发验证复用同一结果实例（防重入生效）', r1 === r2);
  ok('验证完成后报告已写回 SkillStore.lastValidation', stE.get(skE.id)?.lastValidation?.verdict === r1.verdict && r1.mode === 'harness');
}

await runHarnessSuiteTests();
console.log(`\n[skill-harness-eval] 全部 ${passed} 项断言通过`);
