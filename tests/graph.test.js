'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Graph } = require('../src/graph');

function movieGraph() {
  const g = new Graph();
  const keanu = g.createNode({ labels: ['Person'], properties: { name: 'Keanu', born: 1964 } });
  const carrie = g.createNode({ labels: ['Person'], properties: { name: 'Carrie', born: 1967 } });
  const matrix = g.createNode({ labels: ['Movie'], properties: { title: 'The Matrix', year: 1999 } });
  const acted = g.createEdge({ type: 'ACTED_IN', from: keanu.id, to: matrix.id, properties: { roles: ['Neo'] } });
  g.createEdge({ type: 'ACTED_IN', from: carrie.id, to: matrix.id });
  return { g, keanu, carrie, matrix, acted };
}

test('createNode assigns auto ids and stores labels and properties', () => {
  const { g, keanu } = movieGraph();
  assert.equal(keanu.labels[0], 'Person');
  assert.equal(keanu.properties.name, 'Keanu');
  assert.equal(g.nodeCount, 3);
  assert.equal(g.edgeCount, 2);
});

test('createNode rejects duplicate ids and invalid labels', () => {
  const g = new Graph();
  g.createNode({ id: 'n1' });
  assert.throws(() => g.createNode({ id: 'n1' }), /already exists/);
  assert.throws(() => g.createNode({ labels: ['has space'] }), /labels must be/);
  assert.throws(() => g.createNode({ properties: { nested: { a: 1 } } }), /must be a scalar/);
});

test('auto ids skip ids already in use', () => {
  const g = new Graph();
  g.createNode({ id: 'n1', labels: ['X'] });
  const auto = g.createNode({ labels: ['X'] });
  assert.equal(auto.id, 'n2');
  g.createNode({ id: 'n3' });
  assert.equal(g.createNode({ labels: ['X'] }).id, 'n4');
});

test('createEdge requires existing endpoints and a type', () => {
  const g = new Graph();
  const a = g.createNode();
  assert.throws(() => g.createEdge({ type: 'LIKES', from: a.id, to: 'missing' }), /not found/);
  assert.throws(() => g.createEdge({ type: '', from: a.id, to: a.id }), /edge type must be/);
});

test('deleteNode detach-deletes incident edges', () => {
  const { g, keanu, matrix } = movieGraph();
  g.deleteNode(keanu.id);
  assert.equal(g.nodeCount, 2);
  assert.equal(g.edgeCount, 1);
  assert.equal(g.edgesOf(matrix.id, { direction: 'in' }).length, 1);
});

test('findNodes filters by label and properties', () => {
  const { g } = movieGraph();
  assert.equal(g.findNodes({ label: 'Person' }).length, 2);
  assert.equal(g.findNodes({ label: 'Person', properties: { name: 'Keanu' } }).length, 1);
  assert.equal(g.findNodes({ label: 'Movie' }).length, 1);
  assert.equal(g.findNodes({ label: 'Nope' }).length, 0);
});

test('edgesOf respects direction and type', () => {
  const { g, keanu, matrix } = movieGraph();
  assert.equal(g.edgesOf(keanu.id, { direction: 'out' }).length, 1);
  assert.equal(g.edgesOf(keanu.id, { direction: 'in' }).length, 0);
  assert.equal(g.edgesOf(matrix.id, { direction: 'in', type: 'ACTED_IN' }).length, 2);
  assert.equal(g.edgesOf(matrix.id, { direction: 'in', type: 'LIKES' }).length, 0);
});

test('setNodeProperties merges, addNodeLabels is idempotent', () => {
  const { g, keanu } = movieGraph();
  const updated = g.setNodeProperties(keanu.id, { born: 1965, city: 'Beirut' });
  assert.equal(updated.properties.born, 1965);
  assert.equal(updated.properties.name, 'Keanu');
  const relabelled = g.addNodeLabels(keanu.id, ['Person', 'Actor']);
  assert.deepEqual([...relabelled.labels].sort(), ['Actor', 'Person']);
});

test('toJSON / fromJSON round-trips the whole graph', () => {
  const { g } = movieGraph();
  const restored = Graph.fromJSON(g.toJSON());
  assert.equal(restored.nodeCount, 3);
  assert.equal(restored.edgeCount, 2);
  assert.equal(restored.findNodes({ label: 'Person', properties: { name: 'Carrie' } }).length, 1);
  assert.equal(restored.edgesOf(restored.findNodes({ label: 'Movie' })[0].id, { direction: 'in' }).length, 2);
});

test('stats counts labels and relationship types', () => {
  const { g } = movieGraph();
  assert.deepEqual(g.stats(), {
    nodes: 3,
    edges: 2,
    labels: { Person: 2, Movie: 1 },
    relationshipTypes: { ACTED_IN: 2 },
  });
});
