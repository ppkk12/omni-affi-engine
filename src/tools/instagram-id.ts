/**
 * .env の IG_ACCESS_TOKEN から投稿先のアカウントIDを調べ、IG_USER_ID に書き込む。
 * 使い方: npm run instagram:id [ユーザー名]（アカウントが複数あるときはユーザー名が必要）
 */
import { loadConfig, loadEnvFile } from '../config.ts';
import { Instagram } from '../posters/instagram.ts';
import { saveEnv } from './env-file.ts';

loadEnvFile();
const cfg = loadConfig();
if (!cfg.IG_ACCESS_TOKEN) throw new Error('.env に IG_ACCESS_TOKEN を書いてから実行してください');
const want = process.argv[2];
const found = (await new Instagram(cfg).accounts()).filter((a) => !want || a.username === want);
if (found.length !== 1) throw new Error(`投稿先を1つに決められません: ${found.map((a) => a.username).join(', ') || '該当するアカウントがありません'}`);
await saveEnv('IG_USER_ID', found[0]!.id);
console.log(`IG_USER_ID を .env に書きました（@${found[0]!.username}）`);
