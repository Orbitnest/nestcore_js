// AI client request shapes and error parsing, with a mocked fetch — no network.
// Run after `npm run build`: node test/ai.test.mjs (or `npm test`)
import { createClient, memoryAdapter } from '../dist/index.mjs';

let passed = 0, failed = 0;
const ok = (n, c) => { if (c) { passed++; console.log(`  ✓ ${n}`); } else { failed++; console.log(`  ✗ ${n}`); } };

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const KEY = `${b64({ alg: 'HS256' })}.${b64({ project_slug: 'demo', role: 'anon' })}.sig`;

// ── fetch mock ──────────────────────────────────────────────────────────────
const calls = [];
let routes = {};
globalThis.fetch = async (url, init = {}) => {
  const path = new URL(url).pathname;
  calls.push({ path, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body });
  const handler = Object.entries(routes).find(([p]) => path.endsWith(p))?.[1];
  const res = handler ? await handler(init) : { status: 200, json: {} };
  const headers = new Headers(res.headers ?? { 'content-type': 'application/json' });
  return new Response(res.text ?? JSON.stringify(res.json ?? {}), { status: res.status ?? 200, headers });
};
const last = (suffix) => [...calls].reverse().find((c) => c.path.endsWith(suffix));
const body = (suffix) => JSON.parse(last(suffix).body);

const main = async () => {
  const c = createClient({ apiKey: KEY, baseUrl: 'http://api.test', storage: memoryAdapter });

  console.log('\n── client embeddings, trust, memory batch ──');
  const vec = [0.1, 0.2, 0.3];
  routes['/ai/v1/memory'] = () => ({ json: { memory: { id: 'm1' }, deduped: false } });
  routes['/ai/v1/memory/search'] = () => ({ json: { results: [], degraded: false, model: 'nomic' } });
  await c.memory.add('Likes tea', { embedding: vec, model: 'nomic', dims: 3 });
  const add = body('/ai/v1/memory');
  ok('memory.add sends embedding + model + dims with the project key',
    add.content === 'Likes tea' && add.embedding.join() === vec.join() && add.model === 'nomic' && add.dims === 3 && last('/ai/v1/memory').headers.apikey === KEY);
  await c.memory.search('tea', { k: 3 });
  ok('memory.search(text, opts) still works', body('/memory/search').query === 'tea' && body('/memory/search').k === 3);
  await c.memory.search({ queryEmbedding: vec, model: 'nomic', trust: ['tool', 'web'] });
  const vs = body('/memory/search');
  ok('memory.search({ queryEmbedding }) sends no query text', !('query' in vs) && vs.queryEmbedding.length === 3 && vs.model === 'nomic' && vs.trust.join() === 'tool,web');
  await c.memory.search(null, { queryEmbedding: vec, model: 'nomic', trust: 'user' });
  ok('memory.search(null, opts) omits query, trust as a string', !('query' in body('/memory/search')) && body('/memory/search').trust === 'user');
  routes['/ai/v1/memory/m1'] = () => ({ json: { id: 'm1' } });
  await c.memory.update('m1', { content: 'Loves tea', embedding: vec, model: 'nomic' });
  ok('memory.update PATCHes content + embedding + model', last('/ai/v1/memory/m1').method === 'PATCH' && body('/ai/v1/memory/m1').model === 'nomic');

  routes['/memory/batch/add'] = () => ({ json: { results: [{ memory: { id: 'a' }, deduped: false }, { memory: { id: 'b' }, deduped: true }] } });
  const many = await c.memory.addMany([{ content: 'a', embedding: vec, model: 'nomic' }, { content: 'b', metadata: { trust: 'user' } }]);
  const mb = body('/memory/batch/add');
  ok('memory.addMany POSTs { items }', many.data?.results[1].deduped === true && mb.items.length === 2 && mb.items[0].model === 'nomic' && mb.items[1].metadata.trust === 'user');
  routes['/memory/batch/search'] = () => ({ json: { results: [{ results: [], degraded: false, model: 'nomic' }, { results: [], degraded: true, model: null }] } });
  const sm = await c.memory.searchMany([{ queryEmbedding: vec, model: 'nomic' }, { query: 'tea' }]);
  ok('memory.searchMany POSTs { queries }', sm.data?.results.length === 2 && body('/memory/batch/search').queries[1].query === 'tea');
  routes['/memory/batch/forget'] = () => ({ json: { deleted: 3 } });
  const fm = await c.memory.forgetMany({ ids: ['a'], subjects: ['owner:o1'] });
  ok('memory.forgetMany POSTs { ids, subjects }', fm.data?.deleted === 3 && body('/memory/batch/forget').ids[0] === 'a' && body('/memory/batch/forget').subjects[0] === 'owner:o1');
  routes['/memory/batch/add'] = () => ({ status: 400, json: { statusCode: 400, message: 'item 1: embedding needs model', error: 'Bad Request' } });
  const bad = await c.memory.addMany([{ content: 'a' }, { content: 'b', embedding: vec }]);
  ok('a bad batch item surfaces as a 400 with the item message', bad.error?.status === 400 && bad.error.message === 'item 1: embedding needs model');

  console.log('\n── pre-embedded collection documents ──');
  routes['/collections/kb/documents'] = () => ({ status: 201, json: { id: 'd2', status: 'ready' } });
  const pre = await c.collections.from('kb').addChunks([{ content: 'one', embedding: vec, metadata: { trust: 'user' } }], { model: 'nomic', dims: 3, title: 'Notes' });
  const cb = body('/collections/kb/documents');
  ok('addChunks POSTs chunks + model + dims + title', pre.data?.status === 'ready' && cb.chunks[0].metadata.trust === 'user' && cb.model === 'nomic' && cb.dims === 3 && cb.title === 'Notes');
  routes['/collections/kb/search'] = () => ({ json: { results: [], model: 'nomic' } });
  await c.collections.from('kb').search({ queryEmbedding: vec, model: 'nomic', trust: ['user'], hybrid: false });
  const cs = body('/kb/search');
  ok('collection search({ queryEmbedding }) sends vector + model + trust, no query', !('query' in cs) && cs.queryEmbedding.length === 3 && cs.trust[0] === 'user' && cs.hybrid === false);
  await c.collections.from('kb').search('refunds', { k: 2 });
  ok('collection search(text, opts) still works', body('/kb/search').query === 'refunds' && body('/kb/search').k === 2);

  console.log(`\nRESULT: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
};
main().catch((e) => { console.error(e); process.exit(1); });
