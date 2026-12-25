#!/usr/bin/env node
/**
 * 版本号单一事实源同步：client/nsh.json version 为真值，同步根 package.json 与 server/package.json 的 version。
 * --check 模式只校验不写入（用于 CI 防止手改遗漏导致包版本不一致）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const canonical = JSON.parse(readFileSync(join(ROOT, 'client/nsh.json'), 'utf8')).version;
const targets = ['package.json', 'server/package.json'];
let drift = false;

for (const rel of targets) {
  const p = join(ROOT, rel);
  const raw = readFileSync(p, 'utf8');
  const json = JSON.parse(raw);
  if (json.version === canonical) continue;
  drift = true;
  if (!process.argv.includes('--check')) {
    json.version = canonical;
    writeFileSync(p, JSON.stringify(json, null, 2) + '\n', 'utf8');
    console.log(`[version] 已同步 ${rel}: ${json.version} → ${canonical}`);
  } else {
    console.error(`[version] ${rel} version=${json.version} 与 client/nsh.json(${canonical}) 不一致`);
  }
}
if (process.argv.includes('--check') && drift) process.exit(1);
console.log(`[version] 版本一致性 OK（${canonical}）`);
