'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Graph } = require('./graph');
const { ValidationError } = require('./errors');

/**
 * Durable graph storage: a full snapshot plus an append-only JSONL journal.
 *
 * Every mutation is appended to `journal.jsonl` before it is visible, so a
 * crash loses at most the write that was in flight. On open, the snapshot is
 * loaded and the journal replayed. A torn final line (the classic crash
 * artifact: a write interrupted mid-line) is detected, dropped, and the file
 * truncated back to the last good line.
 *
 * `checkpoint()` folds the journal into a fresh snapshot and truncates the
 * journal; it runs automatically once the journal passes
 * `checkpointAfter` entries (default 1000).
 */
class GraphStore {
  constructor(dir, options = {}) {
    this.dir = dir;
    this.checkpointAfter = options.checkpointAfter ?? 1000;
    this.graph = new Graph();
    this.journalEntries = 0;
    this._journalPath = path.join(dir, 'journal.jsonl');
    this._snapshotPath = path.join(dir, 'snapshot.json');
  }

  static open(dir, options = {}) {
    const store = new GraphStore(dir, options);
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(store._snapshotPath)) {
      const data = JSON.parse(fs.readFileSync(store._snapshotPath, 'utf8'));
      store.graph = Graph.fromJSON(data);
    }
    store.journalEntries = store._replayJournal();
    if (store.journalEntries >= store.checkpointAfter) store.checkpoint();
    return store;
  }

  // -- mutations (journaled) ----------------------------------------------

  createNode(input) {
    const node = this.graph.createNode(input);
    this._journal({ op: 'createNode', node });
    return node;
  }

  createEdge(input) {
    const edge = this.graph.createEdge(input);
    this._journal({ op: 'createEdge', edge });
    return edge;
  }

  deleteNode(id) {
    // Journal the incident edges first: replay deletes the node, which would
    // otherwise drop them silently; replaying explicit edge deletes keeps the
    // journal a faithful record of the operation.
    for (const edge of this.graph.edgesOf(id)) {
      this._journal({ op: 'deleteEdge', id: edge.id });
    }
    this.graph.deleteNode(id);
    this._journal({ op: 'deleteNode', id });
    return true;
  }

  deleteEdge(id) {
    this.graph.deleteEdge(id);
    this._journal({ op: 'deleteEdge', id });
    return true;
  }

  setNodeProperties(id, properties) {
    const node = this.graph.setNodeProperties(id, properties);
    this._journal({ op: 'setNodeProperties', id, properties: { ...properties } });
    return node;
  }

  addNodeLabels(id, labels) {
    const node = this.graph.addNodeLabels(id, labels);
    this._journal({ op: 'addNodeLabels', id, labels: [...node.labels] });
    return node;
  }

  setEdgeProperties(id, properties) {
    const edge = this.graph.setEdgeProperties(id, properties);
    this._journal({ op: 'setEdgeProperties', id, properties: { ...properties } });
    return edge;
  }

  // -- reads (delegated, never journaled) ----------------------------------

  getNode(id) { return this.graph.getNode(id); }
  getEdge(id) { return this.graph.getEdge(id); }
  findNodes(filter) { return this.graph.findNodes(filter); }
  edgesOf(id, options) { return this.graph.edgesOf(id, options); }
  stats() { return this.graph.stats(); }

  // -- durability ----------------------------------------------------------

  checkpoint() {
    const tmp = `${this._snapshotPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.graph.toJSON()));
    fs.renameSync(tmp, this._snapshotPath);
    fs.writeFileSync(this._journalPath, '');
    this.journalEntries = 0;
  }

  close() {
    // Nothing to flush: every journal append is synchronous. Kept so callers
    // can close over a store uniformly.
  }

  // -- internals -----------------------------------------------------------

  _journal(entry) {
    fs.appendFileSync(this._journalPath, `${JSON.stringify(entry)}\n`);
    this.journalEntries++;
    if (this.journalEntries >= this.checkpointAfter) this.checkpoint();
  }

  _replayJournal() {
    if (!fs.existsSync(this._journalPath)) return 0;
    const raw = fs.readFileSync(this._journalPath, 'utf8');
    if (raw === '') return 0;
    const lines = raw.split('\n');
    // A trailing newline produces a final empty element, which is not a line.
    if (lines[lines.length - 1] === '') lines.pop();
    let applied = 0;
    let goodBytes = 0;
    for (const line of lines) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        break; // torn write: stop here, truncate below.
      }
      try {
        this._apply(entry);
      } catch {
        break; // entry references state that no longer exists: same treatment.
      }
      applied++;
      goodBytes += Buffer.byteLength(line) + 1;
    }
    if (applied < lines.length) {
      // Drop the torn tail so the next append starts on a clean line.
      fs.truncateSync(this._journalPath, goodBytes);
    }
    return applied;
  }

  _apply(entry) {
    switch (entry.op) {
      case 'createNode':
        this.graph.createNode({
          id: entry.node.id, labels: entry.node.labels, properties: entry.node.properties,
        });
        break;
      case 'createEdge':
        this.graph.createEdge({
          id: entry.edge.id, type: entry.edge.type, from: entry.edge.from,
          to: entry.edge.to, properties: entry.edge.properties,
        });
        break;
      case 'deleteNode':
        this.graph.deleteNode(entry.id);
        break;
      case 'deleteEdge':
        this.graph.deleteEdge(entry.id);
        break;
      case 'setNodeProperties':
        this.graph.setNodeProperties(entry.id, entry.properties);
        break;
      case 'addNodeLabels':
        this.graph.addNodeLabels(entry.id, entry.labels);
        break;
      case 'setEdgeProperties':
        this.graph.setEdgeProperties(entry.id, entry.properties);
        break;
      default:
        throw new ValidationError(`unknown journal operation ${JSON.stringify(entry.op)}`);
    }
  }
}

module.exports = { GraphStore };
