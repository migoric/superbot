/**
 * 多人协作空间存储（支持多空间隔离，单机共享后端上的团队模型）。
 * - 成员令牌 `sbt_...` 只存 SHA-256 哈希，完整 token 仅创建/轮换时返回一次；
 * - 主机回环或主 API_KEY 调用方天然是 owner；成员凭 `x-api-key: sbt_...` 接入并绑定所属空间；
 * - 非空但无法识别的凭据一律 401，绝不因来自回环而静默提升为负责人；
 * - 额外承载：多空间（spaces）、成员月度 token 额度与用量计量、成员自有远程推送配置、个人置顶/归档视图。
 *   推送 URL（含 Bark 私钥路径）只落 0600 的 collab.json，公开接口一律只回传 host（域名:端口）不回路径。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { dirname } from 'node:path';
import { siblingDataPath, TASKS_FILE } from '../paths.js';
import { shouldNotifyKind } from '../settings/remote-notify.js';

export type MemberRole = 'owner' | 'member' | 'viewer';
export type ApprovalPolicy = 'members' | 'owner_only';
export type PushNotifyEvents = 'attention' | 'all';
export const HOST_OWNER_ID = 'host-owner';
export const DEFAULT_SPACE_ID = 'default';

export interface CollabWorkspace {
  name: string;
  ownerName: string;
  approvalPolicy: ApprovalPolicy;
}

export interface SpaceDef {
  id: string;
  name: string;
  approvalPolicy: ApprovalPolicy;
  createdAt: number;
}

export interface PublicSpace {
  id: string;
  name: string;
  approvalPolicy: ApprovalPolicy;
  isDefault: boolean;
  createdAt: number | null;
  memberCount: number;
}

export interface MemberPushConfig {
  enabled: boolean;
  barkUrl: string;
  wechatWebhook: string;
  webhookUrl: string;
  events: PushNotifyEvents;
}

export interface PushChannelStatus {
  configured: boolean;
  host: string | null;
}

export interface MyPushSettingsDto {
  enabled: boolean;
  events: PushNotifyEvents;
  bark: PushChannelStatus;
  wechat: PushChannelStatus;
  webhook: PushChannelStatus;
}

export interface MemberUsageDto {
  month: string;
  tokens: number;
  cost: number;
  limit: number | null;
}

interface MemberEntry {
  id: string;
  name: string;
  role: MemberRole;
  tokenHash: string;
  tokenPreview: string;
  active: boolean;
  createdAt: number;
  lastSeenAt: number;
  spaceId?: string;
  monthlyTokenLimit?: number | null;
}

export interface PublicMember {
  id: string;
  name: string;
  role: MemberRole;
  active: boolean;
  isHost: boolean;
  preview: string | null;
  createdAt: number | null;
  lastSeenAt: number | null;
  spaceId: string;
  spaceName: string;
  monthlyTokenLimit: number | null;
  usageTokens: number;
  pushConfigured: boolean;
}

export interface CollabIdentity {
  id: string;
  name: string;
  role: MemberRole;
  via: 'master' | 'loopback' | 'member';
  /** 当前请求生效的空间：成员令牌固定为成员绑定空间；主密钥/回环由请求头或参数指定 */
  spaceId?: string;
}

interface CollabNote {
  id: string;
  memberId: string;
  authorName: string;
  text: string;
  createdAt: number;
}

export interface TaskCollabEntry {
  taskId: string;
  requesterId: string | null;
  requesterName: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  version: number;
  notes: CollabNote[];
  updatedAt: number;
  spaceId?: string;
}

export interface TaskCollabSummary {
  requesterId: string | null;
  requesterName: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  version: number;
  notesCount: number;
}

export interface TaskCollabDetail extends TaskCollabSummary {
  notes: CollabNote[];
}

interface MemberTaskMeta {
  pinned?: boolean;
  archived?: boolean;
  updatedAt: number;
}

interface PersistedCollab {
  version: 1;
  workspace: CollabWorkspace;
  members: MemberEntry[];
  tasks: Record<string, TaskCollabEntry>;
  spaces: SpaceDef[];
  usage: Record<string, Record<string, { tokens: number; cost: number }>>;
  taskUsageCounted: Record<string, number>;
  pushProfiles: Record<string, MemberPushConfig>;
  memberViews: Record<string, Record<string, MemberTaskMeta>>;
}

const DEFAULT_WORKSPACE: CollabWorkspace = { name: 'SuperBot 协作空间', ownerName: '主机负责人', approvalPolicy: 'owner_only' };
const MAX_MEMBERS = 200;
const MAX_NOTES_PER_TASK = 100;
const MAX_TASK_ENTRIES = 50_000;
const MAX_TASK_USAGE_KEYS = 60_000;
const MAX_MEMBER_VIEW_KEYS = 5_000;

let cache: PersistedCollab | null = null;
let loadedFrom: string | null = null;
const lastTouchPersist = new Map<string, number>();

export function collabFilePath(): string {
  if (process.env.SUPERDESK_COLLAB_FILE?.trim()) return process.env.SUPERDESK_COLLAB_FILE.trim();
  if (TASKS_FILE === ':memory:') return ':memory:';
  return siblingDataPath('SUPERDESK_COLLAB_FILE', 'collab.json');
}

function freshState(): PersistedCollab {
  return {
    version: 1,
    workspace: { ...DEFAULT_WORKSPACE },
    members: [],
    tasks: {},
    spaces: [],
    usage: {},
    taskUsageCounted: {},
    pushProfiles: {},
    memberViews: {},
  };
}

function isOptionalHttpUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 500) return false;
  if (v === '') return true;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function validLimit(v: unknown): number | null {
  if (v === null) return null;
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v;
  throw new Error('monthlyTokenLimit 必须是 >= 0 的整数或 null（null 表示不限额度）');
}

function normalizePush(raw: unknown): MemberPushConfig {
  const out = defaultPushProfile();
  if (!raw || typeof raw !== 'object') return out;
  const o = raw as Record<string, unknown>;
  if (typeof o.enabled === 'boolean') out.enabled = o.enabled;
  if (o.events === 'all' || o.events === 'attention') out.events = o.events;
  for (const k of ['barkUrl', 'wechatWebhook', 'webhookUrl'] as const) {
    if (typeof o[k] === 'string' && isOptionalHttpUrl(o[k])) out[k] = o[k];
  }
  return out;
}

function defaultPushProfile(): MemberPushConfig {
  return { enabled: false, barkUrl: '', wechatWebhook: '', webhookUrl: '', events: 'attention' };
}

function load(): PersistedCollab {
  const path = collabFilePath();
  if (cache && loadedFrom === path) return cache;
  const next = freshState();
  if (path !== ':memory:' && existsSync(path)) {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<PersistedCollab>;
      if (raw.workspace && typeof raw.workspace === 'object') {
        const w = raw.workspace;
        next.workspace = {
          name: typeof w.name === 'string' && w.name.trim() ? w.name.slice(0, 60) : DEFAULT_WORKSPACE.name,
          ownerName: typeof w.ownerName === 'string' && w.ownerName.trim() ? w.ownerName.slice(0, 24) : DEFAULT_WORKSPACE.ownerName,
          approvalPolicy: w.approvalPolicy === 'members' ? 'members' : 'owner_only',
        };
      }
      if (Array.isArray(raw.members)) {
        next.members = raw.members.filter((m): m is MemberEntry => Boolean(m && typeof m.id === 'string' && typeof m.tokenHash === 'string'))
          .map((m) => ({ ...m, active: m.active !== false, spaceId: typeof m.spaceId === 'string' ? m.spaceId : DEFAULT_SPACE_ID, monthlyTokenLimit: m.monthlyTokenLimit ?? null }));
      }
      if (raw.tasks && typeof raw.tasks === 'object') next.tasks = raw.tasks;
      if (Array.isArray(raw.spaces)) {
        next.spaces = raw.spaces.filter((sp): sp is SpaceDef =>
          Boolean(sp && typeof sp.id === 'string' && sp.id !== DEFAULT_SPACE_ID && typeof sp.name === 'string' && sp.name.trim()));
      }
      if (raw.usage && typeof raw.usage === 'object') next.usage = raw.usage;
      if (raw.taskUsageCounted && typeof raw.taskUsageCounted === 'object') next.taskUsageCounted = raw.taskUsageCounted;
      if (raw.pushProfiles && typeof raw.pushProfiles === 'object') {
        for (const [k, v] of Object.entries(raw.pushProfiles)) next.pushProfiles[k] = normalizePush(v);
      }
      if (raw.memberViews && typeof raw.memberViews === 'object') next.memberViews = raw.memberViews;
    } catch {
      // 损坏文件不直接覆盖；保留内存空状态并返回默认配置
    }
  }
  cache = next;
  loadedFrom = path;
  return next;
}

function save(state: PersistedCollab): void {
  const path = collabFilePath();
  if (path === ':memory:') return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
  if (existsSync(path)) statSync(path);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && ab.length > 0 && timingSafeEqual(ab, bb);
}

function safeEqualText(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && ab.length > 0 && timingSafeEqual(ab, bb);
}

function isRole(v: unknown): v is MemberRole {
  return v === 'owner' || v === 'member' || v === 'viewer';
}

export function currentMonthKey(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function monthTokens(s: PersistedCollab, memberId: string): number {
  return s.usage[memberId]?.[currentMonthKey()]?.tokens ?? 0;
}

function pushEnabledAny(cfg: MemberPushConfig | undefined): boolean {
  return Boolean(cfg && cfg.enabled && (cfg.barkUrl || cfg.wechatWebhook || cfg.webhookUrl));
}

function toPublic(m: MemberEntry): PublicMember {
  const s = load();
  const spaceId = m.spaceId && getSpace(m.spaceId) ? m.spaceId : DEFAULT_SPACE_ID;
  const sp = getSpace(spaceId);
  return {
    id: m.id,
    name: m.name,
    role: m.role,
    active: m.active,
    isHost: false,
    preview: m.tokenPreview,
    createdAt: m.createdAt,
    lastSeenAt: m.lastSeenAt,
    spaceId,
    spaceName: sp?.name ?? s.workspace.name,
    monthlyTokenLimit: m.monthlyTokenLimit ?? null,
    usageTokens: monthTokens(s, m.id),
    pushConfigured: pushEnabledAny(s.pushProfiles[m.id]),
  };
}

export function hostOwnerPublic(): PublicMember {
  const s = load();
  return {
    id: HOST_OWNER_ID,
    name: s.workspace.ownerName,
    role: 'owner',
    active: true,
    isHost: true,
    preview: null,
    createdAt: null,
    lastSeenAt: null,
    spaceId: DEFAULT_SPACE_ID,
    spaceName: s.workspace.name,
    monthlyTokenLimit: null,
    usageTokens: monthTokens(s, HOST_OWNER_ID),
    pushConfigured: pushEnabledAny(s.pushProfiles[HOST_OWNER_ID]),
  };
}

export function listPublicMembers(): PublicMember[] {
  return [hostOwnerPublic(), ...load().members.map(toPublic)];
}

// ---------------------------------------------------------------- 多空间管理

export function getSpace(id: string): SpaceDef | undefined {
  const s = load();
  if (id === DEFAULT_SPACE_ID) {
    return { id: DEFAULT_SPACE_ID, name: s.workspace.name, approvalPolicy: s.workspace.approvalPolicy, createdAt: 0 };
  }
  return s.spaces.find((sp) => sp.id === id);
}

export function listSpaces(): PublicSpace[] {
  const s = load();
  const defaultSpace: SpaceDef = { id: DEFAULT_SPACE_ID, name: s.workspace.name, approvalPolicy: s.workspace.approvalPolicy, createdAt: 0 };
  const all = [defaultSpace, ...s.spaces.filter((sp) => sp.id !== DEFAULT_SPACE_ID)];
  return all.map((sp) => ({
    id: sp.id,
    name: sp.name,
    approvalPolicy: sp.approvalPolicy,
    isDefault: sp.id === DEFAULT_SPACE_ID,
    createdAt: sp.createdAt || null,
    memberCount: s.members.filter((m) => (m.spaceId ?? DEFAULT_SPACE_ID) === sp.id).length,
  }));
}

export function listSpacesFor(identity: CollabIdentity, activeSpaceId: string): PublicSpace[] {
  const all = listSpaces();
  if (identity.via !== 'member' || identity.role === 'owner') return all;
  return all.filter((sp) => sp.id === activeSpaceId);
}

export function memberSpaceId(memberId: string): string {
  if (memberId === HOST_OWNER_ID) return DEFAULT_SPACE_ID;
  const s = load();
  const m = s.members.find((x) => x.id === memberId);
  const raw = m?.spaceId ?? DEFAULT_SPACE_ID;
  return getSpace(raw) ? raw : DEFAULT_SPACE_ID;
}

export function spacePolicyFor(spaceId: string): ApprovalPolicy {
  return getSpace(spaceId)?.approvalPolicy ?? load().workspace.approvalPolicy;
}

function assertValidSpaceId(raw: unknown): string {
  if (raw === undefined || raw === null) return DEFAULT_SPACE_ID;
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('spaceId 必须是空间 ID 字符串');
  const id = raw.trim();
  if (!getSpace(id)) throw new Error(`空间不存在：${id}`);
  return id;
}

function assertUniqueSpaceName(s: PersistedCollab, name: string, excludeId?: string): void {
  if (!name) throw new Error('空间名称不能为空');
  if (name === s.workspace.name && excludeId !== DEFAULT_SPACE_ID) throw new Error(`已存在同名空间「${name}」`);
  if (s.spaces.some((sp) => sp.id !== excludeId && sp.name === name)) throw new Error(`已存在同名空间「${name}」`);
}

export function createSpace(body: Record<string, unknown>): PublicSpace {
  const s = load();
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 40) : '';
  if (!name) throw new Error('空间名称不能为空');
  assertUniqueSpaceName(s, name);
  const policy = body.approvalPolicy === undefined ? 'owner_only' : body.approvalPolicy;
  if (policy !== 'owner_only' && policy !== 'members') throw new Error('approvalPolicy 必须是 members 或 owner_only');
  const sp: SpaceDef = { id: `sp_${randomBytes(4).toString('hex')}`, name, approvalPolicy: policy, createdAt: Date.now() };
  s.spaces.push(sp);
  save(s);
  return listSpaces().find((x) => x.id === sp.id)!;
}

export function updateSpace(id: string, body: Record<string, unknown>): PublicSpace {
  const s = load();
  if (id === DEFAULT_SPACE_ID) {
    updateWorkspace({
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.approvalPolicy !== undefined ? { approvalPolicy: body.approvalPolicy } : {}),
    });
    return listSpaces().find((x) => x.id === DEFAULT_SPACE_ID)!;
  }
  const sp = s.spaces.find((x) => x.id === id);
  if (!sp) throw new Error('空间不存在');
  if (body.name !== undefined) {
    if (typeof body.name !== 'string') throw new Error('空间名称必须是字符串');
    const name = body.name.trim().slice(0, 40);
    assertUniqueSpaceName(s, name, sp.id);
    sp.name = name;
  }
  if (body.approvalPolicy !== undefined) {
    if (body.approvalPolicy !== 'members' && body.approvalPolicy !== 'owner_only') {
      throw new Error('approvalPolicy 必须是 members 或 owner_only');
    }
    sp.approvalPolicy = body.approvalPolicy;
  }
  save(s);
  return listSpaces().find((x) => x.id === id)!;
}

/** 删除空间：默认空间与仍绑定成员的空间不可删；删除后该空间历史任务自动回落到默认空间（任务 spaceId 解析按空间存在性回退）。 */
export function deleteSpace(id: string): void {
  if (id === DEFAULT_SPACE_ID) throw new Error('默认空间不可删除');
  const s = load();
  const idx = s.spaces.findIndex((x) => x.id === id);
  if (idx < 0) throw new Error('空间不存在');
  if (s.members.some((m) => (m.spaceId ?? DEFAULT_SPACE_ID) === id)) {
    throw new Error('该空间仍有成员，请先把成员移到其他空间再删除');
  }
  s.spaces.splice(idx, 1);
  save(s);
}

export function getWorkspace(): CollabWorkspace {
  return { ...load().workspace };
}

export function updateWorkspace(body: Record<string, unknown>): CollabWorkspace {
  const s = load();
  if (typeof body.name === 'string') {
    const v = body.name.trim().slice(0, 60);
    if (!v) throw new Error('空间名称不能为空');
    if (s.spaces.some((sp) => sp.name === v)) throw new Error(`已存在同名空间「${v}」`);
    s.workspace.name = v;
  }
  if (typeof body.ownerName === 'string') {
    const v = body.ownerName.trim().slice(0, 24);
    if (!v) throw new Error('负责人显示名不能为空');
    if (s.members.some((m) => m.name === v)) throw new Error(`负责人显示名不能与现有成员「${v}」同名`);
    s.workspace.ownerName = v;
  }
  if (body.approvalPolicy !== undefined) {
    if (body.approvalPolicy !== 'members' && body.approvalPolicy !== 'owner_only') {
      throw new Error('approvalPolicy 必须是 members 或 owner_only');
    }
    s.workspace.approvalPolicy = body.approvalPolicy;
  }
  save(s);
  return getWorkspace();
}

// ---------------------------------------------------------------- 成员管理

export function createMember(body: Record<string, unknown>): { member: PublicMember; token: string } {
  const s = load();
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 24) : '';
  const role = body.role === undefined ? 'member' : body.role;
  assertUniqueMemberName(s, name);
  if (!isRole(role)) throw new Error('角色必须是 owner、member 或 viewer');
  const spaceId = assertValidSpaceId(body.spaceId);
  const monthlyTokenLimit = body.monthlyTokenLimit === undefined ? null : validLimit(body.monthlyTokenLimit);
  if (s.members.filter((m) => m.active).length >= MAX_MEMBERS) throw new Error(`最多 ${MAX_MEMBERS} 名启用成员`);
  const token = `sbt_${randomBytes(24).toString('base64url')}`;
  const now = Date.now();
  const entry: MemberEntry = {
    id: `mb_${randomBytes(5).toString('hex')}`,
    name,
    role,
    tokenHash: sha256(token),
    tokenPreview: `••••${token.slice(-4)}`,
    active: true,
    createdAt: now,
    lastSeenAt: now,
    spaceId,
    monthlyTokenLimit,
  };
  s.members.push(entry);
  save(s);
  return { member: toPublic(entry), token };
}

export function updateMember(id: string, body: Record<string, unknown>): PublicMember {
  if (id === HOST_OWNER_ID) throw new Error('主机负责人由本机回环与主密钥代表，不能停用或改角色');
  const s = load();
  const m = s.members.find((x) => x.id === id);
  if (!m) throw new Error('成员不存在');
  if (body.role !== undefined) {
    if (!isRole(body.role)) throw new Error('角色必须是 owner、member 或 viewer');
    m.role = body.role;
  }
  if (body.active !== undefined) {
    if (typeof body.active !== 'boolean') throw new Error('active 必须是布尔值');
    m.active = body.active;
  }
  if (body.name !== undefined) {
    if (typeof body.name !== 'string') throw new Error('成员名称必须是字符串');
    const v = body.name.trim().slice(0, 24);
    if (!v) throw new Error('成员名称不能为空');
    assertUniqueMemberName(s, v, m.id);
    m.name = v;
  }
  if (body.spaceId !== undefined) {
    m.spaceId = assertValidSpaceId(body.spaceId);
  }
  if ('monthlyTokenLimit' in body) {
    m.monthlyTokenLimit = validLimit(body.monthlyTokenLimit);
  }
  save(s);
  return toPublic(m);
}

function assertUniqueMemberName(state: PersistedCollab, name: string, excludeId?: string): void {
  if (!name) throw new Error('成员名称不能为空');
  if (name === state.workspace.ownerName) throw new Error('成员名称不能与主机负责人同名');
  if (state.members.some((m) => m.id !== excludeId && m.name === name)) {
    throw new Error(`已有同名成员「${name}」，请换一个名字以便区分实名记录`);
  }
}

export function rotateMemberToken(id: string): { member: PublicMember; token: string } {
  const s = load();
  const m = s.members.find((x) => x.id === id);
  if (!m) throw new Error('成员不存在');
  const token = `sbt_${randomBytes(24).toString('base64url')}`;
  m.tokenHash = sha256(token);
  m.tokenPreview = `••••${token.slice(-4)}`;
  save(s);
  return { member: toPublic(m), token };
}

export function removeMember(id: string): void {
  if (id === HOST_OWNER_ID) throw new Error('主机负责人不能被移除');
  const s = load();
  const idx = s.members.findIndex((x) => x.id === id);
  if (idx < 0) throw new Error('成员不存在');
  s.members.splice(idx, 1);
  delete s.memberViews[id];
  save(s);
}

export function collabSnapshotFor(identity: CollabIdentity, activeSpaceId?: string) {
  const effectiveSpaceId = activeSpaceId ?? identity.spaceId ?? memberSpaceId(identity.id);
  return {
    workspace: getWorkspace(),
    me: { ...identity, spaceId: effectiveSpaceId },
    spaceId: effectiveSpaceId,
    spaces: listSpacesFor(identity, effectiveSpaceId),
    myUsage: memberUsageDto(identity.id),
    members: identity.via === 'member'
      ? listPublicMembers().filter((m) => m.isHost || (m.spaceId ?? DEFAULT_SPACE_ID) === effectiveSpaceId)
      : listPublicMembers(),
  };
}

/**
 * 统一鉴权：同时支持主 API_KEY、回环（未设 API_KEY 时）与成员令牌。
 * 语义与 auth.ts 保持兼容，并保证非空错误凭据在任何来源下都返回 401。
 */
export function authenticateCollabRequest(apiKeyHeader: string | undefined, isLoopback: boolean, masterKey: string | undefined):
  | { ok: true; identity: CollabIdentity }
  | { ok: false; status: number; error: string } {
  const s = load();
  const key = (apiKeyHeader ?? '').trim();

  if (masterKey && key && safeEqualText(key, masterKey)) {
    return { ok: true, identity: { id: HOST_OWNER_ID, name: s.workspace.ownerName, role: 'owner', via: 'master', spaceId: DEFAULT_SPACE_ID } };
  }

  if (key) {
    const hash = sha256(key);
    const member = s.members.find((m) => safeEqualHex(m.tokenHash, hash));
    if (member) {
      if (!member.active) return { ok: false, status: 403, error: '该协作成员已被停用，请联系空间负责人' };
      member.lastSeenAt = Date.now();
      const lastWrite = lastTouchPersist.get(member.id) ?? 0;
      if (member.lastSeenAt - lastWrite > 60_000) {
        lastTouchPersist.set(member.id, member.lastSeenAt);
        save(s);
      }
      return { ok: true, identity: { id: member.id, name: member.name, role: member.role, via: 'member', spaceId: member.spaceId ?? DEFAULT_SPACE_ID } };
    }
    return { ok: false, status: 401, error: masterKey ? '无效凭据：需要 x-api-key 或有效的成员令牌' : '无效的成员令牌或访问密钥' };
  }

  if (masterKey) return { ok: false, status: 401, error: '无效凭据：需要 x-api-key' };
  if (isLoopback) return { ok: true, identity: { id: HOST_OWNER_ID, name: s.workspace.ownerName, role: 'owner', via: 'loopback', spaceId: DEFAULT_SPACE_ID } };
  return { ok: false, status: 403, error: '服务未配置 API_KEY，出于安全仅允许本机访问；如需远程调用请使用成员令牌或开启局域网配对' };
}

/** 角色路由权限矩阵：viewer 只读（可评论、可配本人推送）；member 做任务/专员/自动化；owner 独占空间配置、成员、密钥、备份与放权。 */
export function authorizeCollabRoute(identity: CollabIdentity, method: string, pathname: string):
  { ok: true } | { ok: false; status: number; error: string } {
  if (identity.role === 'owner') return { ok: true };

  if (pathname === '/context/file') {
    return { ok: false, status: 403, error: '读取 Mac 本机路径附件仅限负责人使用；成员可直接粘贴文本或用文件选择器读取本机文件' };
  }

  const isSpacesRead = (method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD') && (pathname === '/collab/spaces' || pathname.startsWith('/collab/spaces/'));
  const ownerOnly = !isSpacesRead && (pathname.startsWith('/settings')
    || pathname === '/collab/workspace'
    || pathname === '/collab/spaces'
    || pathname.startsWith('/collab/spaces/')
    || pathname === '/collab/members'
    || pathname.startsWith('/collab/members/')
    || pathname.startsWith('/coders/credentials')
    || pathname === '/webhooks'
    || pathname.startsWith('/webhooks/')
    || pathname === '/backup'
    || pathname === '/mcp'
    || pathname.startsWith('/mcp/')
    || pathname === '/gateway/trust'
    || pathname === '/context/file'
    || pathname === '/audit'
    || pathname === '/memory'
    || pathname.startsWith('/memory/')
    || pathname === '/feedback'
    || pathname === '/web/source-stats'
    || pathname.startsWith('/web/source-stats/')
    || pathname === '/skills' || pathname.startsWith('/agents')
    || pathname.startsWith('/skills/')
    || pathname === '/external-sessions'
    || pathname === '/search/files');

  if (ownerOnly) return { ok: false, status: 403, error: '该配置与空间管理操作仅限负责人执行' };

  // 任何角色（含 viewer）都能配置本人远程推送通道、测试本人推送
  if (pathname === '/collab/me/push' || pathname === '/collab/me/push/test') return { ok: true };

  if (identity.role === 'member') return { ok: true };

  // viewer
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD') return { ok: true };
  if (m === 'POST' && /^\/tasks\/[^/]+\/notes$/.test(pathname)) return { ok: true };
  return { ok: false, status: 403, error: '当前是只读角色，不能派活、审批或修改任务状态（可添加协作备注）' };
}

export function canApproveByPolicy(identity: CollabIdentity, taskId?: string): { ok: true } | { ok: false; status: number; error: string } {
  if (identity.role === 'viewer') return { ok: false, status: 403, error: '只读成员不能审批任务' };
  const s = load();
  const spId = (taskId ? s.tasks[taskId]?.spaceId : undefined) ?? identity.spaceId ?? DEFAULT_SPACE_ID;
  if (spacePolicyFor(spId) === 'owner_only' && identity.role !== 'owner') {
    return { ok: false, status: 403, error: '当前空间设置为「仅负责人可审批」，请联系负责人拍板' };
  }
  if (identity.role === 'member' && taskId && s.tasks[taskId]?.requesterId === identity.id) {
    return { ok: false, status: 403, error: '发起人不能审批自己派出的任务，请交由其他成员或负责人复核' };
  }
  return { ok: true };
}

function ensureEntry(state: PersistedCollab, taskId: string): TaskCollabEntry {
  const existing = state.tasks[taskId];
  if (existing) return existing;
  const entry: TaskCollabEntry = {
    taskId,
    requesterId: null,
    requesterName: null,
    assigneeId: null,
    assigneeName: null,
    version: 0,
    notes: [],
    updatedAt: Date.now(),
    spaceId: DEFAULT_SPACE_ID,
  };
  state.tasks[taskId] = entry;
  pruneCollabTaskEntries(state.tasks, MAX_TASK_ENTRIES);
  return entry;
}

/**
 * 协作索引淘汰：只优先淘汰「完全无协作信息」的空条目（requester/assignee 均为空且无备注），
 * 带真实协作数据的条目上限提高到 5 万条，避免旧逻辑 2000 条滚动把老任务的发起人/负责人/备注静默抹掉。
 */
export function pruneCollabTaskEntries(tasks: Record<string, TaskCollabEntry>, max: number): void {
  const keys = Object.keys(tasks);
  if (keys.length <= max) return;
  let excess = keys.length - max;
  const empty = keys
    .map((k) => tasks[k])
    .filter((e): e is TaskCollabEntry => Boolean(e) && !e.requesterId && !e.assigneeId && e.notes.length === 0)
    .sort((a, b) => a.updatedAt - b.updatedAt);
  for (const e of empty) {
    if (excess <= 0) break;
    delete tasks[e.taskId];
    excess -= 1;
  }
  if (excess > 0) {
    const rest = Object.keys(tasks).map((k) => tasks[k]).filter((e): e is TaskCollabEntry => Boolean(e)).sort((a, b) => a.updatedAt - b.updatedAt);
    for (const e of rest.slice(0, excess)) delete tasks[e.taskId];
  }
}

function resolveName(state: PersistedCollab, id: string | null, fallback: string | null): string | null {
  if (!id) return null;
  if (id === HOST_OWNER_ID) return state.workspace.ownerName;
  return state.members.find((m) => m.id === id)?.name ?? fallback;
}

function toSummary(state: PersistedCollab, entry: TaskCollabEntry | undefined): TaskCollabSummary {
  if (!entry) return { requesterId: null, requesterName: null, assigneeId: null, assigneeName: null, version: 0, notesCount: 0 };
  return {
    requesterId: entry.requesterId,
    requesterName: resolveName(state, entry.requesterId, entry.requesterName),
    assigneeId: entry.assigneeId,
    assigneeName: resolveName(state, entry.assigneeId, entry.assigneeName),
    version: entry.version,
    notesCount: entry.notes.length,
  };
}

/** 把存储的成员 ID 还原成可核算配额/用量的真实身份；成员已删除时回落主机负责人，不伪造成员 */
export function identityForMemberId(memberId: string | undefined, spaceId?: string): CollabIdentity {
  const s = load();
  if (memberId && memberId !== HOST_OWNER_ID) {
    const m = s.members.find((x) => x.id === memberId && x.active !== false);
    if (m) return { id: m.id, name: m.name, role: m.role, via: 'member', spaceId: m.spaceId ?? spaceId ?? DEFAULT_SPACE_ID };
  }
  return { id: HOST_OWNER_ID, name: s.workspace.ownerName, role: 'owner', via: 'loopback', spaceId: spaceId ?? DEFAULT_SPACE_ID };
}

export function recordTaskRequester(taskId: string, identity: CollabIdentity, spaceId?: string): void {
  const s = load();
  const entry = ensureEntry(s, taskId);
  entry.requesterId = identity.id;
  entry.requesterName = identity.name;
  const sp = spaceId ?? identity.spaceId ?? (identity.via === 'member' ? memberSpaceId(identity.id) : DEFAULT_SPACE_ID);
  if (getSpace(sp)) entry.spaceId = sp;
  entry.updatedAt = Date.now();
  save(s);
}

export function taskCollabSpace(taskId: string): string | undefined {
  return load().tasks[taskId]?.spaceId;
}

export function taskCollabSummary(taskId: string): TaskCollabSummary {
  const s = load();
  return toSummary(s, s.tasks[taskId]);
}

export function taskCollabDetail(taskId: string): TaskCollabDetail {
  const s = load();
  const entry = s.tasks[taskId];
  return { ...toSummary(s, entry), notes: entry ? entry.notes.slice() : [] };
}

type VersionedResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string; current?: TaskCollabSummary };

function checkVersion(entry: TaskCollabEntry, expectedVersion: unknown, state: PersistedCollab): { ok: false; status: 409; error: string; current: TaskCollabSummary } | null {
  if (expectedVersion !== undefined && expectedVersion !== null) {
    if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion)) {
      return null; // 非法 expectedVersion 由下方参数错误处理，这里不当作冲突
    }
    if (entry.version !== expectedVersion) {
      return { ok: false, status: 409, error: '任务协作信息已被其他成员更新，请刷新后重试', current: toSummary(state, entry) };
    }
  }
  return null;
}

export function claimTask(taskId: string, identity: CollabIdentity, expectedVersion?: unknown): VersionedResult<TaskCollabDetail> {
  const s = load();
  const entry = ensureEntry(s, taskId);
  if (expectedVersion !== undefined && expectedVersion !== null && typeof expectedVersion !== 'number') {
    return { ok: false, status: 400, error: 'expectedVersion 必须是整数' };
  }
  const conflict = checkVersion(entry, expectedVersion, s);
  if (conflict) return conflict;
  if (entry.assigneeId !== identity.id) {
    entry.assigneeId = identity.id;
    entry.assigneeName = identity.name;
    entry.version += 1;
    entry.updatedAt = Date.now();
    save(s);
  }
  return { ok: true, value: { ...toSummary(s, entry), notes: entry.notes.slice() } };
}

export function assignTask(taskId: string, assigneeId: string | null, expectedVersion?: unknown): VersionedResult<TaskCollabDetail> {
  const s = load();
  const entry = ensureEntry(s, taskId);
  if (expectedVersion !== undefined && expectedVersion !== null && typeof expectedVersion !== 'number') {
    return { ok: false, status: 400, error: 'expectedVersion 必须是整数' };
  }
  const conflict = checkVersion(entry, expectedVersion, s);
  if (conflict) return conflict;

  if (assigneeId !== null) {
    const target = assigneeId === HOST_OWNER_ID
      ? { id: HOST_OWNER_ID, name: s.workspace.ownerName }
      : s.members.find((m) => m.id === assigneeId && m.active);
    if (!target) return { ok: false, status: 400, error: '被指派人不存在或已停用' };
    const targetMemberSpace = target.id === HOST_OWNER_ID ? DEFAULT_SPACE_ID : memberSpaceId(target.id);
    const targetSpace = target.id === HOST_OWNER_ID ? (entry.spaceId ?? DEFAULT_SPACE_ID) : targetMemberSpace;
    if (target.id !== HOST_OWNER_ID && targetSpace !== (entry.spaceId ?? DEFAULT_SPACE_ID)) {
      return { ok: false, status: 400, error: '该成员不在任务所在的空间，不能跨空间指派' };
    }
    if (entry.assigneeId === target.id) return { ok: true, value: { ...toSummary(s, entry), notes: entry.notes.slice() } };
    entry.assigneeId = target.id;
    entry.assigneeName = target.name;
  } else {
    if (entry.assigneeId === null) return { ok: true, value: { ...toSummary(s, entry), notes: entry.notes.slice() } };
    entry.assigneeId = null;
    entry.assigneeName = null;
  }
  entry.version += 1;
  entry.updatedAt = Date.now();
  save(s);
  return { ok: true, value: { ...toSummary(s, entry), notes: entry.notes.slice() } };
}

export function addTaskNote(taskId: string, identity: CollabIdentity, text: string): VersionedResult<TaskCollabDetail> {
  const clean = text.trim();
  if (!clean || clean.length > 1000) return { ok: false, status: 400, error: '备注长度须在 1 到 1000 字之间' };
  const s = load();
  const entry = ensureEntry(s, taskId);
  entry.notes.push({ id: `cn_${randomBytes(5).toString('hex')}`, memberId: identity.id, authorName: identity.name, text: clean, createdAt: Date.now() });
  if (entry.notes.length > MAX_NOTES_PER_TASK) entry.notes = entry.notes.slice(-MAX_NOTES_PER_TASK);
  entry.version += 1;
  entry.updatedAt = Date.now();
  save(s);
  return { ok: true, value: { ...toSummary(s, entry), notes: entry.notes.slice() } };
}

// ---------------------------------------------------------------- 个人置顶 / 归档视图

export function memberMetaFor(memberId: string, taskId: string, base: { customTitle?: string; archived: boolean; pinned: boolean }): { customTitle?: string; archived: boolean; pinned: boolean } {
  if (memberId === HOST_OWNER_ID) return base;
  const v = load().memberViews[memberId]?.[taskId];
  return { ...base, pinned: Boolean(v?.pinned), archived: Boolean(v?.archived) };
}

export function updateMemberMeta(memberId: string, taskId: string, patch: { archived?: unknown; pinned?: unknown }): { pinned: boolean; archived: boolean } {
  if (patch.archived !== undefined && typeof patch.archived !== 'boolean') throw new Error('archived 必须是布尔值');
  if (patch.pinned !== undefined && typeof patch.pinned !== 'boolean') throw new Error('pinned 必须是布尔值');
  const s = load();
  const byMember = s.memberViews[memberId] ?? (s.memberViews[memberId] = {});
  const cur: MemberTaskMeta = { ...(byMember[taskId] ?? {}), updatedAt: Date.now() };
  if (patch.archived !== undefined) cur.archived = patch.archived;
  if (patch.pinned !== undefined) cur.pinned = patch.pinned;
  byMember[taskId] = cur;
  const keys = Object.keys(byMember);
  if (keys.length > MAX_MEMBER_VIEW_KEYS) {
    const sortedKeys = keys.sort((a, b) => byMember[a].updatedAt - byMember[b].updatedAt);
    for (const k of sortedKeys.slice(0, keys.length - MAX_MEMBER_VIEW_KEYS)) delete byMember[k];
  }
  save(s);
  return { pinned: Boolean(cur.pinned), archived: Boolean(cur.archived) };
}

// ---------------------------------------------------------------- 月度 token 计量与成员额度

function tokensOfUsage(u: unknown): number {
  if (!u || typeof u !== 'object') return 0;
  const r = u as Record<string, unknown>;
  const n = (k: string) => (typeof r[k] === 'number' && Number.isFinite(r[k]) && (r[k] as number) > 0 ? (r[k] as number) : 0);
  return n('inputTokens') + n('outputTokens') + n('cacheReadTokens') + n('cacheCreationTokens');
}

function costOfUsage(u: unknown): number {
  if (!u || typeof u !== 'object') return 0;
  const v = (u as Record<string, unknown>).costEstimate;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** 增量累计任务 token 用量到发起人名下：按 taskUsageCounted 记录已记账量，只累加正差值，绝不重复计数。 */
export function syncCollabUsage(records: Array<Record<string, unknown>>): void {
  const s = load();
  const month = currentMonthKey();
  let dirty = false;
  for (const rec of records) {
    const taskId = String(rec.taskId ?? '');
    if (!taskId) continue;
    const u = rec.usageTotal ?? (rec.result as { totalUsage?: unknown } | undefined)?.totalUsage;
    const total = tokensOfUsage(u);
    if (total <= 0) continue;
    const prev = s.taskUsageCounted[taskId] ?? 0;
    if (total <= prev) continue;
    s.taskUsageCounted[taskId] = total;
    const requesterId = s.tasks[taskId]?.requesterId;
    if (requesterId) {
      const delta = total - prev;
      const costDelta = costOfUsage(u) * (delta / total);
      const byMonth = s.usage[requesterId] ?? (s.usage[requesterId] = {});
      const cur = byMonth[month] ?? { tokens: 0, cost: 0 };
      byMonth[month] = { tokens: cur.tokens + delta, cost: cur.cost + costDelta };
    }
    dirty = true;
  }
  if (!dirty) return;
  const countedKeys = Object.keys(s.taskUsageCounted);
  if (countedKeys.length > MAX_TASK_USAGE_KEYS) {
    for (const k of countedKeys.slice(0, countedKeys.length - MAX_TASK_USAGE_KEYS)) delete s.taskUsageCounted[k];
  }
  save(s);
}

export function memberUsageDto(memberId: string): MemberUsageDto {
  const s = load();
  const month = currentMonthKey();
  const cur = s.usage[memberId]?.[month];
  const m = memberId === HOST_OWNER_ID ? undefined : s.members.find((x) => x.id === memberId);
  return {
    month,
    tokens: cur?.tokens ?? 0,
    cost: Math.round((cur?.cost ?? 0) * 1e6) / 1e6,
    limit: m?.monthlyTokenLimit ?? null,
  };
}

export function checkMemberQuota(identity: CollabIdentity): { ok: true } | { ok: false; status: number; error: string } {
  if (identity.via !== 'member' || identity.id === HOST_OWNER_ID) return { ok: true };
  const m = load().members.find((x) => x.id === identity.id);
  if (!m || m.monthlyTokenLimit === null || m.monthlyTokenLimit === undefined) return { ok: true };
  const used = monthTokens(load(), m.id);
  if (used >= m.monthlyTokenLimit) {
    return {
      ok: false,
      status: 429,
      error: `本月模型额度已用完（已用 ${used.toLocaleString()} / 上限 ${m.monthlyTokenLimit.toLocaleString()} tokens），请联系负责人调整额度`,
    };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- 成员自有远程推送配置

function hostOf(url: string): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function pushDto(cfg: MemberPushConfig): MyPushSettingsDto {
  return {
    enabled: cfg.enabled,
    events: cfg.events,
    bark: { configured: Boolean(cfg.barkUrl), host: hostOf(cfg.barkUrl) },
    wechat: { configured: Boolean(cfg.wechatWebhook), host: hostOf(cfg.wechatWebhook) },
    webhook: { configured: Boolean(cfg.webhookUrl), host: hostOf(cfg.webhookUrl) },
  };
}

export function getMyPushSettings(memberId: string): MyPushSettingsDto {
  return pushDto(load().pushProfiles[memberId] ?? defaultPushProfile());
}

export function updateMyPushSettings(memberId: string, body: Record<string, unknown>): MyPushSettingsDto {
  const s = load();
  const cur = { ...(s.pushProfiles[memberId] ?? defaultPushProfile()) };
  if ('enabled' in body) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
    cur.enabled = body.enabled;
  }
  if ('events' in body) {
    if (body.events !== 'attention' && body.events !== 'all') throw new Error('events 必须是 attention 或 all');
    cur.events = body.events;
  }
  for (const k of ['barkUrl', 'wechatWebhook', 'webhookUrl'] as const) {
    if (k in body && body[k] !== undefined) {
      if (typeof body[k] !== 'string' || !isOptionalHttpUrl(body[k])) {
        throw new Error(`${k} 必须是 http(s) 链接（传空字符串清除）且长度不超过 500`);
      }
      cur[k] = (body[k] as string).trim();
    }
  }
  s.pushProfiles[memberId] = cur;
  save(s);
  return pushDto(cur);
}

/** 未保存先测试：body 里非空字段覆盖草稿，未传字段沿用已保存配置；绝不打印或回传完整 URL。 */
export function draftPushProfileForTest(memberId: string, body: Record<string, unknown>): MemberPushConfig {
  const base = { ...(load().pushProfiles[memberId] ?? defaultPushProfile()) };
  for (const k of ['barkUrl', 'wechatWebhook', 'webhookUrl'] as const) {
    if (k in body && body[k] !== undefined) {
      if (typeof body[k] !== 'string' || !isOptionalHttpUrl(body[k])) {
        throw new Error(`${k} 必须是 http(s) 链接且长度不超过 500`);
      }
      if ((body[k] as string).trim()) base[k] = (body[k] as string).trim();
    }
  }
  if (body.events === 'attention' || body.events === 'all') base.events = body.events;
  return base;
}

/** 按任务与事件类型计算需要推送的成员收件人（已按成员去重、过滤开关与事件偏好），不泄露 URL。 */
export function pushRecipientsForTask(taskId: string, kind: 'approval' | 'failed' | 'done'): Array<{ memberId: string; name: string; cfg: MemberPushConfig }> {
  const s = load();
  const entry = s.tasks[taskId];
  const assignee = entry?.assigneeId ?? null;
  const rawRequester = entry?.requesterId ?? null;
  // 定时/Webhook 的发起人是伪成员 ID（automation:xxx / webhook:xxx），推送必须回落到负责人本人，不能丢掉
  const requester = rawRequester && (rawRequester.startsWith('automation:') || rawRequester.startsWith('webhook:')) ? HOST_OWNER_ID : rawRequester;
  const ids: string[] = [];
  if (kind === 'approval') {
    // 待审批优先推给负责人（被指派人）；未指派时推给发起人，提醒处理或协调审批
    if (assignee) ids.push(assignee);
    else if (requester) ids.push(requester);
    else ids.push(HOST_OWNER_ID);
  } else {
    if (requester) ids.push(requester);
    if (assignee && assignee !== requester) ids.push(assignee);
  }
  const out: Array<{ memberId: string; name: string; cfg: MemberPushConfig }> = [];
  for (const id of [...new Set(ids)]) {
    const cfg = s.pushProfiles[id];
    if (!pushEnabledAny(cfg)) continue;
    if (!shouldNotifyKind(kind, cfg.events)) continue;
    const m = id === HOST_OWNER_ID ? undefined : s.members.find((x) => x.id === id && x.active);
    if (id !== HOST_OWNER_ID && !m) continue;
    out.push({ memberId: id, name: m?.name ?? s.workspace.ownerName, cfg });
  }
  return out;
}

/** 读取某成员本人的推送配置（供「指派给你」等定向提醒使用，返回配置与是否开启） */
export function memberPushProfile(memberId: string): { name: string; enabled: boolean; cfg: MemberPushConfig } {
  const s = load();
  const m = memberId === HOST_OWNER_ID ? undefined : s.members.find((x) => x.id === memberId && x.active);
  const exists = memberId === HOST_OWNER_ID || Boolean(m);
  const cfg = s.pushProfiles[memberId] ?? defaultPushProfile();
  return { name: m?.name ?? s.workspace.ownerName, enabled: exists && pushEnabledAny(cfg), cfg };
}
