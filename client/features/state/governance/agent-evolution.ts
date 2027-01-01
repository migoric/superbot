/**
 * 自动专员（Agent）进化面板的状态与动作（独立于手艺 rsi store，不往历史基线文件塞代码）。
 */
import { signal } from "nsh";
import {
  fetchAgentEvolution,
  postAgentEvolutionAction,
  postAgentEvolutionConfig,
  postAgentEvolutionRun,
} from "../../core/api/client";
import type { AutoAgentEvolutionDto } from "../../core/api/client";
import { rsiBusy, rsiNotice } from "./rsi";

export const agentAutoEvolution = signal<AutoAgentEvolutionDto | null>(null);

export async function refreshAgentEvolution(): Promise<void> {
  try {
    agentAutoEvolution.set(await fetchAgentEvolution());
  } catch { /* 后端旧版本或暂不可达时保持上次快照 */ }
}

export async function setAgentAutoEvolutionEnabled(enabled: boolean): Promise<void> {
  if (rsiBusy() !== null) return;
  rsiBusy.set("agent-auto-config");
  try {
    agentAutoEvolution.set(await postAgentEvolutionConfig({ enabled }));
    rsiNotice.set(enabled ? "已开启自动专员进化 ✓ 返工场景攒够样本会自动设计并小流量灰度新专员" : "已关闭专员自动进化（自动转正与自动止损也一并暂停）");
  } catch (e) {
    rsiNotice.set(`修改专员自动开关失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    rsiBusy.set(null);
  }
}

export async function runAgentAutoEvolutionNow(): Promise<void> {
  if (rsiBusy() !== null) return;
  rsiBusy.set("agent-auto-run");
  try {
    agentAutoEvolution.set(await postAgentEvolutionRun());
    rsiNotice.set("专员自动进化本轮已跑完，结果见下方流水与专员列表");
  } catch (e) {
    rsiNotice.set(`专员自动进化运行失败：${e instanceof Error ? e.message : String(e)}`);
    await refreshAgentEvolution();
  } finally {
    rsiBusy.set(null);
  }
}

export async function runAgentAutoHumanAction(id: string, action: "promote" | "pause" | "resume" | "delete"): Promise<void> {
  if (rsiBusy() !== null) return;
  rsiBusy.set(`agent-act:${id}`);
  try {
    const r = await postAgentEvolutionAction(id, action);
    agentAutoEvolution.set(r.snapshot);
    rsiNotice.set(r.summary || (r.ok ? "操作完成 ✓" : "操作未生效"));
  } catch (e) {
    rsiNotice.set(`专员操作失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    rsiBusy.set(null);
  }
}
