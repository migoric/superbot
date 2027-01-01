/**
 * ModelClient 录制/回放夹具（VCR cassette）：
 * - `record` 模式：包装真实（或 fake）ModelClient，按顺序记录每次 stream 的文本/思考增量与 finalMessage，写 JSON 文件；
 * - `replay` 模式：不需要任何 inner client、不发网络请求，按相同调用顺序逐字节回放增量与最终响应；
 * - 用途：把一次真实模型验证固化为离线可重复的回归样本，模型适配器或提示词骨架变更后可先跑回放定位结构破坏。
 *
 * 严格实现 agentia `ModelClient` 结构契约（on('text'|'thinking')、finalMessage()、signal 透传给 inner），零 `as unknown as`。
 */
import { existsSync, readFileSync } from 'node:fs';
import type { ModelClient } from '@migor/agentia';
import { writeJsonAtomic } from '../../src/runtime/safe-json.js';

type StreamHandle = ReturnType<ModelClient['messages']['stream']>;
type FinalMessage = Awaited<ReturnType<StreamHandle['finalMessage']>>;
type DeltaEvent = Parameters<StreamHandle['on']>[0];
type DeltaCb = (delta: string) => void;

interface CassetteEntry {
  index: number;
  model: string;
  maxTokens: number;
  deltas: Array<{ event: DeltaEvent; delta: string }>;
  message: FinalMessage;
}

interface CassetteFile {
  version: 1;
  recordedAt: string;
  entries: CassetteEntry[];
}

export function createCassetteModelClient(opts: {
  mode: 'record' | 'replay';
  file: string;
  inner?: ModelClient;
}): ModelClient {
  if (opts.mode === 'record' && !opts.inner) throw new Error('record 模式必须提供 inner ModelClient');
  const entries: CassetteEntry[] = [];
  if (opts.mode === 'replay') {
    if (!existsSync(opts.file)) throw new Error(`回放带不存在：${opts.file}`);
    const parsed = JSON.parse(readFileSync(opts.file, 'utf8')) as CassetteFile;
    entries.push(...parsed.entries);
  }
  let seq = 0;

  return {
    messages: {
      stream(params): StreamHandle {
        const myIndex = seq++;
        if (opts.mode === 'replay') {
          const listeners: Array<{ event: DeltaEvent; cb: DeltaCb }> = [];
          return {
            on(event, cb) {
              listeners.push({ event, cb });
            },
            async finalMessage() {
              const entry = entries.find((e) => e.index === myIndex);
              if (!entry) throw new Error(`回放带 ${opts.file} 缺少第 ${myIndex} 次调用（调用次数超出录制）`);
              for (const d of entry.deltas) {
                for (const l of listeners) if (l.event === d.event) l.cb(d.delta);
              }
              return entry.message;
            },
          };
        }

        const innerHandle = opts.inner!.messages.stream(params);
        const deltas: Array<{ event: DeltaEvent; delta: string }> = [];
        return {
          on(event, cb) {
            innerHandle.on(event, (delta) => {
              deltas.push({ event, delta });
              cb(delta);
            });
          },
          async finalMessage() {
            // 只有完整拿到 finalMessage 才写入回放带，避免半截失败流污染回放资产
            const msg = await innerHandle.finalMessage();
            entries.push({ index: myIndex, model: params.model, maxTokens: params.max_tokens, deltas, message: msg });
            writeJsonAtomic(opts.file, { version: 1, recordedAt: new Date().toISOString(), entries } satisfies CassetteFile);
            return msg;
          },
        };
      },
    },
  };
}
