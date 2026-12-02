# GraphLite

An embedded property-graph database in pure JavaScript — zero dependencies.

> Work in progress: this README grows with each stage. The finished database
> ships a Cypher-lite query language, shortest-path traversals, journal +
> snapshot persistence with crash recovery, an HTTP API and a CLI.

## The graph model

A directed property graph:

- **Nodes** carry a set of labels (`Person`, `Movie`) and a flat property map
  (scalars or arrays of scalars).
- **Edges** are directed, carry a single relationship type (`ACTED_IN`,
  `FOLLOWS`) and a property map.
- Deleting a node deletes its incident edges (detach delete).

```js
const { Graph } = require('graphlite');

const db = new Graph();
const alice = db.createNode({ labels: ['Person'], properties: { name: 'Alice', age: 34 } });
const bob = db.createNode({ labels: ['Person'], properties: { name: 'Bob' } });
db.createEdge({ type: 'FOLLOWS', from: alice.id, to: bob.id, properties: { since: 2021 } });

db.findNodes({ label: 'Person', properties: { name: 'Alice' } });
db.edgesOf(alice.id, { direction: 'out' });
```

## Install

```bash
npm install
npm test
```

Node 18+ required. No dependencies.
