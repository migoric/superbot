/**
 * 客户端 API 模块（按领域拆自原单文件 client.ts）：bots-api — 专员、规矩与助手市场
 * 兼容门面见 ./client.ts；新代码可直接从本领域模块导入。
 */
import { API_BASE, apiFetch, httpError } from "./http-api";
import type {
  BotDto,
  BotInput,
  HiveResponse,
  MarketDto,
  RuleDto,
} from "../protocol/protocol-types";

export async function fetchBots(): Promise<BotDto[]> {
  const res = await apiFetch(`${API_BASE}/bots`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { bots: BotDto[] };
  return body.bots;
}

/** 新建一位纯文本专员：superdesk 写盘、重建 Router 名单，返回落盘的定义 */
export async function postBot(input: BotInput): Promise<BotDto> {
  const res = await apiFetch(`${API_BASE}/bots`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { bot: BotDto };
  return body.bot;
}

/** 改一位自建专员的设置（对照 Mira 的「助手设置」）：逐字段合并，缺省的保持原样 */
export async function patchBot(id: string, input: Partial<BotInput>): Promise<BotDto> {
  const res = await apiFetch(`${API_BASE}/bots/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { bot: BotDto };
  return body.bot;
}

/** 给某位专员添加一条长期规矩 */
export async function postBotRule(botId: string, text: string): Promise<RuleDto> {
  const res = await apiFetch(`${API_BASE}/bots/${encodeURIComponent(botId)}/rules`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw await httpError(res);
  const body = (await res.json()) as { rule: RuleDto };
  return body.rule;
}

/** 删除一位自建专员（内置专员服务端会拒绝） */
export async function deleteBot(id: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/bots/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) throw await httpError(res);
}

/** 删掉某位专员的一条长期规矩 */
export async function deleteBotRule(botId: string, ruleId: string): Promise<void> {
  const res = await apiFetch(`${API_BASE}/bots/${encodeURIComponent(botId)}/rules/${encodeURIComponent(ruleId)}`, {
    method: "DELETE",
  });
  if (!res.ok) throw await httpError(res);
}

export async function fetchMarket(): Promise<MarketDto> {
  const res = await apiFetch(`${API_BASE}/market`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as MarketDto;
}

export async function postMarketInstall(kind: "team" | "single", id: string): Promise<{ bots: BotDto[]; skipped: string[] }> {
  const res = await apiFetch(`${API_BASE}/market/install`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind, id }),
  });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as { bots: BotDto[]; skipped: string[] };
}

/** 蜂巢投影：专员状态 / 技能 / 工具 / 统计（老服务没有这个端点时由 store 本地兜底） */
export async function fetchHive(): Promise<HiveResponse> {
  const res = await apiFetch(`${API_BASE}/hive`, { headers: { accept: "application/json" } });
  if (!res.ok) throw await httpError(res);
  return (await res.json()) as HiveResponse;
}
