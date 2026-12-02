# GraphLite

An embedded property-graph database in pure JavaScript — **zero dependencies**,
Node 18+.

Nodes carry labels and properties, edges are directed with a type and
properties, and the whole thing is queryable with a Cypher-lite language,
traversable with BFS/DFS/Dijkstra, durable through a journal + snapshot store,
and servable over a small JSON HTTP API.

```bash
npm install
npm test

# Try it out with the movie demo dataset
node bin/graphlite.js --db ./demo seed
node bin/graphlite.js --db ./demo query \
  "MATCH (p:Person)-[:ACTED_IN]->(m:Movie) RETURN p.name AS actor, m.title AS movie ORDER BY actor"
node bin/graphlite.js --db ./demo serve --port 7474
```

## The graph model

A directed property graph:

- **Nodes** carry a set of labels (`Person`, `Movie`) and a flat property map.
  Property values are scalars (string, number, boolean, null) or arrays of
  scalars.
- **Edges** are directed, carry a single relationship type (`ACTED_IN`,
  `FOLLOWS`) and a property map.
- Deleting a node deletes its incident edges (detach delete), like Neo4j.

```js
const { Graph } = require('graphlite');

const db = new Graph();
const alice = db.createNode({ labels: ['Person'], properties: { name: 'Alice', age: 34 } });
const bob = db.createNode({ labels: ['Person'], properties: { name: 'Bob' } });
db.createEdge({ type: 'FOLLOWS', from: alice.id, to: bob.id, properties: { since: 2021 } });

db.findNodes({ label: 'Person', properties: { name: 'Alice' } });
db.edgesOf(alice.id, { direction: 'out' });
```

## Cypher-lite queries

A deliberately small subset of Cypher — enough for real pattern matching,
nothing more:

```cypher
MATCH (a:Person)-[:FOLLOWS*1..2]->(b:Person)
WHERE a.age > 30 AND b.name STARTS WITH 'C'
RETURN a.name AS name, b.name AS friend, count(b)
ORDER BY name SKIP 0 LIMIT 10
```

Supported:

- Node patterns with a variable, label, and inline property map:
  `(a:Person {age: 34})`
- Relationship patterns with direction (`-[:TYPE]->`, `<-[:TYPE]-`,
  `-[:TYPE]-`), an optional variable, and variable length (`*`, `*2`, `*1..3`,
  `*..3`)
- Comma-separated patterns that join on shared variables
- `WHERE` with comparisons, `AND` / `OR` / `NOT`, `IS NULL`, `IN`,
  `STARTS WITH` / `ENDS WITH` / `CONTAINS`, and arithmetic (`+ - * / %`)
- `RETURN` with aliases (`AS`), `count(*)`, `ORDER BY`, `SKIP`, `LIMIT`,
  and `RETURN *` for whole bindings

```js
const { executeQuery } = require('graphlite/src/query/executor');
const result = executeQuery(db, 'MATCH (p:Person) RETURN p.name AS name ORDER BY name');
// { columns: ['name'], rows: [{ name: 'Alice' }, ...], total: 2 }
```

## Traversals

```js
const { bfs, dfs, kHop, dijkstra, shortestPath, connectedComponents } = require('graphlite/src/traversal');

bfs(db, startId, { direction: 'out', type: 'FOLLOWS', maxDepth: 3 });
// [{ id, depth, via }] — via is the edge id that first reached the node

shortestPath(db, fromId, toId, { weight: 'km' });
// { from, to, cost, nodes: [...], edges: [...] } or null when unreachable

dijkstra(db, startId, { weight: 'km' }); // Map<nodeId, { cost, path, edges }>
connectedComponents(db);                 // weakly connected components
```

Dijkstra weights come from a numeric edge property (default: every edge costs
1). Negative or non-numeric weights throw — failing loudly beats returning a
wrong path.

## Persistence

`GraphStore` wraps a `Graph` with a durable store: every mutation is appended
to a JSONL journal before it is visible, and `checkpoint()` folds the journal
into a full snapshot (automatically after 1000 journal entries by default).

```js
const { GraphStore } = require('graphlite/src/store');

const store = GraphStore.open('./my-graph'); // creates the directory if needed
store.createNode({ labels: ['Person'], properties: { name: 'Alice' } });
store.checkpoint();
```

Crash recovery: on open, the snapshot loads and the journal replays. A torn
final journal line (a write interrupted mid-line by a crash) is detected,
dropped, and the file truncated back to the last good line — the database
opens cleanly and keeps accepting writes.

## HTTP API

```bash
node bin/graphlite.js --db ./demo serve --port 7474
```

| Method | Route | Description |
| ------ | ----- | ----------- |
| GET | `/health` | `{ ok: true }` |
| GET | `/stats` | node/edge counts, label and type histograms |
| POST | `/nodes` | create a node → 201 |
| GET / PATCH / DELETE | `/nodes/:id` | read / set properties or labels / detach-delete |
| POST | `/edges` | create an edge → 201 |
| GET / DELETE | `/edges/:id` | read / delete an edge |
| POST | `/query` | `{ "query": "MATCH ..." }` → `{ columns, rows, total }` |
| POST | `/shortest-path` | `{ from, to, weight?, direction?, type? }` |
| GET | `/traverse?from=&mode=bfs\|dfs&maxDepth=&direction=&type=` | BFS/DFS visit order |
| POST | `/checkpoint` | fold the journal into a snapshot |

Errors are JSON `{ "error": "..." }` with 400 for bad input, 404 for missing
nodes/edges/paths, and 500 otherwise.

## CLI

```bash
graphlite --db <dir> node add --label Person --prop name=Alice --prop age=34
graphlite --db <dir> node get --id n1
graphlite --db <dir> edge add --type FOLLOWS --from n1 --to n2 --prop since=2021
graphlite --db <dir> query "MATCH (p:Person) RETURN p.name AS name" [--json]
graphlite --db <dir> path --from n1 --to n4 [--weight km]
graphlite --db <dir> traverse --from n1 [--mode dfs] [--max-depth 2]
graphlite --db <dir> stats [--json]
graphlite --db <dir> checkpoint
graphlite --db <dir> seed        # movie demo dataset
graphlite --db <dir> serve [--port 7474] [--host 127.0.0.1]
```

## Design decisions

1. **Zero dependencies.** The database, query engine, HTTP server and CLI are
   all hand-rolled on Node's standard library, so the whole project is one
   `npm test` away from working anywhere Node 18+ runs.
2. **Adjacency indexes, not scans.** Each node keeps outgoing and incoming
   edge sets per relationship type, and labels are indexed, so pattern
   matching and traversals expand from the frontier instead of scanning the
   edge table.
3. **Journal before visibility.** A mutation is appended to the journal
   synchronously before the caller sees it, which makes crash recovery a
   replay problem instead of a guessing game. Snapshots are written to a temp
   file and renamed, so a crash mid-checkpoint never corrupts the last good
   snapshot.
4. **Backtracking matcher, explicit current node.** The query matcher threads
   the current node id through the recursion instead of re-reading it from
   bindings, which keeps anonymous nodes and repeated variables correct and
   makes variable-length expansion a plain DFS over the adjacency index.
5. **Small, honest query language.** Cypher-lite covers the patterns people
   actually write (labels, types, variable length, filters, counts, paging)
   and rejects the rest at parse time with a position-free but readable
   error, instead of pretending to be full Cypher.

## Tests

```bash
npm test   # node:test, no test framework to install
```

41 tests cover the graph model, the query language (patterns, filters,
aggregation, paging, errors), traversals (including the Dijkstra trap where
the direct edge is more expensive than the two-hop route), persistence
(reopen, checkpoint, torn-journal recovery, auto-checkpoint) and the HTTP API
(CRUD, query, shortest path, traverse, checkpoint).
