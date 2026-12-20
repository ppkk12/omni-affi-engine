import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { saveEnv } from '../src/tools/env-file.ts';
import { SECRETS, VARIABLES, toRegister } from '../src/tools/github-secrets.ts';

test('.env は指定した項目だけを書き換える', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'omni-env-')), '.env');
  writeFileSync(file, 'A=1\nYT_REFRESH_TOKEN=\nB=2\n');
  await saveEnv('YT_REFRESH_TOKEN', "1//x$&y$'z", file);
  await saveEnv('C', '3', file);
  expect(readFileSync(file, 'utf8')).toBe("A=1\nYT_REFRESH_TOKEN=1//x$&y$'z\nB=2\nC=3\n");
});

test('GitHub には一覧にある項目だけを登録し、空の値とPC固有の変数は送らない', () => {
  const list = toRegister({ GEMINI_API_KEY: 'k', MODE: 'approval', IG_USER_ID: ' ', ESBUILD_BINARY_PATH: 'C:\\x', PLAYWRIGHT_BROWSERS_PATH: 'C:\\y' });
  expect(list).toEqual([{ kind: 'secret', name: 'GEMINI_API_KEY', value: 'k' }, { kind: 'variable', name: 'MODE', value: 'approval' }]);
});

test('ワークフローが使う Secrets / Variables と登録一覧が一致する', () => {
  const dir = '.github/workflows';
  const yml = readdirSync(dir).map((f) => readFileSync(path.join(dir, f), 'utf8')).join('\n');
  const used = (kind: string) => [...new Set([...yml.matchAll(new RegExp(`\\b${kind}\\.([A-Z_0-9]+)`, 'g'))].map((m) => m[1]!))].filter((n) => n !== 'GITHUB_TOKEN').sort();
  expect([...SECRETS].sort()).toEqual(used('secrets'));
  expect([...VARIABLES].sort()).toEqual(used('vars'));
});
