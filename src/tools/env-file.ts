import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from '../config.ts';

/** .env の1項目だけを書き換える。値は表示しない */
export async function saveEnv(name: string, value: string, file = path.join(ROOT, '.env')): Promise<void> {
  const env = await readFile(file, 'utf8');
  const line = new RegExp(`^${name}=.*$`, 'm');
  await writeFile(file, line.test(env) ? env.replace(line, () => `${name}=${value}`) : `${env.trimEnd()}\n${name}=${value}\n`);
}
