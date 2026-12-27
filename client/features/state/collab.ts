import { signal } from "nsh";
import {
  addTaskNote,
  assignTaskCollab,
  claimTaskCollab,
  createCollabMember,
  createCollabSpace,
  deleteCollabMember,
  deleteCollabSpace,
  fetchCollabState,
  fetchMyPush,
  getActiveSpaceId,
  onActiveSpaceIdChange,
  patchCollabWorkspace,
  patchMyPush,
  pollCollabEvents,
  rotateCollabMemberToken,
  setActiveSpaceId,
  testMyPush,
  updateCollabMember,
  updateCollabSpace,
} from "../core/api/client";

import { lazyBoard } from "./store-bus";
import type { ApprovalPolicy, CollabStateDto, MemberRole, MyPushInput, MyPushSettingsDto, MyPushTestResultDto, PublicMemberDto, TaskCollabDetailDto } from "../core/api/client";
const loadTaskDetail = lazyBoard("loadTaskDetail");
const refresh = lazyBoard("refresh");
const resetSpaceViewCaches = lazyBoard("resetSpaceViewCaches");
const taskDetails = lazyBoard("taskDetails");
/**
 * 多人协作空间状态：与 store.ts 相互引用只发生在函数体内，模块初始化阶段只创建 signal。
 * 拉不到 /collab/state（旧后端或离线）时 role 守卫回落为单机 owner 语义，保持原有体验不中断。
 */

export const collabState = signal<CollabStateDto | null>(null);
export const collabLoadError = signal<string | null>(null);
export const collabBusy = signal(false);
export const collabError = signal<string | null>(null);
export const collabNotice = signal<string | null>(null);
export const taskCollabBusy = signal<string | null>(null);
export const taskCollabError = signal<string | null>(null);
export const activeSpaceId = signal<string>(getActiveSpaceId());
// 与 api.ts 的 ACTIVE_SPACE_ID 单一事实源同步：避免界面显示空间与请求 x-space-id 请求头不一致
onActiveSpaceIdChange((id) => activeSpaceId.set(id));
export const myPush = signal<MyPushSettingsDto | null>(null);
/** 401/403 凭据失效或权限被拒：服务仍在线，不误报离线 */
export const authError = signal<string | null>(null);

let refreshInFlight: Promise<void> | null = null;

export function roleLabel(role: MemberRole): string {
  if (role === "owner") return "负责人";
  if (role === "viewer") return "只读成员";
  return "协作成员";
}

export function identityViaLabel(via: CollabStateDto["me"]["via"]): string {
  if (via === "loopback") return "本机直连";
  if (via === "master") return "主访问密钥";
  return "成员令牌";
}

export const myMemberRole = (): MemberRole => collabState()?.me.role ?? "owner";
export const isViewer = (): boolean => myMemberRole() === "viewer";
export const isCollabOwner = (): boolean => myMemberRole() === "owner";

/** 审批权限：viewer 永不可批；空间设为仅负责人审批时 member 也不可批；未拉到状态时按可批处理并由后端兜底 */
export function activeSpacePolicy(): ApprovalPolicy {
  const s = collabState();
  if (!s) return "members";
  const sid = s.spaceId ?? activeSpaceId();
  return s.spaces?.find((sp) => sp.id === sid)?.approvalPolicy ?? s.workspace.approvalPolicy;
}

export function canApproveCollab(): boolean {
  const s = collabState();
  if (!s) return true;
  if (s.me.role === "viewer") return false;
  return s.me.role === "owner" || activeSpacePolicy() !== "owner_only";
}

type CollabTaskLike = { collab?: { requesterId?: string | null } | null } | null | undefined;

function isSelfRequested(task: CollabTaskLike): boolean {
  const s = collabState();
  return Boolean(s && s.me.role === "member" && task?.collab?.requesterId && task.collab.requesterId === s.me.id);
}

/** 针对具体任务的审批权限：额外拦截「发起人自审」（owner 不受此限） */
export function canApproveTask(task?: CollabTaskLike): boolean {
  if (!canApproveCollab()) return false;
  return !isSelfRequested(task);
}

export function approvalBlockReason(task?: CollabTaskLike): string {
  if (isViewer()) return "你当前是只读角色，不能批准或拒绝；可在下方协作备注里写下处理建议。";
  if (myMemberRole() !== "owner" && activeSpacePolicy() === "owner_only") return "当前空间仅负责人可审批，请联系负责人拍板。";
  if (isSelfRequested(task)) return "发起人不能审批自己派出的任务，请交由其他成员或负责人复核。";
  return "你当前的角色或空间策略不能审批此任务。";
}

export async function refreshCollabState(): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const next = await fetchCollabState();
      collabState.set(next);
      // 不用响应里的 spaceId 覆盖本地选择（响应可能只是请求头回显，慢响应会冲掉用户刚切的空间）
      collabLoadError.set(null);
    } catch (e) {
      // 旁路状态拉取失败绝不把主连接标成 offline
      collabLoadError.set(e instanceof Error ? e.message : String(e));
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

function applyTaskCollabDetail(taskId: string, detail: TaskCollabDetailDto): void {
  taskDetails.update((map) => {
    const cur = map[taskId];
    if (!cur) return map;
    return { ...map, [taskId]: { ...cur, collab: detail } };
  });
}

function isHttpStatus(e: unknown, status: number): boolean {
  return (e as { status?: number } | null)?.status === status;
}

async function runTaskCollabAction(taskId: string, op: "claim" | "assign" | "note", fn: () => Promise<TaskCollabDetailDto>): Promise<boolean> {
  if (taskCollabBusy()) return false;
  taskCollabBusy.set(`${op}:${taskId}`);
  taskCollabError.set(null);
  try {
    const detail = await fn();
    applyTaskCollabDetail(taskId, detail);
    void refresh();
    return true;
  } catch (e) {
    if (isHttpStatus(e, 409)) {
      taskCollabError.set("该任务的协作信息刚被其他成员更新（负责人或备注变动），已同步最新状态，请确认后再操作");
      await loadTaskDetail(taskId);
      void refresh();
    } else {
      taskCollabError.set(e instanceof Error ? e.message : String(e));
    }
    return false;
  } finally {
    taskCollabBusy.set(null);
  }
}

export async function claimTaskByMe(taskId: string): Promise<boolean> {
  if (isViewer()) {
    taskCollabError.set("只读成员不能认领任务，可在下方添加协作备注");
    return false;
  }
  const version = await currentTaskCollabVersion(taskId);
  return runTaskCollabAction(taskId, "claim", () => claimTaskCollab(taskId, version));
}

export async function assignTaskTo(taskId: string, assigneeId: string | null): Promise<boolean> {
  if (isViewer()) {
    taskCollabError.set("只读成员不能指派任务，可在下方添加协作备注");
    return false;
  }
  const version = await currentTaskCollabVersion(taskId);
  return runTaskCollabAction(taskId, "assign", () => assignTaskCollab(taskId, assigneeId, version));
}

export async function submitTaskNote(taskId: string, text: string): Promise<boolean> {
  const clean = text.trim();
  if (!clean) return false;
  return runTaskCollabAction(taskId, "note", () => addTaskNote(taskId, clean));
}

async function currentTaskCollabVersion(taskId: string): Promise<number | undefined> {
  const cached = taskDetails()[taskId]?.collab?.version;
  if (cached !== undefined) return cached;
  await loadTaskDetail(taskId);
  return taskDetails()[taskId]?.collab?.version;
}

async function runAdmin<T>(fn: () => Promise<T>): Promise<T | null> {
  if (collabBusy()) return null;
  collabBusy.set(true);
  collabError.set(null);
  collabNotice.set(null);
  try {
    const result = await fn();
    await refreshCollabState();
    return result;
  } catch (e) {
    collabError.set(e instanceof Error ? e.message : String(e));
    return null;
  } finally {
    collabBusy.set(false);
  }
}

export async function saveCollabWorkspace(input: { name: string; ownerName: string; approvalPolicy: "members" | "owner_only" }): Promise<boolean> {
  const ok = await runAdmin(() => patchCollabWorkspace(input));
  if (!ok) return false;
  collabNotice.set("空间设置已保存并同步给所有成员");
  void refresh();
  return true;
}

/** 创建成员成功后返回仅显示一次的完整令牌与真实角色（不写本地持久化） */
export async function addCollabMemberAction(name: string, role: MemberRole, spaceId?: string): Promise<{ member: PublicMemberDto; token: string } | null> {
  const targetSpace = spaceId ?? (activeSpaceId() !== "default" ? activeSpaceId() : undefined);
  const res = await runAdmin(() => createCollabMember({ name: name.trim(), role, ...(targetSpace ? { spaceId: targetSpace } : {}) }));
  if (!res) return null;
  collabNotice.set(`已添加成员「${res.member.name}」`);
  return { member: res.member, token: res.token };
}

export async function changeCollabMember(
  memberId: string,
  patch: { name?: string; role?: MemberRole; active?: boolean; spaceId?: string; monthlyTokenLimit?: number | null },
): Promise<boolean> {
  const ok = await runAdmin(() => updateCollabMember(memberId, patch));
  if (!ok) return false;
  collabNotice.set(patch.name ? `已将成员改名为「${patch.name.trim()}」` : "成员权限已更新");
  return true;
}

export async function rotateCollabMemberAction(memberId: string): Promise<{ member: PublicMemberDto; token: string } | null> {
  const res = await runAdmin(() => rotateCollabMemberToken(memberId));
  if (!res) return null;
  collabNotice.set(`已为「${res.member.name}」生成新令牌，旧令牌立即失效`);
  return { member: res.member, token: res.token };
}

export async function removeCollabMemberAction(member: PublicMemberDto): Promise<boolean> {
  const ok = await runAdmin(() => deleteCollabMember(member.id));
  if (!ok) return false;
  collabNotice.set(`已移除成员「${member.name}」，其令牌已失效`);
  return true;
}


/** 切换当前查看的协作空间：先落持久化与请求头变量，再清空当前看板缓存并重新拉取当前空间数据 */
export async function switchCollabSpaceAction(id: string): Promise<boolean> {
  const target = id.trim() || "default";
  if (target === activeSpaceId() && target === getActiveSpaceId()) return true;
  await setActiveSpaceId(target);
  activeSpaceId.set(target);
  resetSpaceViewCaches();
  try {
    await Promise.all([refresh(), refreshCollabState()]);
    return true;
  } catch {
    return false;
  }
}

export async function createSpaceAction(name: string, approvalPolicy: ApprovalPolicy): Promise<boolean> {
  const clean = name.trim();
  if (!clean) {
    collabError.set("请填写空间名称");
    return false;
  }
  const ok = await runAdmin(() => createCollabSpace({ name: clean, approvalPolicy }));
  if (!ok) return false;
  collabNotice.set(`已创建工作空间「${clean}」`);
  return true;
}

export async function saveSpaceAction(id: string, patch: { name?: string; approvalPolicy?: ApprovalPolicy }): Promise<boolean> {
  const ok = await runAdmin(() => updateCollabSpace(id, patch));
  if (!ok) return false;
  collabNotice.set("工作空间设置已保存");
  return true;
}

export async function deleteSpaceAction(id: string): Promise<boolean> {
  const ok = await runAdmin(() => deleteCollabSpace(id));
  if (!ok) return false;
  if (activeSpaceId() === id) {
    await setActiveSpaceId(null);
    activeSpaceId.set("default");
    resetSpaceViewCaches();
    void refresh();
  }
  collabNotice.set("空间已删除，原空间任务已归入默认空间");
  return true;
}

export async function loadMyPush(): Promise<void> {
  try {
    myPush.set(await fetchMyPush());
  } catch {
    // 旧后端不支持时静默保留 null
  }
}

export async function saveMyPush(input: MyPushInput): Promise<boolean> {
  if (collabBusy()) return false;
  collabBusy.set(true);
  collabError.set(null);
  try {
    const next = await patchMyPush(input);
    myPush.set(next);
    collabNotice.set("我的远程推送设置已保存（只对你的令牌生效）");
    return true;
  } catch (e) {
    collabError.set(e instanceof Error ? e.message : String(e));
    return false;
  } finally {
    collabBusy.set(false);
  }
}

export async function testMyPushDraft(input: MyPushInput): Promise<MyPushTestResultDto | null> {
  collabError.set(null);
  try {
    return await testMyPush(input);
  } catch (e) {
    collabError.set(e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** 协作事件长轮询循环：变更秒级唤醒刷新看板，空闲超时与异常时退避防空转；返回停止函数供 cleanup 调用。 */
export function startCollabEventLoop(): () => void {
  let alive = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const abort = new AbortController();
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        timer = null;
        resolve();
      }, ms);
      timer = t;
    });
  const loop = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    let since: number | undefined = undefined;
    while (alive) {
      const spaceAtStart = getActiveSpaceId();
      const t0 = Date.now();
      try {
        const batch = await pollCollabEvents(since, 15000, abort.signal);
        if (!alive) break;
        since = batch.seq;
        if (batch.full || batch.events.length > 0) {
          if (getActiveSpaceId() === spaceAtStart) {
            await refresh();
            if (alive) await refreshCollabState();
          } else {
            since = undefined;
          }
        }
        const elapsed = Date.now() - t0;
        // 服务端若立即返回空结果（例如代理不支持长连接），至少间隔 1.2s 再拉，避免忙轮询
        if (batch.events.length === 0 && elapsed < 1200) await sleep(1200 - elapsed);
      } catch {
        if (!alive) break;
        await sleep(3000);
      }
    }
  };
  void loop();
  return () => {
    alive = false;
    abort.abort();
    if (timer) clearTimeout(timer);
  };
}
