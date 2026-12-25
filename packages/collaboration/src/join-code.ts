export const JOIN_CODE_LENGTH = 12;
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export function generateJoinCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(JOIN_CODE_LENGTH));
  return Array.from(bytes, value => ALPHABET[value % ALPHABET.length]).join("");
}

// 旧版服务签发的十六进制码可能含 0 和 1，输入时保留所有英文字母和数字。
export function sanitizeJoinCode(raw: string): string {
  return raw
    .replace(/[^0-9a-z]/gi, "")
    .toUpperCase()
    .slice(0, JOIN_CODE_LENGTH);
}

export function isCompleteJoinCode(code: string): boolean {
  return code.length === JOIN_CODE_LENGTH && sanitizeJoinCode(code) === code;
}

// 整码校验只忽略分隔符，避免把较长的剪贴板内容或请求截成有效码。
export function parseJoinCode(raw: string): string | undefined {
  const code = raw.replace(/[\s-]/g, "").toUpperCase();
  return isCompleteJoinCode(code) ? code : undefined;
}
