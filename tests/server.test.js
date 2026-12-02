'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GraphStore } = require('../src/store');
const { createServer } = require('../src/server');

async function withServer(t, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graphlite-http-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = GraphStore.open(dir);
  const server = createServer(store);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return fn(base, store);
}

async function req(base, method, url, body) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('health and stats endpoints', async (t) => {
  await withServer(t, async (base) => {
    assert.deepEqual((await req(base, 'GET', '/health')).json, { ok: true });
    const stats = await req(base, 'GET', '/stats');
    assert.deepEqual(stats.json, { nodes: 0, edges: 0, labels: {}, relationshipTypes: {} });
  });
});

test('node and edge CRUD over HTTP', async (t) => {
  await withServer(t, async (base) => {
    const created = await req(base, 'POST', '/nodes', { labels: ['Person'], properties: { name: 'Alice' } });
    assert.equal(created.status, 201);
    const alice = created.json;
    const fetched = await req(base, 'GET', `/nodes/${alice.id}`);
    assert.equal(fetched.json.properties.name, 'Alice');

    const bob = (await req(base, 'POST', '/nodes', { labels: ['Person'], properties: { name: 'Bob' } })).json;
    const edge = await req(base, 'POST', '/edges', { type: 'FOLLOWS', from: alice.id, to: bob.id });
    assert.equal(edge.status, 201);
    assert.equal(edge.json.type, 'FOLLOWS');

    const patched = await req(base, 'PATCH', `/nodes/${bob.id}`, { properties: { age: 28 } });
    assert.equal(patched.json.properties.age, 28);

    const missing = await req(base, 'GET', '/nodes/nope');
    assert.equal(missing.status, 404);

    const deleted = await req(base, 'DELETE', `/nodes/${alice.id}`);
    assert.deepEqual(deleted.json, { deleted: true });
    assert.equal((await req(base, 'GET', '/stats')).json.edges, 0);
  });
});

test('query and shortest-path endpoints', async (t) => {
  await withServer(t, async (base, store) => {
    const a = store.createNode({ labels: ['Person'], properties: { name: 'Alice' } });
    const b = store.createNode({ labels: ['Person'], properties: { name: 'Bob' } });
    store.createEdge({ type: 'FOLLOWS', from: a.id, to: b.id });

    const result = await req(base, 'POST', '/query', {
      query: 'MATCH (p:Person) RETURN p.name AS name ORDER BY name',
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.json.rows, [{ name: 'Alice' }, { name: 'Bob' }]);

    const path = await req(base, 'POST', '/shortest-path', { from: a.id, to: b.id });
    assert.deepEqual(path.json.nodes, [a.id, b.id]);
    assert.equal(path.json.cost, 1);

    const bad = await req(base, 'POST', '/query', { query: 'MATCH (p RETURN p' });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /expected/);
  });
});

test('traverse and checkpoint endpoints', async (t) => {
  await withServer(t, async (base, store) => {
    const a = store.createNode({ labels: ['Person'] });
    const b = store.createNode({ labels: ['Person'] });
    store.createEdge({ type: 'FOLLOWS', from: a.id, to: b.id });

    const traversed = await req(base, 'GET', `/traverse?from=${a.id}&mode=bfs`);
    assert.equal(traversed.json.length, 2);

    const checkpoint = await req(base, 'POST', '/checkpoint', {});
    assert.deepEqual(checkpoint.json, { checkpointed: true });

    const unknown = await req(base, 'GET', '/nope');
    assert.equal(unknown.status, 404);
  });
});
