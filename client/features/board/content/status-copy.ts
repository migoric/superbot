/**
 * 任务状态与失败原因的人话文案（纯函数，无副作用）。
 *
 * 界面纪律：错误不是给用户看 JSON 的地方。这里把后端原始 error 归一成
 * 「一句标题 + 一句原因 + 一行建议」，列表行只取一个两字状态词。
 */

export type TaskStatusLike = {
  state: string;
  error?: string | null;
  cancelled?: boolean;
  suspendedReason?: string | null;
};

export type FailureKind = "quota" | "permission" | "auth" | "rate" | "token" | "network" | "login" | "cancelled" | "unknown";

export interface FailureCopy {
  kind: FailureKind;
  /** 一句话标题：发生了什么 */
  title: string;
  /** 一句话原因：为什么 */
  reason: string;
  /** 一行建议：下一步做什么 */
  suggestion: string;
  /** 列表行用的两字词 */
  word: string;
}

const KIND_PATTERNS: Array<[FailureKind, RegExp]> = [
  ["quota", /usage limit|insufficient balance|resource_exhausted|quota|额度|余额/i],
  ["permission", /HTTP 403|permission_error|request not allowed|forbidden|权限/i],
  ["auth", /HTTP 401|authentication_error|invalid x-api-key|invalid api key|密钥|unauthorized/i],
  ["rate", /HTTP 429|rate_limit|too many requests|限流/i],
  ["token", /token 已超过上限|token 上限|累计 token|context length|maximum context|超出上限/i],
  ["login", /登录|login/i],
  ["network", /econnrefused|etimedout|timeout|fetch failed|network|socket hang up|连接失败|连不上/i],
];

const COPY: Record<FailureKind, { title: string; reason: string; suggestion: string; word: string }> = {
  quota: {
    title: "模型额度用完了",
    reason: "网关拒绝了这次请求：本期额度或账户余额不足。",
    suggestion: "换一个还有额度的模型，或等额度刷新后再派一次。",
    word: "额度",
  },
  permission: {
    title: "网关拒绝了这次请求",
    reason: "网关返回 403：当前模型或密钥没有这个权限。",
    suggestion: "换一个有权限的模型，或到「设置 → 通用」检查访问密钥与模型。",
    word: "权限",
  },
  auth: {
    title: "模型密钥无效",
    reason: "网关不认当前配置的访问密钥。",
    suggestion: "到「设置 → 通用」检查访问密钥后重试。",
    word: "密钥",
  },
  rate: {
    title: "被模型限流",
    reason: "请求太密，网关临时拒绝了这一单。",
    suggestion: "等一两分钟再派一次。",
    word: "限流",
  },
  token: {
    title: "任务超出 token 上限",
    reason: "这一单累计消耗超过了设定的上限。",
    suggestion: "把任务拆小一点，或在设置里调高上限。",
    word: "超限",
  },
  network: {
    title: "连不上模型服务",
    reason: "请求没有到达模型网关。",
    suggestion: "确认网络或本机服务在运行后再试。",
    word: "断网",
  },
  login: {
    title: "需要重新登录",
    reason: "本机引擎的登录态已经失效。",
    suggestion: "在终端完成登录后再派一次。",
    word: "登录",
  },
  cancelled: {
    title: "已取消",
    reason: "这条任务已中止，执行循环与子进程已停止。",
    suggestion: "需要的话可以原样再派一次。",
    word: "取消",
  },
  unknown: {
    title: "执行失败",
    reason: "这一单没有跑完。",
    suggestion: "可以原样再派一次，或改写指令后重试。",
    word: "失败",
  },
};

export function failureKindOf(error: string | null | undefined, cancelled?: boolean): FailureKind {
  if (cancelled) return "cancelled";
  const raw = error ?? "";
  if (raw.trim() === "") return "unknown";
  for (const [kind, pattern] of KIND_PATTERNS) {
    if (pattern.test(raw)) return kind;
  }
  return "unknown";
}

/** 把原始 error 压成一句不含 JSON 骨架的短句（最多 120 字） */
export function humanizeError(raw: string | null | undefined): string {
  const s = (raw ?? "").replace(/\s+/g, " ").trim();
  if (s === "") return "";
  const message = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(s);
  const type = /"type"\s*:\s*"([^"]+)"/.exec(s);
  let text = message?.[1] ?? s;
  if (!message) {
    // 没有可解析的 message：去掉 JSON 骨架，只留可读片段
    text = s
      .replace(/\{|\}/g, " ")
      .replace(/"[a-z_]+"\s*:\s*/gi, " ")
      .replace(/"/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (type?.[1] && !message) text = `${text}（${type[1]}）`;
  return text.length > 120 ? `${text.slice(0, 118)}…` : text;
}

export function failureCopyOf(task: TaskStatusLike): FailureCopy {
  const kind = failureKindOf(task.error, task.cancelled);
  const base = COPY[kind];
  if (kind === "unknown") {
    const detail = humanizeError(task.error);
    return { kind, ...base, reason: detail || base.reason };
  }
  return { kind, ...base };
}

/** 列表行第二行的两字状态词 */
export function statusWordOf(task: TaskStatusLike): string {
  if (task.cancelled) return "取消";
  if (task.suspendedReason === "timer") return "睡眠";
  if (task.state === "needs_approval") return "待批";
  if (task.state === "queued") return "排队";
  if (task.state === "running") return "进行";
  if (task.state === "failed") return failureCopyOf(task).word;
  return "完成";
}

/** 状态圆点语义色（对应 theme 的 running / approval / failed / done / idle） */
export function statusToneOf(task: TaskStatusLike): "running" | "approval" | "failed" | "done" | "idle" {
  if (task.cancelled) return "idle";
  if (task.state === "needs_approval") return "approval";
  if (task.state === "running" || task.state === "queued") return "running";
  if (task.state === "failed") return "failed";
  return "done";
}

const TONE_DOT: Record<ReturnType<typeof statusToneOf>, string> = {
  running: "bg-running",
  approval: "bg-approval",
  failed: "bg-failed",
  done: "bg-done",
  idle: "bg-idle",
};

export function statusDotClass(task: TaskStatusLike): string {
  return TONE_DOT[statusToneOf(task)];
}
