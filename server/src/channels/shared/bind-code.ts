import { randomBytes } from 'node:crypto';

/** 去掉易混淆字符（0/O/1/I 等）的绑定口令字母表 */
export const BIND_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function genBindCode(length = 6): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += BIND_CODE_ALPHABET[bytes[i]! % BIND_CODE_ALPHABET.length];
  return out;
}
