'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Graph } = require('../src/graph');
const { bfs, dfs, kHop, dijkstra, shortestPath, connectedComponents } = require('../src/traversal');

function roadGraph() {
  const g = new Graph();
  const a = g.createNode({ properties: { name: 'A' } });
  const b = g.createNode({ properties: { name: 'B' } });
  const c = g.createNode({ properties: { name: 'C' } });
  const d = g.createNode({ properties: { name: 'D' } });
  const e = g.createNode({ properties: { name: 'E' } }); // isolated
  g.createEdge({ type: 'ROAD', from: a.id, to: b.id, properties: { km: 4 } });
  g.createEdge({ type: 'ROAD', from: b.id, to: c.id, properties: { km: 3 } });
  g.createEdge({ type: 'ROAD', from: a.id, to: c.id, properties: { km: 10 } });
  g.createEdge({ type: 'ROAD', from: c.id, to: d.id, properties: { km: 2 } });
  return { g, a, b, c, d, e };
}

test('bfs visits in breadth-first order with depths', () => {
  const { g, a, b, c, d } = roadGraph();
  const visited = bfs(g, a.id);
  assert.deepEqual(visited.map((v) => v.id), [a.id, b.id, c.id, d.id]);
  assert.deepEqual(visited.map((v) => v.depth), [0, 1, 1, 2]);
});

test('bfs honours maxDepth and direction', () => {
  const { g, a, b, c, d } = roadGraph();
  assert.deepEqual(bfs(g, a.id, { maxDepth: 1 }).map((v) => v.id).sort(), [a.id, 'n2', 'n3'].sort());
  assert.deepEqual(bfs(g, d.id, { direction: 'in' }).map((v) => v.id), [d.id, c.id, b.id, a.id]);
  assert.deepEqual(bfs(g, d.id, { direction: 'out' }).map((v) => v.id), [d.id]);
});

test('dfs reaches every reachable node exactly once', () => {
  const { g, a } = roadGraph();
  const visited = dfs(g, a.id);
  assert.equal(visited.length, 4);
  assert.equal(new Set(visited.map((v) => v.id)).size, 4);
  assert.equal(visited[0].id, a.id);
});

test('kHop returns only nodes within the hop count', () => {
  const { g, a, b, c } = roadGraph();
  assert.deepEqual(kHop(g, a.id, 1).map((v) => v.id).sort(), [b.id, c.id].sort());
  assert.deepEqual(kHop(g, a.id, 0), []);
});

test('dijkstra finds the cheapest route, not the fewest hops', () => {
  const { g, a, b, c, d } = roadGraph();
  const paths = dijkstra(g, a.id, { weight: 'km' });
  // A->B->C->D costs 4+3+2=9; the direct A->C edge (10) is a trap.
  assert.deepEqual(paths.get(d.id), { cost: 9, path: [a.id, b.id, c.id, d.id], edges: ['e1', 'e2', 'e4'] });
  assert.equal(paths.get(c.id).cost, 7);
});

test('shortestPath returns null when unreachable', () => {
  const { g, a, e } = roadGraph();
  assert.equal(shortestPath(g, a.id, e.id), null);
  const path = shortestPath(g, a.id, a.id);
  assert.deepEqual(path, { from: a.id, to: a.id, cost: 0, nodes: [a.id], edges: [] });
});

test('dijkstra rejects negative and non-numeric weights', () => {
  const g = new Graph();
  const a = g.createNode();
  const b = g.createNode();
  g.createEdge({ type: 'X', from: a.id, to: b.id, properties: { w: -1 } });
  assert.throws(() => dijkstra(g, a.id, { weight: 'w' }), /negative weight/);
  const g2 = new Graph();
  const x = g2.createNode();
  const y = g2.createNode();
  g2.createEdge({ type: 'X', from: x.id, to: y.id, properties: { w: 'far' } });
  assert.throws(() => dijkstra(g2, x.id, { weight: 'w' }), /non-numeric weight/);
});

test('connectedComponents groups weakly connected nodes', () => {
  const { g, e } = roadGraph();
  const components = connectedComponents(g).map((c) => c.sort());
  assert.equal(components.length, 2);
  assert.ok(components.some((c) => c.length === 4));
  assert.ok(components.some((c) => c.length === 1 && c[0] === e.id));
});

test('traversals throw for unknown start nodes', () => {
  const { g } = roadGraph();
  assert.throws(() => bfs(g, 'missing'), /not found/);
  assert.throws(() => shortestPath(g, 'missing', 'n1'), /not found/);
});
