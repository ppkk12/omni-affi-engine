import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, loadConfig, type Config } from '../src/config.ts';
import { ContentSchema, OfferFileSchema, type Content, type Offer } from '../src/types.ts';

export interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: Buffer;
  json: any;
}
export type Handler = (c: Call, res: ServerResponse) => void | Promise<void>;

export async function mockServer(handler: Handler): Promise<{ url: string; calls: Call[]; close: () => Promise<void> }> {
  const calls: Call[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const u = new URL(req.url!, 'http://x');
    let json: any = null;
    try {
      json = JSON.parse(body.toString());
    } catch {
      /* JSON以外 */
    }
    const call = { method: req.method!, path: u.pathname, query: u.searchParams, headers: req.headers, body, json };
    calls.push(call);
    await handler(call, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export const reply = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
  void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));

export const testConfig = (env: Record<string, string> = {}): Config => loadConfig({ POLL_INTERVAL_SEC: '0.02', PAGES_TIMEOUT_SEC: '5', ...env });

export const book = OfferFileSchema.parse(JSON.parse(readFileSync(path.join(ROOT, 'tests/fixtures/offers.json'), 'utf8')));
export const offerOf = (id: string, over: Partial<Offer> = {}): Offer => ({ ...book.offers.find((o) => o.id === id)!, ...over });
export const sample = (name: string): Content =>
  ContentSchema.parse(JSON.parse(readFileSync(path.join(ROOT, name === 'gadget' ? 'tests/fixtures/gadget.json' : `config/preview/${name}.json`), 'utf8')).content);
