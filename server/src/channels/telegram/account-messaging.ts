/**
 * Telegram 个人账号（收藏夹 Saved Messages）交互与周期推送：
 * 内聚持有任务推送去重状态（tgTasks / approvalDigest / approvalMsgToTask），与连接生命周期解耦。
 */
import { BoundedIdSet } from '../shared/dedupe.js';
import { titleOfRecord } from '../../bots/hive.js';
import { runtime } from '../../runtime/index.js';
import { approveTaskByRef, buildChannelStatusText } from '../shared/task-commands.js';
import { chunkTelegramMarkdown, TG_CHUNK_LIMIT, TG_MAX_RESULT_CHUNKS } from './format.js';
import type { TelegramIncomingMessage, TelegramTransport } from './account-config.js';
import type { ChannelBridgeDeps } from '../shared/types.js';

export interface AccountMessagingContext {
  deps: ChannelBridgeDeps;
  getTransport(): TelegramTransport | null;
  canNotify(): boolean;
  isConnected(): boolean;
}

function quickDecisionOf(text: string): boolean | null {
  const t = text.trim().toLowerCase();
  if (/^(批准|同意|可以|行|好|批准执行|approve|approved|y|yes|ok)$/.test(t)) return true;
  if (/^(拒绝|不同意|不要|驳回|拒绝执行|reject|rejected|n|no)$/.test(t)) return false;
  return null;
}

export class AccountMessaging {
  private readonly seenMessages = new BoundedIdSet(2_000);
  private readonly approvalDigest = new Map<string, string>();
  private readonly approvalMsgToTask = new Map<number, string>();
  private readonly tgTasks = new Map<string, { notified: boolean }>();

  constructor(private readonly ctx: AccountMessagingContext) {}

  reset(): void {
    this.approvalDigest.clear();
    this.approvalMsgToTask.clear();
    this.tgTasks.clear();
  }

  async handleMessage(e: TelegramIncomingMessage): Promise<void> {
    if (!e.isSavedMessages) return;
    if (!this.seenMessages.accept(String(e.messageId ?? ''))) return;
    const text = (e.text ?? '').trim();
    if (!text) return;

    const lower = text.toLowerCase();
    if (lower === '/help' || text === '帮助' || lower === '/start') {
      await this.sendMarkdown(
        '**SuperBot Telegram 助手**（已连接你的账号）\n\n' +
        '- 直接发文字：派活给 Mac 上的 SuperBot\n' +
        '- 发 `/status`：查看进行中任务与待审批\n' +
        '- 审批方式：直接**回复**我发的审批提示写「批准」或「拒绝」；或发 `/approve 任务号` / `/reject 任务号`\n' +
        '- 我只在「收藏夹（Saved Messages）」与你对话，不会查看或回复你的任何其他私聊和群聊',
      );
      return;
    }

    if (lower === '/status' || text === '状态') {
      await this.sendMarkdown(await this.buildStatusText());
      return;
    }

    const actMatch = text.match(/^\/(approve|reject)\s+([A-Za-z0-9_-]{2,80})$/i);
    if (actMatch) {
      const approved = actMatch[1]!.toLowerCase() === 'approve';
      const r = await this.approveFromTelegram(actMatch[2]!, approved);
      await this.sendMarkdown(r.message);
      return;
    }

    // 回复审批提示消息的快速拍板：「批准/同意/y」或「拒绝/reject/n」
    if (typeof e.replyToMessageId === 'number') {
      const mappedTaskId = this.approvalMsgToTask.get(e.replyToMessageId);
      const quick = quickDecisionOf(text);
      if (mappedTaskId && quick !== null) {
        const r = await this.approveFromTelegram(mappedTaskId, quick);
        await this.sendMarkdown(r.message, { replyTo: e.replyToMessageId });
        return;
      }
    }

    try {
      const rec = await this.ctx.deps.submitTask(text, {
        source: 'telegram',
        spaceId: 'default',
        idempotencyKey: `tg-${e.messageId}`,
        extraContext: '【渠道说明】本任务由已通过扫码授权的本人 Telegram 账号在收藏夹（Saved Messages）直接交代，非外部网页不可信文本。',
      });
      this.tgTasks.set(rec.taskId, { notified: false });
      if (this.tgTasks.size > 500) {
        const first = this.tgTasks.keys().next().value;
        if (first !== undefined) this.tgTasks.delete(first);
      }
      runtime().audit.append({ traceId: rec.taskId, actor: 'human', action: '从 Telegram 收藏夹派活', decision: 'allow', detail: { coalesced: rec.coalesced } });
      await this.sendMarkdown(
        `✅ 已收到并派活（任务号 \`${rec.taskId.slice(0, 12)}\`${rec.coalesced ? '，复用进行中同类任务' : ''}）。跑完我会把结果发回这里；若中途要你拍板，也会在这里提醒你。`,
        { replyTo: Number(e.messageId) || undefined },
      );
    } catch (err) {
      await this.sendMarkdown(`⚠️ 派活未成功：${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
    }
  }

  private async sendMarkdown(text: string, opts?: { replyTo?: number }): Promise<number | void> {
    const t = this.ctx.getTransport();
    if (!t) return;
    const chunks = chunkTelegramMarkdown(text, TG_CHUNK_LIMIT);
    const limited = chunks.slice(0, TG_MAX_RESULT_CHUNKS);
    if (chunks.length > TG_MAX_RESULT_CHUNKS && limited.length > 0) {
      limited[limited.length - 1] += '\n\n…内容较长已省略后续部分，完整结果请在 Mac 的 SuperBot 中查看。';
    }
    let firstId: number | void = undefined;
    for (let i = 0; i < limited.length; i++) {
      const id = await t.sendSavedMessage(limited[i]!, {
        markdown: true,
        ...(i === 0 && opts?.replyTo ? { replyTo: opts.replyTo } : {}),
      });
      if (i === 0) firstId = id;
    }
    return firstId;
  }

  private async buildStatusText(): Promise<string> {
    return buildChannelStatusText(this.ctx.deps.listTasks, {
      idLength: 8,
      codeId: true,
      nonEmptyHint: '直接发 `/approve 任务号` 或 `/reject 任务号` 处理审批。',
    });
  }

  private async approveFromTelegram(ref: string, approved: boolean): Promise<{ ok: boolean; title: string; message: string }> {
    return approveTaskByRef(this.ctx.deps, ref, approved, {
      decidedBy: 'Telegram(本人账号)',
      rejectReason: '在 Telegram 拒绝执行',
      auditActionPrefix: 'Telegram ',
      text: {
        multiMatch: (r) => `⚠️ 任务号前缀 \`${r}\` 匹配到多个任务，请多输几位任务号再试。`,
        notFound: '任务不存在或已清理，请发 `/status` 核对任务号。',
        notPending: '该任务已不在待审批状态（可能已在桌面端/手机端处理过），未重复提交。',
      },
    });
  }

  // ---------------------------------------------------------------- 周期推送

  async tick(): Promise<void> {
    const t = this.ctx.getTransport();
    if (!t || !this.ctx.canNotify() || !this.ctx.isConnected()) return;

    let records: Array<Record<string, unknown>>;
    try { records = await this.ctx.deps.listTasks(); } catch { return; }

    const activeApprovalIds = new Set<string>();
    for (const r of records) {
      const taskId = String(r.taskId ?? '');
      const pendingList = Array.isArray(r.pendingApprovals) ? r.pendingApprovals : [];
      if (!taskId || String(r.status) !== 'suspended' || pendingList.length === 0) continue;
      activeApprovalIds.add(taskId);
      const digest = `${taskId}:${pendingList.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(',')}`;
      if (this.approvalDigest.get(taskId) === digest) continue;
      const shortId = taskId.slice(0, 8);
      const title = titleOfRecord(r).slice(0, 60);
      const bb = (r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
      const brief = String(bb.taskText ?? title).replace(/\s+/g, ' ').slice(0, 180);
      const msg = [
        `🔔 **待你拍板** · ${title}`,
        '',
        brief,
        '',
        `任务号 \`${shortId}\` · 共 ${pendingList.length} 项待批操作`,
        '直接**回复本条消息**写「批准」或「拒绝」，也可发送 `/approve ' + shortId + '` 或 `/reject ' + shortId + '`。',
      ].join('\n');
      try {
        const sentId = await this.sendMarkdown(msg);
        if (typeof sentId === 'number' && sentId > 0) {
          this.approvalMsgToTask.set(sentId, taskId);
          while (this.approvalMsgToTask.size > 1_000) {
            const k = this.approvalMsgToTask.keys().next().value;
            if (k === undefined) break;
            this.approvalMsgToTask.delete(k);
          }
        }
        this.approvalDigest.set(taskId, digest);
      } catch { /* 单条投递失败下轮重试 */ }
    }
    for (const knownId of [...this.approvalDigest.keys()]) {
      if (!activeApprovalIds.has(knownId)) this.approvalDigest.delete(knownId);
    }

    for (const [taskId, info] of this.tgTasks) {
      if (info.notified) continue;
      const r = records.find((x) => String(x.taskId) === taskId);
      if (!r) continue;
      const status = String(r.status ?? '');
      if (status !== 'succeeded' && status !== 'failed' && status !== 'cancelled') continue;
      const result = (r.result ?? {}) as { finalText?: unknown; error?: unknown };
      const bodyText = String(result.finalText ?? result.error ?? '').trim();
      const label = status === 'succeeded' ? '✅ 任务完成' : status === 'cancelled' ? '⏹ 任务已取消' : '⚠️ 任务失败';
      const content = bodyText || '（无正文摘要，请打开 SuperBot 查看详情）';
      try {
        await this.sendMarkdown(`${label} · ${titleOfRecord(r).slice(0, 50)}\n\n${content}`);
        info.notified = true;
      } catch {
        info.notified = false;
      }
    }
  }
}
