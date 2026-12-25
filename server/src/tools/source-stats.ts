/**
 * 来源可达性持久化记忆（P0-3a，也是 RSI R1 的第一条生产级「避坑经验」）：
 * - 按域名滚动记录最近 7 天抓取成功/失败样本（每域名最多留 30 条事件，30 天无活动自动清理，上限 2000 域名）；
 * - 跨进程重启持久（web-source-stats.json，tmp+rename 原子替换）；
 * - 用途：
 *   1) fetch_webpage 成功/失败时自动记账（与 5 分钟内存熔断互补：内存熔断管当下 90s 冷却，这里管跨天的长期可达性）；
 *   2) web_search 候选列表里给「近 7 天抓取成功率低」的域名打标，让模型优先挑可达来源精读原文（软引导，不误杀已恢复网站）；
 *   3) researcher system prompt 注入「长期避坑名单」提示；
 *   4) 提供查询与手动重置接口（误记/网站恢复后可一键清除该域名负面记录）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { siblingDataPath } from '../paths.js';

interface DomainEvent { at: number; ok: boolean; status?: number }
interface DomainRecord { events: DomainEvent[]; updatedAt: number; lastError?: string }
interface SourceStatsFile { version: 1; domains: Record<string, DomainRecord> }

export interface DomainReachability {
  host: string;
  ok7d: number;
  fail7d: number;
  samples7d: number;
  successRate7d: number;
  /** 是否进入长期避坑名单（7 天内失败 ≥4 且成功率 ≤25%，样本 ≥4） */
  avoid: boolean;
  lastError?: string;
}

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_DOMAINS = 2_000;

function defaultFile(): string {
  return process.env.SUPERDESK_SOURCE_STATS_FILE?.trim() || siblingDataPath('SUPERDESK_SOURCE_STATS_FILE', 'web-source-stats.json');
}

export function hostOfSource(urlOrHost: string): string {
  const raw = String(urlOrHost ?? '').trim();
  if (!raw) return '';
  try {
    return new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export class SourceStatsStore {
  private data: SourceStatsFile = { version: 1, domains: {} };
  private dirty = false;
  private lastPersistAt = 0;

  constructor(opts: { file?: string; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    const f = opts.file !== undefined ? (opts.file === ':memory:' ? undefined : opts.file) : defaultFile() === ':memory:' ? undefined : defaultFile();
    this.file = f;
    if (this.file && existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, 'utf8')) as SourceStatsFile;
        if (raw && raw.domains && typeof raw.domains === 'object') {
          this.data.domains = raw.domains;
          this.prune(this.now());
        }
      } catch {
        // 损坏文件保留原样，以空表起步
      }
    }
  }

  private readonly now: () => number;
  private readonly file?: string;

  private prune(now: number): void {
    for (const [host, rec] of Object.entries(this.data.domains)) {
      rec.events = (rec.events ?? []).filter((e) => now - e.at <= STALE_MS).slice(-30);
      if (rec.events.length === 0 || now - rec.updatedAt > STALE_MS) {
        delete this.data.domains[host];
      }
    }
    const keys = Object.keys(this.data.domains);
    if (keys.length > MAX_DOMAINS) {
      keys.sort((a, b) => this.data.domains[a]!.updatedAt - this.data.domains[b]!.updatedAt);
      for (const k of keys.slice(0, keys.length - MAX_DOMAINS)) delete this.data.domains[k];
    }
  }

  flush(): void {
    if (!this.dirty || !this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.data)}\n`, 'utf8');
      renameSync(tmp, this.file);
      this.dirty = false;
      this.lastPersistAt = this.now();
    } catch {
      // 写失败保留 dirty，下次 flush 重试
    }
  }

  private flushTimer?: ReturnType<typeof setTimeout>;
  private touchSave(): void {
    this.dirty = true;
    if (this.now() - this.lastPersistAt >= 2_000) {
      this.flush();
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        this.flush();
      }, 1_200);
      this.flushTimer.unref?.();
    }
  }

  record(urlOrHost: string, ok: boolean, error?: string): void {
    const host = hostOfSource(urlOrHost);
    if (!host) return;
    const now = this.now();
    const rec = this.data.domains[host] ?? { events: [], updatedAt: now };
    rec.events.push({ at: now, ok });
    rec.events = rec.events.filter((e) => now - e.at <= STALE_MS).slice(-30);
    rec.updatedAt = now;
    if (!ok && error) rec.lastError = error.replace(/\s+/g, ' ').slice(0, 160);
    if (ok) rec.lastError = undefined;
    this.data.domains[host] = rec;
    if (Object.keys(this.data.domains).length > MAX_DOMAINS + 100) this.prune(now);
    this.touchSave();
  }

  reachability(urlOrHost: string): DomainReachability | null {
    const host = hostOfSource(urlOrHost);
    if (!host) return null;
    return this.reachabilityOfHost(host);
  }

  reachabilityOfHost(host: string): DomainReachability | null {
    const rec = this.data.domains[host];
    if (!rec) return null;
    const cutoff = this.now() - WINDOW_MS;
    const recent = rec.events.filter((e) => e.at >= cutoff);
    const ok7d = recent.filter((e) => e.ok).length;
    const fail7d = recent.length - ok7d;
    const samples7d = recent.length;
    const successRate7d = samples7d > 0 ? ok7d / samples7d : 1;
    const avoid = fail7d >= 4 && successRate7d <= 0.25;
    return { host, ok7d, fail7d, samples7d, successRate7d, avoid, ...(rec.lastError ? { lastError: rec.lastError } : {}) };
  }

  list(opts: { limit?: number; onlyAvoid?: boolean } = {}): DomainReachability[] {
    const out: DomainReachability[] = [];
    for (const host of Object.keys(this.data.domains)) {
      const r = this.reachabilityOfHost(host);
      if (!r) continue;
      if (opts.onlyAvoid && !r.avoid) continue;
      out.push(r);
    }
    out.sort((a, b) => (opts.onlyAvoid ? b.fail7d - a.fail7d : b.samples7d - a.samples7d));
    return out.slice(0, Math.max(1, Math.min(1_000, opts.limit ?? 100)));
  }

  avoidList(limit = 10): DomainReachability[] {
    return this.list({ onlyAvoid: true, limit }).sort((a, b) => a.successRate7d - b.successRate7d).slice(0, limit);
  }

  /** 注入 researcher system prompt 的避坑提示（空名单返回空串，不占 token） */
  promptHint(): string {
    const worst = this.avoidList(10);
    if (worst.length === 0) return '';
    const items = worst.map((w) => `${w.host}（近7天成功率 ${Math.round(w.successRate7d * 100)}%，失败 ${w.fail7d} 次）`).join('、');
    return `历史来源避坑（跨任务实测持久记录）：近 7 天这些域名原文抓取经常失败——${items}。除非用户点名要查这些站，否则在 web_search 候选里优先选其他高可达来源精读；若候选摘要已够可只引用摘要并标注「来源摘要」，不要反复硬抓它们的原文。`;
  }

  /** web_search 结果里给低可达域名的单行标签（返回 '' 表示无需标注） */
  badgeForUrl(url: string): string {
    const r = this.reachability(url);
    if (!r || r.samples7d < 2 || r.successRate7d >= 0.5) return '';
    return ` [注意：该域名近7天原文抓取成功率仅 ${Math.round(r.successRate7d * 100)}%（${r.ok7d}成/${r.fail7d}败），建议优先看摘要或换其他来源]`;
  }

  resetDomain(urlOrHost: string): boolean {
    const host = hostOfSource(urlOrHost);
    if (!host || !(host in this.data.domains)) return false;
    delete this.data.domains[host];
    this.dirty = true;
    this.flush();
    return true;
  }

  clearAll(): void {
    this.data.domains = {};
    this.dirty = true;
    this.flush();
  }
}

let singleton: SourceStatsStore | null = null;
export function sourceStats(): SourceStatsStore {
  if (!singleton) singleton = new SourceStatsStore();
  return singleton;
}

/** 测试辅助：重置单例（配合 SUPERDESK_SOURCE_STATS_FILE=:memory:） */
export function resetSourceStatsForTest(): SourceStatsStore {
  singleton = new SourceStatsStore({ file: process.env.SUPERDESK_SOURCE_STATS_FILE ?? ':memory:' });
  return singleton;
}
