'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GraphStore } = require('../src/store');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'graphlite-test-'));
}

test('mutations survive a reopen', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = GraphStore.open(dir);
  const a = store.createNode({ labels: ['Person'], properties: { name: 'Alice' } });
  const b = store.createNode({ labels: ['Person'], properties: { name: 'Bob' } });
  store.createEdge({ type: 'FOLLOWS', from: a.id, to: b.id });
  store.setNodeProperties(b.id, { age: 28 });

  const reopened = GraphStore.open(dir);
  assert.equal(reopened.stats().nodes, 2);
  assert.equal(reopened.stats().edges, 1);
  assert.equal(reopened.getNode(b.id).properties.age, 28);
  assert.equal(reopened.edgesOf(a.id, { direction: 'out' }).length, 1);
});

test('checkpoint folds the journal into a snapshot', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = GraphStore.open(dir);
  store.createNode({ labels: ['Person'], properties: { name: 'Alice' } });
  assert.ok(fs.readFileSync(path.join(dir, 'journal.jsonl'), 'utf8').length > 0);
  store.checkpoint();
  assert.equal(fs.readFileSync(path.join(dir, 'journal.jsonl'), 'utf8'), '');
  assert.ok(fs.existsSync(path.join(dir, 'snapshot.json')));

  const reopened = GraphStore.open(dir);
  assert.equal(reopened.stats().nodes, 1);
  const c = reopened.createNode({ labels: ['Person'], properties: { name: 'Bob' } });
  assert.equal(GraphStore.open(dir).stats().nodes, 2);
  assert.notEqual(c.id, 'n1');
});

test('a torn final journal line is dropped and the file repaired', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = GraphStore.open(dir);
  const a = store.createNode({ labels: ['Person'], properties: { name: 'Alice' } });
  store.checkpoint();
  store.createNode({ labels: ['Person'], properties: { name: 'Bob' } });
  // Simulate a crash mid-write: partial JSON, no trailing newline.
  fs.appendFileSync(path.join(dir, 'journal.jsonl'), '{"op":"createNode","node":{"id":"n9');

  const reopened = GraphStore.open(dir);
  assert.equal(reopened.stats().nodes, 2);
  assert.throws(() => reopened.getNode('n9'), /not found/);
  // The repaired journal accepts new writes cleanly.
  const dave = reopened.createNode({ labels: ['Person'], properties: { name: 'Dave' } });
  assert.equal(dave.id, 'n3');
  assert.equal(GraphStore.open(dir).stats().nodes, 3);
});

test('auto-checkpoint triggers after the configured journal size', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = GraphStore.open(dir, { checkpointAfter: 3 });
  store.createNode({ labels: ['A'] });
  store.createNode({ labels: ['A'] });
  assert.ok(fs.readFileSync(path.join(dir, 'journal.jsonl'), 'utf8').length > 0);
  store.createNode({ labels: ['A'] }); // third entry triggers checkpoint
  assert.equal(fs.readFileSync(path.join(dir, 'journal.jsonl'), 'utf8'), '');
  assert.equal(GraphStore.open(dir).stats().nodes, 3);
});

test('deleteNode is replayed with its incident edges', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = GraphStore.open(dir);
  const a = store.createNode({ labels: ['Person'] });
  const b = store.createNode({ labels: ['Person'] });
  store.createEdge({ type: 'FOLLOWS', from: a.id, to: b.id });
  store.deleteNode(a.id);
  const reopened = GraphStore.open(dir);
  assert.equal(reopened.stats().nodes, 1);
  assert.equal(reopened.stats().edges, 0);
});
