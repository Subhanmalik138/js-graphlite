'use strict';

const { NotFoundError, ValidationError } = require('./errors');

/**
 * Graph traversals over a Graph instance.
 *
 * All traversals accept the same filter options:
 *   - direction: 'out' (default), 'in' or 'both'
 *   - type: only follow edges of this relationship type
 *   - maxDepth: stop expanding beyond this many hops
 *
 * Dijkstra weights come from a numeric edge property (default: every edge
 * costs 1). Non-numeric or negative weights throw — Dijkstra cannot handle
 * negative weights, and failing loudly beats returning a wrong path.
 */

function normalizeOptions(options = {}) {
  const { direction = 'out', type, maxDepth = Infinity } = options;
  if (!['out', 'in', 'both'].includes(direction)) {
    throw new ValidationError(`direction must be 'out', 'in' or 'both', got ${JSON.stringify(direction)}`);
  }
  if (maxDepth !== Infinity && (!Number.isInteger(maxDepth) || maxDepth < 0)) {
    throw new ValidationError('maxDepth must be a non-negative integer or Infinity');
  }
  return { direction, type, maxDepth };
}

function step(graph, nodeId, options) {
  return graph.edgesOf(nodeId, { direction: options.direction, type: options.type })
    .map((edge) => {
      const nextId = options.direction === 'in' ? edge.from
        : options.direction === 'out' ? edge.to
        : (edge.from === nodeId ? edge.to : edge.from);
      return { edge, nextId };
    });
}

function assertNode(graph, id) {
  if (!graph.hasNode(id)) throw new NotFoundError(`node "${id}" not found`);
}

/** Breadth-first visit order. Returns [{ id, depth, via }] (via = edge id that reached it). */
function bfs(graph, startId, options = {}) {
  const opts = normalizeOptions(options);
  assertNode(graph, startId);
  const visited = new Map([[startId, { id: startId, depth: 0, via: null }]]);
  const queue = [startId];
  while (queue.length > 0) {
    const current = queue.shift();
    const depth = visited.get(current).depth;
    if (depth >= opts.maxDepth) continue;
    for (const { edge, nextId } of step(graph, current, opts)) {
      if (visited.has(nextId)) continue;
      visited.set(nextId, { id: nextId, depth: depth + 1, via: edge.id });
      queue.push(nextId);
    }
  }
  return [...visited.values()];
}

/** Depth-first visit order (pre-order). Returns [{ id, depth, via }]. */
function dfs(graph, startId, options = {}) {
  const opts = normalizeOptions(options);
  assertNode(graph, startId);
  const visited = new Map();
  const stack = [{ id: startId, depth: 0, via: null }];
  while (stack.length > 0) {
    const { id, depth, via } = stack.pop();
    if (visited.has(id)) continue;
    visited.set(id, { id, depth, via });
    if (depth >= opts.maxDepth) continue;
    const steps = step(graph, id, opts);
    for (let i = steps.length - 1; i >= 0; i--) {
      const { edge, nextId } = steps[i];
      if (!visited.has(nextId)) stack.push({ id: nextId, depth: depth + 1, via: edge.id });
    }
  }
  return [...visited.values()];
}

/** Nodes within `hops` steps of `startId` (excluding the start node itself). */
function kHop(graph, startId, hops, options = {}) {
  if (!Number.isInteger(hops) || hops < 0) {
    throw new ValidationError('hops must be a non-negative integer');
  }
  return bfs(graph, startId, { ...options, maxDepth: hops })
    .filter((entry) => entry.depth > 0 && entry.depth <= hops);
}

function edgeWeight(edge, weightProperty) {
  if (weightProperty === undefined) return 1;
  const value = edge.properties[weightProperty];
  if (value === undefined) return 1;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ValidationError(`edge "${edge.id}" has non-numeric weight property "${weightProperty}"`);
  }
  if (value < 0) {
    throw new ValidationError(`edge "${edge.id}" has negative weight ${value}; Dijkstra requires non-negative weights`);
  }
  return value;
}

/**
 * Dijkstra single-source shortest paths. Returns a Map of
 * nodeId -> { cost, path: [nodeIds], edges: [edgeIds] }.
 */
function dijkstra(graph, startId, options = {}) {
  const opts = normalizeOptions(options);
  assertNode(graph, startId);
  const weightProperty = options.weight;
  const dist = new Map([[startId, 0]]);
  const prev = new Map(); // nodeId -> { from, edgeId }
  const settled = new Set();
  // Simple array priority queue: fine for an embedded database's graph sizes
  // and keeps the implementation dependency-free and obvious.
  const queue = [{ id: startId, cost: 0 }];
  while (queue.length > 0) {
    let best = 0;
    for (let i = 1; i < queue.length; i++) {
      if (queue[i].cost < queue[best].cost) best = i;
    }
    const { id, cost } = queue.splice(best, 1)[0];
    if (settled.has(id)) continue;
    settled.add(id);
    if (cost > (dist.get(id) ?? Infinity)) continue;
    const depth = pathDepth(prev, id);
    if (depth >= opts.maxDepth) continue;
    for (const { edge, nextId } of step(graph, id, opts)) {
      const nextCost = cost + edgeWeight(edge, weightProperty);
      if (nextCost < (dist.get(nextId) ?? Infinity)) {
        dist.set(nextId, nextCost);
        prev.set(nextId, { from: id, edgeId: edge.id });
        queue.push({ id: nextId, cost: nextCost });
      }
    }
  }
  const result = new Map();
  for (const [id, cost] of dist) {
    const path = [];
    const edges = [];
    let current = id;
    while (current !== startId) {
      path.unshift(current);
      const stepBack = prev.get(current);
      edges.unshift(stepBack.edgeId);
      current = stepBack.from;
    }
    path.unshift(startId);
    result.set(id, { cost, path, edges });
  }
  return result;
}

function pathDepth(prev, id) {
  let depth = 0;
  let current = id;
  while (prev.has(current)) {
    depth++;
    current = prev.get(current).from;
  }
  return depth;
}

/** Shortest path between two nodes, or null when unreachable. */
function shortestPath(graph, fromId, toId, options = {}) {
  assertNode(graph, fromId);
  assertNode(graph, toId);
  const paths = dijkstra(graph, fromId, options);
  const found = paths.get(toId);
  if (!found) return null;
  return { from: fromId, to: toId, cost: found.cost, nodes: found.path, edges: found.edges };
}

/** Weakly connected components (direction ignored). Returns arrays of node ids. */
function connectedComponents(graph) {
  const seen = new Set();
  const components = [];
  for (const nodeId of graph.nodes.keys()) {
    if (seen.has(nodeId)) continue;
    const members = bfs(graph, nodeId, { direction: 'both' }).map((entry) => entry.id);
    for (const id of members) seen.add(id);
    components.push(members);
  }
  return components;
}

module.exports = { bfs, dfs, kHop, dijkstra, shortestPath, connectedComponents };
