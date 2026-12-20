import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config.ts';
import type { Draft, HistoryEntry, MetricsFile, Sequel } from '../types.ts';

export interface KillState {
  active: boolean;
  service?: string;
  reason?: string;
  trippedAt?: string;
  /** レート超過だけは時間で自動復帰する。認証・権限エラーは人間の resume が必要 */
  autoResumeAt?: string | null;
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw e;
  }
  // 壊れた履歴を空とみなすと重複投稿になるので、パース失敗はそのまま落とす
  return JSON.parse(raw) as T;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, file);
}

export class Store {
  private readonly dir: string;
  constructor(cfg: Pick<Config, 'DATA_DIR'>) {
    this.dir = cfg.DATA_DIR;
  }
  private file(name: string): string {
    return path.join(this.dir, name);
  }
  private draftFile(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error(`不正なIDです: ${id}`);
    return path.join(this.dir, 'drafts', `${id}.json`);
  }

  history = (): Promise<HistoryEntry[]> => readJson(this.file('history.json'), []);
  metrics = (): Promise<MetricsFile> => readJson(this.file('metrics.json'), { posts: {} });
  saveMetrics = (m: MetricsFile): Promise<void> => writeJson(this.file('metrics.json'), m);
  queue = (): Promise<Sequel[]> => readJson(this.file('queue.json'), []);
  saveQueue = (q: Sequel[]): Promise<void> => writeJson(this.file('queue.json'), q);
  kill = (): Promise<KillState> => readJson(this.file('killswitch.json'), { active: false });
  saveKill = (k: KillState): Promise<void> => writeJson(this.file('killswitch.json'), k);

  async upsertHistory(entry: HistoryEntry): Promise<void> {
    const list = await this.history();
    const i = list.findIndex((h) => h.id === entry.id);
    if (i >= 0) list[i] = entry;
    else list.push(entry);
    await writeJson(this.file('history.json'), list);
  }

  async draft(id: string): Promise<Draft> {
    const d = await readJson<Draft | null>(this.draftFile(id), null);
    if (!d) throw new Error(`下書きが見つかりません: ${id}`);
    return d;
  }
  saveDraft = (d: Draft): Promise<void> => writeJson(this.draftFile(d.id), d);
  removeDraft = (id: string): Promise<void> => rm(this.draftFile(id), { force: true });
  async draftIds(): Promise<string[]> {
    const names = await readdir(path.join(this.dir, 'drafts')).catch(() => [] as string[]);
    return names.filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5));
  }
}

export const daysSince = (iso: string, now = new Date()): number => (now.getTime() - new Date(iso).getTime()) / 86_400_000;
