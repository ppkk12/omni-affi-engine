const SECRET_NAMES = /(KEY|TOKEN|SECRET|PAT|WEBHOOK_URL)$/;

/** 公開リポジトリの Actions ログや Discord に秘密値を出さない */
export function redact(text: string, env: Record<string, string | undefined> = process.env): string {
  let out = text;
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 8 && SECRET_NAMES.test(name)) out = out.split(value).join(`<${name}>`);
  }
  return out
    .replace(/(access_token|refresh_token|client_secret|accessKey)=[^&\s"]+/g, '$1=<redacted>')
    .replace(/(discord(?:app)?\.com\/api\/webhooks\/)[\w/-]+/g, '$1<redacted>');
}

const write = (level: string, msg: string) => console.error(`${new Date().toISOString()} ${level} ${redact(msg)}`);
export const log = {
  info: (m: string) => write('INFO ', m),
  warn: (m: string) => write('WARN ', m),
  error: (m: string) => write('ERROR', m),
};
