'use strict';

const { NotFoundError, ValidationError } = require('./errors');

const RESERVED_ID_CHARS = /[^A-Za-z0-9_\-.:]/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isScalar(value) {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

function validateProperties(properties, what) {
  if (properties === undefined) return {};
  if (!isPlainObject(properties)) {
    throw new ValidationError(`${what} properties must be an object`);
  }
  for (const [key, value] of Object.entries(properties)) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new ValidationError(`${what} property names must be non-empty strings`);
    }
    if (!isScalar(value) && !Array.isArray(value)) {
      throw new ValidationError(`${what} property "${key}" must be a scalar or an array of scalars`);
    }
    if (Array.isArray(value) && !value.every(isScalar)) {
      throw new ValidationError(`${what} property "${key}" must be an array of scalars`);
    }
  }
  return { ...properties };
}

function validateLabels(labels) {
  if (labels === undefined) return [];
  const list = Array.isArray(labels) ? labels : [labels];
  for (const label of list) {
    if (typeof label !== 'string' || label.length === 0 || /\s/.test(label)) {
      throw new ValidationError(`labels must be non-empty strings without whitespace, got ${JSON.stringify(label)}`);
    }
  }
  return [...new Set(list)];
}

/**
 * Directed property graph.
 *
 * Nodes carry a set of labels and a flat property map (scalars or arrays of
 * scalars). Edges are directed, carry a single type and a property map.
 * Adjacency is indexed both ways (outgoing and incoming) so traversals and
 * pattern matching never scan the whole edge table.
 */
class Graph {
  constructor() {
    this.nodes = new Map(); // id -> { id, labels: Set, properties }
    this.edges = new Map(); // id -> { id, type, from, to, properties }
    // nodeId -> Map<edgeType, Set<edgeId>> for outgoing and incoming edges.
    this.outgoing = new Map();
    this.incoming = new Map();
    this._nextNodeId = 1;
    this._nextEdgeId = 1;
    // label -> Set<nodeId>, kept for fast label scans.
    this.labelIndex = new Map();
  }

  // -- nodes ---------------------------------------------------------------

  createNode({ id, labels, properties } = {}) {
    if (id !== undefined) {
      if (typeof id !== 'string' || id.length === 0 || RESERVED_ID_CHARS.test(id)) {
        throw new ValidationError(`node id must be a non-empty string of letters, digits, _ - . : (got ${JSON.stringify(id)})`);
      }
      if (this.nodes.has(id)) throw new ValidationError(`node "${id}" already exists`);
    }
    const nodeId = id ?? this._nextAutoId(this.nodes, 'n', '_nextNodeId');
    const node = {
      id: nodeId,
      labels: new Set(validateLabels(labels)),
      properties: validateProperties(properties, 'node'),
    };
    this.nodes.set(nodeId, node);
    this.outgoing.set(nodeId, new Map());
    this.incoming.set(nodeId, new Map());
    for (const label of node.labels) this._indexLabel(label, nodeId);
    return this._publicNode(node);
  }

  getNode(id) {
    const node = this.nodes.get(id);
    if (!node) throw new NotFoundError(`node "${id}" not found`);
    return this._publicNode(node);
  }

  hasNode(id) {
    return this.nodes.has(id);
  }

  deleteNode(id) {
    const node = this.nodes.get(id);
    if (!node) throw new NotFoundError(`node "${id}" not found`);
    // Deleting a node deletes its incident edges (like Neo4j DETACH DELETE).
    const incident = [
      ...this._edgeIdsFor(this.outgoing.get(id)),
      ...this._edgeIdsFor(this.incoming.get(id)),
    ];
    for (const edgeId of incident) this._removeEdge(edgeId);
    for (const label of node.labels) this._unindexLabel(label, id);
    this.nodes.delete(id);
    this.outgoing.delete(id);
    this.incoming.delete(id);
    return true;
  }

  setNodeProperties(id, properties) {
    const node = this.nodes.get(id);
    if (!node) throw new NotFoundError(`node "${id}" not found`);
    const validated = validateProperties(properties, 'node');
    Object.assign(node.properties, validated);
    return this._publicNode(node);
  }

  addNodeLabels(id, labels) {
    const node = this.nodes.get(id);
    if (!node) throw new NotFoundError(`node "${id}" not found`);
    for (const label of validateLabels(labels)) {
      if (!node.labels.has(label)) {
        node.labels.add(label);
        this._indexLabel(label, id);
      }
    }
    return this._publicNode(node);
  }

  findNodes({ label, properties } = {}) {
    let candidates;
    if (label) {
      const ids = this.labelIndex.get(label);
      candidates = ids ? [...ids].map((id) => this.nodes.get(id)) : [];
    } else {
      candidates = [...this.nodes.values()];
    }
    if (properties) {
      candidates = candidates.filter((node) =>
        Object.entries(properties).every(([k, v]) => node.properties[k] === v));
    }
    return candidates.map((node) => this._publicNode(node));
  }

  // -- edges ---------------------------------------------------------------

  createEdge({ id, type, from, to, properties } = {}) {
    if (typeof type !== 'string' || type.length === 0 || /\s/.test(type)) {
      throw new ValidationError('edge type must be a non-empty string without whitespace');
    }
    if (!this.nodes.has(from)) throw new NotFoundError(`edge source node "${from}" not found`);
    if (!this.nodes.has(to)) throw new NotFoundError(`edge target node "${to}" not found`);
    if (id !== undefined) {
      if (typeof id !== 'string' || id.length === 0 || RESERVED_ID_CHARS.test(id)) {
        throw new ValidationError(`edge id must be a non-empty string of letters, digits, _ - . : (got ${JSON.stringify(id)})`);
      }
      if (this.edges.has(id)) throw new ValidationError(`edge "${id}" already exists`);
    }
    const edgeId = id ?? this._nextAutoId(this.edges, 'e', '_nextEdgeId');
    const edge = {
      id: edgeId,
      type,
      from,
      to,
      properties: validateProperties(properties, 'edge'),
    };
    this.edges.set(edgeId, edge);
    this._link(this.outgoing.get(from), type, edgeId);
    this._link(this.incoming.get(to), type, edgeId);
    return this._publicEdge(edge);
  }

  getEdge(id) {
    const edge = this.edges.get(id);
    if (!edge) throw new NotFoundError(`edge "${id}" not found`);
    return this._publicEdge(edge);
  }

  deleteEdge(id) {
    if (!this.edges.has(id)) throw new NotFoundError(`edge "${id}" not found`);
    this._removeEdge(id);
    return true;
  }

  setEdgeProperties(id, properties) {
    const edge = this.edges.get(id);
    if (!edge) throw new NotFoundError(`edge "${id}" not found`);
    Object.assign(edge.properties, validateProperties(properties, 'edge'));
    return this._publicEdge(edge);
  }

  /** Edges incident to a node. `direction` is 'out', 'in' or 'both'. */
  edgesOf(nodeId, { direction = 'both', type } = {}) {
    if (!this.nodes.has(nodeId)) throw new NotFoundError(`node "${nodeId}" not found`);
    const ids = new Set();
    if (direction === 'out' || direction === 'both') {
      this._collect(this.outgoing.get(nodeId), type, ids);
    }
    if (direction === 'in' || direction === 'both') {
      this._collect(this.incoming.get(nodeId), type, ids);
    }
    return [...ids].map((id) => this._publicEdge(this.edges.get(id)));
  }

  neighbors(nodeId, { direction = 'out', type } = {}) {
    return this.edgesOf(nodeId, { direction, type }).map((edge) =>
      (direction === 'in' ? edge.from : edge.to));
  }

  // -- stats / serialisation ----------------------------------------------

  get nodeCount() { return this.nodes.size; }
  get edgeCount() { return this.edges.size; }

  stats() {
    const labels = {};
    for (const [label, ids] of this.labelIndex) labels[label] = ids.size;
    const types = {};
    for (const edge of this.edges.values()) types[edge.type] = (types[edge.type] ?? 0) + 1;
    return { nodes: this.nodes.size, edges: this.edges.size, labels, relationshipTypes: types };
  }

  toJSON() {
    return {
      version: 1,
      nodes: [...this.nodes.values()].map((n) => ({
        id: n.id, labels: [...n.labels], properties: n.properties,
      })),
      edges: [...this.edges.values()].map((e) => ({
        id: e.id, type: e.type, from: e.from, to: e.to, properties: e.properties,
      })),
      nextNodeId: this._nextNodeId,
      nextEdgeId: this._nextEdgeId,
    };
  }

  static fromJSON(data) {
    if (!data || data.version !== 1 || !Array.isArray(data.nodes) || !Array.isArray(data.edges)) {
      throw new ValidationError('invalid graph snapshot: expected version 1 with nodes and edges arrays');
    }
    const graph = new Graph();
    graph._nextNodeId = data.nextNodeId ?? 1;
    graph._nextEdgeId = data.nextEdgeId ?? 1;
    for (const raw of data.nodes) {
      const node = {
        id: raw.id,
        labels: new Set(validateLabels(raw.labels)),
        properties: validateProperties(raw.properties, 'node'),
      };
      graph.nodes.set(node.id, node);
      graph.outgoing.set(node.id, new Map());
      graph.incoming.set(node.id, new Map());
      for (const label of node.labels) graph._indexLabel(label, node.id);
    }
    for (const raw of data.edges) {
      if (!graph.nodes.has(raw.from) || !graph.nodes.has(raw.to)) {
        throw new ValidationError(`snapshot edge "${raw.id}" references a missing node`);
      }
      const edge = {
        id: raw.id, type: raw.type, from: raw.from, to: raw.to,
        properties: validateProperties(raw.properties, 'edge'),
      };
      graph.edges.set(edge.id, edge);
      graph._link(graph.outgoing.get(edge.from), edge.type, edge.id);
      graph._link(graph.incoming.get(edge.to), edge.type, edge.id);
    }
    return graph;
  }

  // -- internals -----------------------------------------------------------

  _nextAutoId(map, prefix, counterKey) {
    // Skip ids that already exist: replayed snapshots and user-supplied ids
    // can both sit ahead of the counter, and an auto id must never overwrite
    // an existing node or edge.
    let id = `${prefix}${this[counterKey]++}`;
    while (map.has(id)) id = `${prefix}${this[counterKey]++}`;
    return id;
  }

  _publicNode(node) {
    return { id: node.id, labels: [...node.labels], properties: { ...node.properties } };
  }

  _publicEdge(edge) {
    return { id: edge.id, type: edge.type, from: edge.from, to: edge.to, properties: { ...edge.properties } };
  }

  _link(index, type, edgeId) {
    if (!index.has(type)) index.set(type, new Set());
    index.get(type).add(edgeId);
  }

  _collect(index, type, out) {
    if (type) {
      const set = index.get(type);
      if (set) for (const id of set) out.add(id);
      return;
    }
    for (const set of index.values()) for (const id of set) out.add(id);
  }

  _edgeIdsFor(index) {
    const ids = [];
    for (const set of index.values()) ids.push(...set);
    return ids;
  }

  _removeEdge(id) {
    const edge = this.edges.get(id);
    if (!edge) return;
    this.outgoing.get(edge.from)?.get(edge.type)?.delete(id);
    this.incoming.get(edge.to)?.get(edge.type)?.delete(id);
    this.edges.delete(id);
  }

  _indexLabel(label, nodeId) {
    if (!this.labelIndex.has(label)) this.labelIndex.set(label, new Set());
    this.labelIndex.get(label).add(nodeId);
  }

  _unindexLabel(label, nodeId) {
    const set = this.labelIndex.get(label);
    if (!set) return;
    set.delete(nodeId);
    if (set.size === 0) this.labelIndex.delete(label);
  }
}

module.exports = { Graph };
