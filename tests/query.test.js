'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Graph } = require('../src/graph');
const { executeQuery, parseQuery } = require('../src/query/executor');

function sampleGraph() {
  const g = new Graph();
  const alice = g.createNode({ labels: ['Person'], properties: { name: 'Alice', age: 34 } });
  const bob = g.createNode({ labels: ['Person'], properties: { name: 'Bob', age: 28 } });
  const carol = g.createNode({ labels: ['Person'], properties: { name: 'Carol', age: 41 } });
  const dune = g.createNode({ labels: ['Movie'], properties: { title: 'Dune', year: 2021 } });
  g.createEdge({ type: 'FOLLOWS', from: alice.id, to: bob.id });
  g.createEdge({ type: 'FOLLOWS', from: bob.id, to: carol.id });
  g.createEdge({ type: 'ACTED_IN', from: carol.id, to: dune.id, properties: { role: 'Chani' } });
  return g;
}

const names = (result) => result.rows.map((r) => r.name ?? r.a ?? r.actor);

test('simple MATCH with label and inline property filter', () => {
  const g = sampleGraph();
  const result = executeQuery(g, "MATCH (p:Person {age: 34}) RETURN p.name AS name");
  assert.deepEqual(result.rows, [{ name: 'Alice' }]);
  assert.deepEqual(result.columns, ['name']);
});

test('relationship pattern follows the edge direction', () => {
  const g = sampleGraph();
  const result = executeQuery(g, 'MATCH (a:Person)-[:FOLLOWS]->(b:Person) RETURN a.name AS a, b.name AS b ORDER BY a');
  assert.deepEqual(result.rows, [
    { a: 'Alice', b: 'Bob' },
    { a: 'Bob', b: 'Carol' },
  ]);
});

test('reverse arrow matches incoming edges', () => {
  const g = sampleGraph();
  const result = executeQuery(g, 'MATCH (a:Person)<-[:FOLLOWS]-(b:Person) RETURN a.name AS a, b.name AS b');
  assert.deepEqual(result.rows, [
    { a: 'Bob', b: 'Alice' },
    { a: 'Carol', b: 'Bob' },
  ]);
});

test('variable-length paths reach transitive neighbours', () => {
  const g = sampleGraph();
  const result = executeQuery(g, 'MATCH (a:Person)-[:FOLLOWS*1..2]->(b:Person) RETURN a.name AS a, b.name AS b ORDER BY a, b');
  assert.deepEqual(result.rows, [
    { a: 'Alice', b: 'Bob' },
    { a: 'Alice', b: 'Carol' },
    { a: 'Bob', b: 'Carol' },
  ]);
});

test('variable-length relationship variable binds the edge list', () => {
  const g = sampleGraph();
  const result = executeQuery(g, 'MATCH (a:Person)-[r:FOLLOWS*2]->(b:Person) RETURN a.name AS a, b.name AS b, r');
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].a, 'Alice');
  assert.equal(result.rows[0].r.length, 2);
  assert.equal(result.rows[0].r[0].type, 'FOLLOWS');
});

test('WHERE supports comparisons, AND/OR/NOT and string predicates', () => {
  const g = sampleGraph();
  assert.deepEqual(
    names(executeQuery(g, 'MATCH (p:Person) WHERE p.age >= 34 RETURN p.name AS name ORDER BY name')),
    ['Alice', 'Carol'],
  );
  assert.deepEqual(
    names(executeQuery(g, "MATCH (p:Person) WHERE p.name STARTS WITH 'A' OR p.name ENDS WITH 'l' RETURN p.name AS name ORDER BY name")),
    ['Alice', 'Carol'],
  );
  assert.deepEqual(
    names(executeQuery(g, "MATCH (p:Person) WHERE NOT p.name CONTAINS 'o' RETURN p.name AS name")),
    ['Alice'],
  );
  assert.deepEqual(
    names(executeQuery(g, 'MATCH (p:Person) WHERE p.age IN [28, 41] RETURN p.name AS name ORDER BY name')),
    ['Bob', 'Carol'],
  );
  assert.deepEqual(
    names(executeQuery(g, 'MATCH (p:Person) WHERE p.nickname IS NULL RETURN p.name AS name ORDER BY name')),
    ['Alice', 'Bob', 'Carol'],
  );
});

test('arithmetic and aliases in RETURN', () => {
  const g = sampleGraph();
  const result = executeQuery(g, 'MATCH (p:Person) WHERE p.name = \'Bob\' RETURN p.age + 2 AS ageInTwoYears');
  assert.deepEqual(result.rows, [{ ageInTwoYears: 30 }]);
});

test('COUNT aggregates all matched rows', () => {
  const g = sampleGraph();
  assert.deepEqual(executeQuery(g, 'MATCH (p:Person) RETURN count(p)').rows, [{ count: 3 }]);
  assert.deepEqual(executeQuery(g, 'MATCH (p:Person) WHERE p.age > 100 RETURN count(p)').rows, [{ count: 0 }]);
});

test('ORDER BY, SKIP and LIMIT page results', () => {
  const g = sampleGraph();
  const result = executeQuery(g, 'MATCH (p:Person) RETURN p.name AS name ORDER BY name DESC SKIP 1 LIMIT 1');
  assert.deepEqual(result.rows, [{ name: 'Bob' }]);
  assert.equal(result.total, 3);
});

test('RETURN * returns whole bindings', () => {
  const g = sampleGraph();
  const result = executeQuery(g, "MATCH (p:Person {name: 'Alice'}) RETURN *");
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].p.properties.name, 'Alice');
});

test('comma-separated patterns join on shared variables', () => {
  const g = sampleGraph();
  const result = executeQuery(g, 'MATCH (a:Person)-[:FOLLOWS]->(b:Person), (b)-[:FOLLOWS]->(c:Person) RETURN a.name AS a, c.name AS c');
  assert.deepEqual(result.rows, [{ a: 'Alice', c: 'Carol' }]);
});

test('unknown variable and malformed queries throw QueryError', () => {
  const g = sampleGraph();
  assert.throws(() => executeQuery(g, 'MATCH (a:Person) RETURN z.name'), /unknown variable/);
  assert.throws(() => executeQuery(g, 'MATCH (a:Person)'), /expected RETURN/);
  assert.throws(() => executeQuery(g, 'MATCH (a:Person RETURN a'), /expected "\)"/);
  assert.throws(() => parseQuery(''), /non-empty string/);
});

test('empty match returns zero rows, not an error', () => {
  const g = sampleGraph();
  const result = executeQuery(g, "MATCH (p:Person {name: 'Nobody'}) RETURN p.name AS name");
  assert.deepEqual(result.rows, []);
  assert.equal(result.total, 0);
});
