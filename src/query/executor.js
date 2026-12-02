'use strict';

const { QueryError } = require('../errors');
const { parseQuery } = require('./parser');

/**
 * Executes a parsed Cypher-lite query against a Graph.
 *
 * Matching is a depth-first backtracking search over the pattern chain: each
 * node pattern narrows candidates through the label index and inline property
 * filters, each relationship step expands the adjacency index. Bindings are
 * plain objects (variable -> node / edge / list of edges for variable-length
 * steps). A single pattern chain never reuses an edge, so variable-length
 * matches cannot loop forever on a cycle.
 */

function publicNode(node) {
  return { id: node.id, labels: [...node.labels], properties: { ...node.properties } };
}

function publicEdge(edge) {
  return { id: edge.id, type: edge.type, from: edge.from, to: edge.to, properties: { ...edge.properties } };
}

function nodeMatches(node, pattern) {
  if (pattern.label && !node.labels.has(pattern.label)) return false;
  if (pattern.properties) {
    for (const [key, value] of Object.entries(pattern.properties)) {
      if (node.properties[key] !== value) return false;
    }
  }
  return true;
}

function* matchPattern(graph, pattern, binding) {
  const { nodes, rels } = pattern;
  yield* matchFirstNode(graph, nodes, rels, binding);
}

function* matchFirstNode(graph, nodes, rels, binding) {
  const nodePattern = nodes[0];
  if (nodePattern.variable && binding[nodePattern.variable] !== undefined) {
    // Variable already bound (e.g. repeated across comma-separated patterns):
    // the bound node must still satisfy this occurrence's label/properties.
    const bound = binding[nodePattern.variable];
    const node = graph.nodes.get(bound.id);
    if (node && nodeMatches(node, nodePattern)) {
      yield* matchFrom(graph, nodes, rels, 0, binding, new Set(), node.id);
    }
    return;
  }

  let candidates;
  if (nodePattern.label && graph.labelIndex.has(nodePattern.label)) {
    candidates = [...graph.labelIndex.get(nodePattern.label)].map((id) => graph.nodes.get(id));
  } else {
    candidates = [...graph.nodes.values()];
  }
  for (const node of candidates) {
    if (!nodeMatches(node, nodePattern)) continue;
    const next = { ...binding };
    if (nodePattern.variable) next[nodePattern.variable] = publicNode(node);
    yield* matchFrom(graph, nodes, rels, 0, next, new Set(), node.id);
  }
}

// `index` is the current (already matched) node; expand rels[index] from it.
function* matchFrom(graph, nodes, rels, index, binding, usedEdges, currentId) {
  if (index >= rels.length) {
    yield binding;
    return;
  }
  const rel = rels[index];
  const nextNodePattern = nodes[index + 1];
  if (rel.min === null) {
    yield* matchFixedRel(graph, rel, currentId, nextNodePattern, binding, usedEdges, nodes, rels, index);
  } else {
    yield* matchVarRel(graph, rel, currentId, nextNodePattern, binding, usedEdges, nodes, rels, index);
  }
}

function otherEnd(edge, fromId, direction) {
  if (direction === 'in') return edge.from;
  if (direction === 'out') return edge.to;
  return edge.from === fromId ? edge.to : edge.from;
}

function bindStep(binding, rel, edgeOrEdges, nextNodePattern, nextNode) {
  if (nextNodePattern.variable && binding[nextNodePattern.variable] !== undefined
    && binding[nextNodePattern.variable].id !== nextNode.id) return null;
  const next = { ...binding };
  if (rel.variable) {
    next[rel.variable] = Array.isArray(edgeOrEdges)
      ? edgeOrEdges.map((e) => publicEdge(e))
      : publicEdge(edgeOrEdges);
  }
  if (nextNodePattern.variable) next[nextNodePattern.variable] = publicNode(nextNode);
  return next;
}

function* matchFixedRel(graph, rel, currentId, nextNodePattern, binding, usedEdges, nodes, rels, index) {
  for (const edge of graph.edgesOf(currentId, { direction: rel.direction, type: rel.type ?? undefined })) {
    if (usedEdges.has(edge.id)) continue;
    const nextId = otherEnd(edge, currentId, rel.direction);
    const nextNode = graph.nodes.get(nextId);
    if (!nextNode || !nodeMatches(nextNode, nextNodePattern)) continue;
    const next = bindStep(binding, rel, edge, nextNodePattern, nextNode);
    if (!next) continue;
    const used = new Set(usedEdges);
    used.add(edge.id);
    yield* matchFrom(graph, nodes, rels, index + 1, next, used, nextId);
  }
}

function* matchVarRel(graph, rel, currentId, nextNodePattern, binding, usedEdges, nodes, rels, index) {
  const min = rel.min;
  const max = rel.max ?? Infinity;
  // Depth-first expansion collecting every path of length min..max whose end
  // node satisfies the next node pattern.
  const stack = [{ nodeId: currentId, depth: 0, edges: [], used: new Set(usedEdges) }];
  while (stack.length > 0) {
    const { nodeId, depth, edges, used } = stack.pop();
    if (depth >= min) {
      const endNode = graph.nodes.get(nodeId);
      if (endNode && nodeMatches(endNode, nextNodePattern)) {
        const next = bindStep(binding, rel, edges, nextNodePattern, endNode);
        if (next) yield* matchFrom(graph, nodes, rels, index + 1, next, used, nodeId);
      }
    }
    if (depth >= max) continue;
    for (const edge of graph.edgesOf(nodeId, { direction: rel.direction, type: rel.type ?? undefined })) {
      if (used.has(edge.id)) continue;
      const nextId = otherEnd(edge, nodeId, rel.direction);
      const usedNext = new Set(used);
      usedNext.add(edge.id);
      stack.push({ nodeId: nextId, depth: depth + 1, edges: [...edges, edge], used: usedNext });
    }
  }
}

// -- expression evaluation ---------------------------------------------------

function isTruthy(value) {
  return value !== null && value !== false && value !== undefined;
}

function compareValues(op, left, right) {
  if (left === null || right === null || left === undefined || right === undefined) return null;
  switch (op) {
    case '=': return left === right;
    case '!=': return left !== right;
    case '<': return left < right;
    case '<=': return left <= right;
    case '>': return left > right;
    case '>=': return left >= right;
    default: throw new QueryError(`unknown comparison operator ${op}`);
  }
}

function evaluate(expr, binding, rows) {
  switch (expr.kind) {
    case 'literal':
      return expr.value;
    case 'star':
      return null;
    case 'list':
      return expr.items.map((item) => evaluate(item, binding, rows));
    case 'var': {
      const value = binding[expr.name];
      if (value === undefined) throw new QueryError(`unknown variable "${expr.name}"`);
      if (expr.property === null) return value;
      if (value === null || typeof value !== 'object' || !value.properties) return null;
      const prop = value.properties[expr.property];
      return prop === undefined ? null : prop;
    }
    case 'func': {
      if (expr.name === 'COUNT') {
        if (expr.args[0].kind === 'star') return rows.length;
        let count = 0;
        for (const row of rows) {
          const v = evaluate(expr.args[0], row, rows);
          if (v !== null && v !== undefined) count++;
        }
        return count;
      }
      throw new QueryError(`unknown function ${expr.name}`);
    }
    case 'not':
      return !isTruthy(evaluate(expr.expr, binding, rows));
    case 'isNull': {
      const value = evaluate(expr.expr, binding, rows);
      const isNull = value === null || value === undefined;
      return expr.negated ? !isNull : isNull;
    }
    case 'in': {
      const value = evaluate(expr.expr, binding, rows);
      const list = evaluate(expr.list, binding, rows);
      const found = Array.isArray(list) && list.includes(value);
      return expr.negated ? !found : found;
    }
    case 'unary': {
      const value = evaluate(expr.expr, binding, rows);
      if (value === null || value === undefined) return null;
      if (expr.op === '-') return -value;
      throw new QueryError(`unknown unary operator ${expr.op}`);
    }
    case 'binary': {
      if (expr.op === 'AND') {
        return isTruthy(evaluate(expr.left, binding, rows)) && isTruthy(evaluate(expr.right, binding, rows));
      }
      if (expr.op === 'OR') {
        return isTruthy(evaluate(expr.left, binding, rows)) || isTruthy(evaluate(expr.right, binding, rows));
      }
      const left = evaluate(expr.left, binding, rows);
      const right = evaluate(expr.right, binding, rows);
      switch (expr.op) {
        case '=': case '!=': case '<': case '<=': case '>': case '>=':
          return compareValues(expr.op, left, right);
        case '+': return (left === null || right === null) ? null : left + right;
        case '-': return (left === null || right === null) ? null : left - right;
        case '*': return (left === null || right === null) ? null : left * right;
        case '/': return (left === null || right === null) ? null : left / right;
        case '%': return (left === null || right === null) ? null : left % right;
        case 'STARTS': {
          const ok = typeof left === 'string' && typeof right === 'string' && left.startsWith(right);
          return expr.negated ? !ok : ok;
        }
        case 'ENDS': {
          const ok = typeof left === 'string' && typeof right === 'string' && left.endsWith(right);
          return expr.negated ? !ok : ok;
        }
        case 'CONTAINS': {
          const ok = typeof left === 'string' && typeof right === 'string' && left.includes(right);
          return expr.negated ? !ok : ok;
        }
        default: throw new QueryError(`unknown operator ${expr.op}`);
      }
    }
    default:
      throw new QueryError(`unknown expression kind ${expr.kind}`);
  }
}

function hasAggregate(expr) {
  if (!expr || typeof expr !== 'object') return false;
  if (expr.kind === 'func') return true;
  return Object.values(expr).some((v) => Array.isArray(v)
    ? v.some(hasAggregate)
    : hasAggregate(v));
}

function compareForSort(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1; // nulls last
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a) < String(b) ? -1 : 1;
}

function resultColumns(returns, sampleRow) {
  return returns.map((item) => {
    if (item.alias) return item.alias;
    const e = item.expr;
    if (e.kind === 'star') return '*';
    if (e.kind === 'var') return e.property ? `${e.name}.${e.property}` : e.name;
    if (e.kind === 'func') return 'count';
    return 'value';
  });
}

function executeQuery(graph, text) {
  const ast = parseQuery(text);
  let bindings = [{}];
  for (const pattern of ast.patterns) {
    const next = [];
    for (const binding of bindings) {
      for (const matched of matchPattern(graph, pattern, binding)) next.push(matched);
    }
    bindings = next;
    if (bindings.length === 0) break;
  }
  if (ast.where) {
    bindings = bindings.filter((b) => isTruthy(evaluate(ast.where, b, bindings)));
  }

  const aggregated = ast.returns.some((item) => hasAggregate(item.expr));
  let rows;
  if (aggregated) {
    const row = {};
    for (const item of ast.returns) {
      const key = item.alias ?? (item.expr.kind === 'func' ? 'count' : 'value');
      row[key] = evaluate(item.expr, bindings[0] ?? {}, bindings);
    }
    rows = [row];
  } else if (ast.returns.length === 1 && ast.returns[0].expr.kind === 'star') {
    rows = bindings.map((b) => ({ ...b }));
  } else {
    rows = bindings.map((b) => {
      const row = {};
      for (const item of ast.returns) {
        const key = item.alias ?? resultColumns([item])[0];
        row[key] = evaluate(item.expr, b, bindings);
      }
      return row;
    });
  }

  // ORDER BY evaluates against the projected row: a bare variable names a
  // projected column (e.g. the alias from RETURN ... AS name).
  if (ast.orderBy) {
    rows.sort((ra, rb) => {
      for (const { expr, desc } of ast.orderBy) {
        const va = orderValue(expr, ra);
        const vb = orderValue(expr, rb);
        const cmp = compareForSort(va, vb);
        if (cmp !== 0) return desc ? -cmp : cmp;
      }
      return 0;
    });
  }

  const total = rows.length;
  const sliced = rows.slice(ast.skip, ast.limit === null ? undefined : ast.skip + ast.limit);
  return {
    columns: aggregated ? Object.keys(rows[0] ?? {}) : resultColumns(ast.returns),
    rows: sliced,
    total,
  };
}

function orderValue(expr, row) {
  // A bare variable in ORDER BY usually names a projected column (e.g. the
  // alias from RETURN ... AS name); fall back to the raw row value.
  if (expr.kind === 'var' && expr.property === null && Object.prototype.hasOwnProperty.call(row, expr.name)) {
    return row[expr.name];
  }
  try {
    return evaluate(expr, row, [row]);
  } catch {
    return null;
  }
}

module.exports = { executeQuery, parseQuery };
