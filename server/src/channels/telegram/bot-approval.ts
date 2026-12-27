/**
 * Telegram Bot 待审批卡片扫描推送：按任务+待批项指纹去重，按钮 token 随机化防遍历。
 */
import { titleOfRecord } from '../../bots/hive.js';
import { escHtml } from './format.js';

export interface BotApprovalPushDeps {
  allowedUserIds: string[];
  userChats: Map<string, string>;
  approvalDigest: Map<string, string>;
  registerToken(taskId: string): string;
  send(chatId: string, html: string, buttons: Array<Array<{ text: string; callbackData: string }>>): Promise<unknown>;
}

export async function pushBotApprovalCards(records: Array<Record<string, unknown>>, deps: BotApprovalPushDeps): Promise<void> {
    const activeApprovalIds = new Set<string>();
    if (deps.allowedUserIds.length > 0) {
      for (const r of records) {
        const taskId = String(r.taskId ?? '');
        const pendingList = Array.isArray(r.pendingApprovals) ? r.pendingApprovals : [];
        if (!taskId || String(r.status) !== 'suspended' || pendingList.length === 0) continue;
        activeApprovalIds.add(taskId);
        const digest = `${taskId}:${pendingList.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(',')}`;
        if (deps.approvalDigest.get(taskId) === digest) continue;

        const shortId = taskId.slice(0, 8);
        const title = titleOfRecord(r).slice(0, 60);
        const bb = (r.spec as { options?: { blackboard?: Record<string, unknown> } } | undefined)?.options?.blackboard ?? {};
        const brief = String(bb.taskText ?? title).replace(/\s+/g, ' ').slice(0, 180);
        const tok = deps.registerToken(taskId);
        const buttons = [[
          { text: '批准执行', callbackData: `tg:a:${tok}` },
          { text: '拒绝本次操作', callbackData: `tg:r:${tok}` },
        ]];
        const html = [
          `🔔 <b>SuperBot 待你拍板</b> · ${escHtml(title)}`,
          escHtml(brief),
          `任务号 <code>${shortId}</code> · 共 ${pendingList.length} 项待批操作`,
          '点击下方按钮直接拍板（也可发 <code>/approve ' + shortId + '</code>）。',
        ].join('\n');

        let delivered = 0;
        for (const userId of deps.allowedUserIds) {
          const chatId = deps.userChats.get(userId) ?? userId; // Telegram 私聊 chat_id 等于用户 id
          try {
            await deps.send(chatId, html, buttons);
            delivered += 1;
          } catch { /* 单用户投递失败不阻塞其它用户 */ }
        }
        if (delivered > 0) deps.approvalDigest.set(taskId, digest);
      }
    }
    for (const knownId of [...deps.approvalDigest.keys()]) {
      if (!activeApprovalIds.has(knownId)) deps.approvalDigest.delete(knownId);
    }


}
