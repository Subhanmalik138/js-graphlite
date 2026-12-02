'use strict';

const http = require('node:http');
const { executeQuery } = require('./query/executor');
const { bfs, dfs, shortestPath } = require('./traversal');
const { GraphError, NotFoundError, ValidationError } = require('./errors');

const MAX_BODY_BYTES = 1024 * 1024;

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new ValidationError('request body exceeds 1 MB'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new ValidationError('request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function errorStatus(err) {
  if (err instanceof NotFoundError) return 404;
  if (err instanceof ValidationError) return 400;
  if (err.name === 'QueryError') return 400;
  if (err instanceof GraphError) return 400;
  return 500;
}

/**
 * Small JSON-over-HTTP API for a GraphStore. No framework, no dependencies:
 * routing is a short table of method + path-pattern handlers.
 *
 *   GET  /health                    -> { ok: true }
 *   GET  /stats                     -> { nodes, edges, labels, relationshipTypes }
 *   POST /nodes                     -> { id?, labels?, properties? } => 201 node
 *   GET  /nodes/:id                -> node
 *   PATCH /nodes/:id               -> { properties?, labels? } => node
 *   DELETE /nodes/:id              -> { deleted: true }
 *   POST /edges                     -> { type, from, to, properties? } => 201 edge
 *   GET  /edges/:id                -> edge
 *   DELETE /edges/:id              -> { deleted: true }
 *   POST /query                     -> { query } => { columns, rows, total }
 *   POST /shortest-path             -> { from, to, weight?, direction?, type? }
 *   GET  /traverse?from=&mode=bfs|dfs&maxDepth=&direction=&type=
 *   POST /checkpoint                -> { checkpointed: true }
 */
function createServer(store) {
  const routes = [
    ['GET', /^\/health$/, async () => ({ ok: true })],
    ['GET', /^\/stats$/, async () => store.stats()],
    ['POST', /^\/nodes$/, async (body) => store.createNode(body ?? {})],
    ['GET', /^\/nodes\/([^/]+)$/, async (_body, id) => store.getNode(decodeURIComponent(id))],
    ['PATCH', /^\/nodes\/([^/]+)$/, async (body, id) => {
      const nodeId = decodeURIComponent(id);
      let node = store.getNode(nodeId);
      if (body.labels) node = store.addNodeLabels(nodeId, body.labels);
      if (body.properties) node = store.setNodeProperties(nodeId, body.properties);
      return node;
    }],
    ['DELETE', /^\/nodes\/([^/]+)$/, async (_body, id) => {
      store.deleteNode(decodeURIComponent(id));
      return { deleted: true };
    }],
    ['POST', /^\/edges$/, async (body) => store.createEdge(body ?? {})],
    ['GET', /^\/edges\/([^/]+)$/, async (_body, id) => store.getEdge(decodeURIComponent(id))],
    ['DELETE', /^\/edges\/([^/]+)$/, async (_body, id) => {
      store.deleteEdge(decodeURIComponent(id));
      return { deleted: true };
    }],
    ['POST', /^\/query$/, async (body) => {
      if (!body || typeof body.query !== 'string') {
        throw new ValidationError('POST /query requires a string "query" field');
      }
      return executeQuery(store.graph, body.query);
    }],
    ['POST', /^\/shortest-path$/, async (body) => {
      if (!body || !body.from || !body.to) {
        throw new ValidationError('POST /shortest-path requires "from" and "to" node ids');
      }
      const path = shortestPath(store.graph, body.from, body.to, {
        weight: body.weight, direction: body.direction, type: body.type,
      });
      if (!path) throw new NotFoundError(`no path from "${body.from}" to "${body.to}"`);
      return path;
    }],
    ['GET', /^\/traverse$/, async (_body, _id, url) => {
      const mode = url.searchParams.get('mode') ?? 'bfs';
      const from = url.searchParams.get('from');
      if (!from) throw new ValidationError('GET /traverse requires a "from" query parameter');
      const options = {
        direction: url.searchParams.get('direction') ?? undefined,
        type: url.searchParams.get('type') ?? undefined,
        maxDepth: url.searchParams.get('maxDepth') ? Number(url.searchParams.get('maxDepth')) : undefined,
      };
      if (mode === 'bfs') return bfs(store.graph, from, options);
      if (mode === 'dfs') return dfs(store.graph, from, options);
      throw new ValidationError(`unknown traverse mode ${JSON.stringify(mode)} (expected bfs or dfs)`);
    }],
    ['POST', /^\/checkpoint$/, async () => {
      store.checkpoint();
      return { checkpointed: true };
    }],
  ];

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const method = req.method;
      let body = {};
      if (method === 'POST' || method === 'PATCH') body = await readBody(req);
      for (const [routeMethod, pattern, handler] of routes) {
        if (routeMethod !== method) continue;
        const match = pattern.exec(url.pathname);
        if (!match) continue;
        const result = await handler(body, match[1], url);
        const status = method === 'POST' && /^\/(nodes|edges)$/.test(url.pathname) ? 201 : 200;
        send(res, status, result);
        return;
      }
      send(res, 404, { error: `no route ${method} ${url.pathname}` });
    } catch (err) {
      send(res, errorStatus(err), { error: err.message });
    }
  });
  return server;
}

function startServer(store, port = 7474, host = '127.0.0.1') {
  const server = createServer(store);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

module.exports = { createServer, startServer };
