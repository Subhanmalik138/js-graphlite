'use strict';

const { QueryError } = require('../errors');
const { tokenize } = require('./lexer');

/**
 * Recursive-descent parser for Cypher-lite.
 *
 *   MATCH (a:Person {age: 34})-[:KNOWS]->(b)
 *   WHERE a.name STARTS WITH 'A' AND b.age > 18
 *   RETURN a.name AS name, count(b) ORDER BY name SKIP 0 LIMIT 10
 *
 * Grammar (simplified): a query is one or more comma-separated MATCH patterns,
 * an optional WHERE, a RETURN list, and optional ORDER BY / SKIP / LIMIT.
 * Relationship patterns support a direction arrow and a variable length
 * `*min..max` (either bound may be omitted).
 */
class Parser {
  constructor(tokens) {
    this.tokens = tokens;
    this.pos = 0;
  }

  peek(offset = 0) {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  next() {
    return this.tokens[this.pos++];
  }

  isKeyword(word, offset = 0) {
    const t = this.peek(offset);
    return t.type === 'keyword' && t.value === word;
  }

  isSymbol(sym, offset = 0) {
    const t = this.peek(offset);
    return t.type === 'symbol' && t.value === sym;
  }

  expectKeyword(word) {
    if (!this.isKeyword(word)) throw new QueryError(`expected ${word}, got ${this.describe(this.peek())}`);
    this.next();
  }

  expectSymbol(sym) {
    if (!this.isSymbol(sym)) throw new QueryError(`expected "${sym}", got ${this.describe(this.peek())}`);
    this.next();
  }

  matchKeyword(word) {
    if (this.isKeyword(word)) { this.next(); return true; }
    return false;
  }

  matchSymbol(sym) {
    if (this.isSymbol(sym)) { this.next(); return true; }
    return false;
  }

  describe(token) {
    if (token.type === 'eof') return 'end of query';
    return JSON.stringify(token.value);
  }

  parseQuery() {
    this.expectKeyword('MATCH');
    const patterns = [this.parsePattern()];
    while (this.matchSymbol(',')) patterns.push(this.parsePattern());
    let where = null;
    if (this.matchKeyword('WHERE')) where = this.parseOr();
    this.expectKeyword('RETURN');
    const returns = this.parseReturnList();
    let orderBy = null;
    if (this.matchKeyword('ORDER')) {
      this.expectKeyword('BY');
      orderBy = [this.parseOrderItem()];
      while (this.matchSymbol(',')) orderBy.push(this.parseOrderItem());
    }
    let skip = 0;
    let limit = null;
    if (this.matchKeyword('SKIP')) skip = this.parseNonNegativeInt('SKIP');
    if (this.matchKeyword('LIMIT')) limit = this.parseNonNegativeInt('LIMIT');
    if (this.peek().type !== 'eof') {
      throw new QueryError(`unexpected trailing input: ${this.describe(this.peek())}`);
    }
    return { patterns, where, returns, orderBy, skip, limit };
  }

  parseNonNegativeInt(what) {
    const t = this.next();
    if (t.type !== 'number' || !Number.isInteger(t.value) || t.value < 0) {
      throw new QueryError(`${what} expects a non-negative integer, got ${this.describe(t)}`);
    }
    return t.value;
  }

  parseReturnList() {
    if (this.matchSymbol('*')) return [{ expr: { kind: 'star' }, alias: null }];
    const items = [this.parseReturnItem()];
    while (this.matchSymbol(',')) items.push(this.parseReturnItem());
    return items;
  }

  parseReturnItem() {
    const expr = this.parseOr();
    let alias = null;
    if (this.matchKeyword('AS')) {
      const t = this.next();
      if (t.type !== 'ident') throw new QueryError(`expected alias after AS, got ${this.describe(t)}`);
      alias = t.value;
    }
    return { expr, alias };
  }

  parseOrderItem() {
    const expr = this.parseOr();
    let desc = false;
    if (this.matchKeyword('DESC')) desc = true;
    else this.matchKeyword('ASC');
    return { expr, desc };
  }

  // -- patterns ------------------------------------------------------------

  parsePattern() {
    const nodes = [this.parseNodePattern()];
    const rels = [];
    for (;;) {
      const rel = this.tryParseRelPattern();
      if (!rel) break;
      rels.push(rel);
      nodes.push(this.parseNodePattern());
    }
    return { nodes, rels };
  }

  parseNodePattern() {
    this.expectSymbol('(');
    let variable = null;
    if (this.peek().type === 'ident') variable = this.next().value;
    let label = null;
    if (this.matchSymbol(':')) {
      const t = this.next();
      if (t.type !== 'ident') throw new QueryError(`expected label after ':', got ${this.describe(t)}`);
      label = t.value;
    }
    let properties = null;
    if (this.matchSymbol('{')) {
      properties = this.parsePropertyMap();
      this.expectSymbol('}');
    }
    this.expectSymbol(')');
    return { variable, label, properties };
  }

  parsePropertyMap() {
    const props = {};
    if (this.isSymbol('}')) return props;
    for (;;) {
      const key = this.next();
      if (key.type !== 'ident') throw new QueryError(`expected property name, got ${this.describe(key)}`);
      this.expectSymbol(':');
      props[key.value] = this.parseLiteral();
      if (!this.matchSymbol(',')) break;
    }
    return props;
  }

  tryParseRelPattern() {
    const start = this.pos;
    let direction = null;
    let openArrow = false;
    if (this.isSymbol('-') && this.peek(1).type === 'symbol' && this.peek(1).value === '[') {
      direction = 'out';
    } else if (this.isSymbol('<-')) {
      direction = 'in';
      openArrow = true;
    } else if (this.isSymbol('-') && this.peek(1).type === 'symbol' && this.peek(1).value === '-') {
      // Undirected `--` with no brackets: `-` `-` then node. Only accept if
      // it is followed by a node pattern; handled by caller via plain '-'.
      return null;
    } else {
      return null;
    }

    if (direction === 'out') this.next(); // consume '-'
    else this.next(); // consume '<-'
    if (openArrow) {
      // '<-' was one token; the '[' follows.
    }
    if (!this.isSymbol('[')) { this.pos = start; return null; }
    this.next(); // '['
    let variable = null;
    if (this.peek().type === 'ident') variable = this.next().value;
    let type = null;
    if (this.matchSymbol(':')) {
      const t = this.next();
      if (t.type !== 'ident') throw new QueryError(`expected relationship type after ':', got ${this.describe(t)}`);
      type = t.value;
    }
    let min = null;
    let max = null;
    if (this.matchSymbol('*')) {
      min = 1;
      max = null;
      if (this.peek().type === 'number') {
        min = this.next().value;
        if (!Number.isInteger(min) || min < 0) throw new QueryError('variable-length lower bound must be a non-negative integer');
      }
      if (this.matchSymbol('..')) {
        if (this.peek().type === 'number') {
          max = this.next().value;
          if (!Number.isInteger(max) || max < min) throw new QueryError('variable-length upper bound must be >= lower bound');
        } else {
          max = null; // open-ended
        }
      } else {
        max = min;
      }
    }
    this.expectSymbol(']');
    if (direction === 'out') {
      if (this.isSymbol('->')) { this.next(); }
      else if (this.isSymbol('-')) { this.next(); direction = 'both'; }
      else throw new QueryError(`expected '->' or '-' after relationship pattern, got ${this.describe(this.peek())}`);
    } else {
      // '<-[...]-' : the closing '-' is a bare symbol.
      this.expectSymbol('-');
    }
    return { variable, type, direction, min, max };
  }

  // -- expressions ---------------------------------------------------------

  parseOr() {
    let left = this.parseAnd();
    while (this.matchKeyword('OR')) {
      left = { kind: 'binary', op: 'OR', left, right: this.parseAnd() };
    }
    return left;
  }

  parseAnd() {
    let left = this.parseNot();
    while (this.matchKeyword('AND')) {
      left = { kind: 'binary', op: 'AND', left, right: this.parseNot() };
    }
    return left;
  }

  parseNot() {
    if (this.matchKeyword('NOT')) return { kind: 'not', expr: this.parseNot() };
    return this.parseComparison();
  }

  parseComparison() {
    const left = this.parseAdditive();
    // IS [NOT] NULL
    if (this.isKeyword('IS')) {
      this.next();
      const negated = this.matchKeyword('NOT');
      this.expectKeyword('NULL');
      return { kind: 'isNull', expr: left, negated };
    }
    // [NOT] IN / STARTS WITH / ENDS WITH / CONTAINS
    let negated = false;
    if (this.isKeyword('NOT') && ['IN', 'STARTS', 'ENDS', 'CONTAINS'].includes(this.peek(1).value)) {
      this.next();
      negated = true;
    }
    if (this.isKeyword('IN')) {
      this.next();
      const list = this.parseListLiteral();
      return { kind: 'in', expr: left, list, negated };
    }
    for (const kw of ['STARTS', 'ENDS', 'CONTAINS']) {
      if (this.isKeyword(kw)) {
        this.next();
        if (kw !== 'CONTAINS') this.expectKeyword('WITH');
        return { kind: 'binary', op: kw, left, right: this.parseAdditive(), negated };
      }
    }
    const ops = ['=', '<>', '!=', '<', '<=', '>', '>='];
    if (this.peek().type === 'symbol' && ops.includes(this.peek().value)) {
      const op = this.next().value;
      return { kind: 'binary', op: op === '<>' ? '!=' : op, left, right: this.parseAdditive() };
    }
    return left;
  }

  parseListLiteral() {
    this.expectSymbol('[');
    const items = [];
    if (!this.isSymbol(']')) {
      for (;;) {
        items.push(this.parseOr());
        if (!this.matchSymbol(',')) break;
      }
    }
    this.expectSymbol(']');
    return { kind: 'list', items };
  }

  parseAdditive() {
    let left = this.parseMultiplicative();
    while (this.peek().type === 'symbol' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseMultiplicative() };
    }
    return left;
  }

  parseMultiplicative() {
    let left = this.parseUnary();
    while (this.peek().type === 'symbol' && ['*', '/', '%'].includes(this.peek().value)) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseUnary() };
    }
    return left;
  }

  parseUnary() {
    if (this.isSymbol('-')) {
      this.next();
      return { kind: 'unary', op: '-', expr: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  parsePrimary() {
    const t = this.peek();
    if (t.type === 'number' || t.type === 'string') {
      this.next();
      return { kind: 'literal', value: t.value };
    }
    if (t.type === 'keyword' && (t.value === 'TRUE' || t.value === 'FALSE')) {
      this.next();
      return { kind: 'literal', value: t.value === 'TRUE' };
    }
    if (t.type === 'keyword' && t.value === 'NULL') {
      this.next();
      return { kind: 'literal', value: null };
    }
    if (t.type === 'symbol' && t.value === '[') {
      return this.parseListLiteral();
    }
    if (t.type === 'symbol' && t.value === '(') {
      this.next();
      const expr = this.parseOr();
      this.expectSymbol(')');
      return expr;
    }
    if (t.type === 'keyword' && t.value === 'COUNT') {
      this.next();
      this.expectSymbol('(');
      let arg = null;
      if (this.matchSymbol('*')) {
        arg = { kind: 'star' };
      } else {
        arg = this.parseOr();
      }
      this.expectSymbol(')');
      return { kind: 'func', name: 'COUNT', args: [arg] };
    }
    if (t.type === 'ident') {
      this.next();
      const node = { kind: 'var', name: t.value, property: null };
      if (this.matchSymbol('.')) {
        const prop = this.next();
        if (prop.type !== 'ident') throw new QueryError(`expected property name after '.', got ${this.describe(prop)}`);
        node.property = prop.value;
      }
      return node;
    }
    throw new QueryError(`unexpected ${this.describe(t)} in expression`);
  }

  parseLiteral() {
    const t = this.peek();
    if (t.type === 'number' || t.type === 'string') {
      this.next();
      return t.value;
    }
    if (t.type === 'keyword' && (t.value === 'TRUE' || t.value === 'FALSE')) {
      this.next();
      return t.value === 'TRUE';
    }
    if (t.type === 'keyword' && t.value === 'NULL') {
      this.next();
      return null;
    }
    if (t.type === 'symbol' && t.value === '[') {
      const list = this.parseListLiteral();
      return list.items.map((item) => {
        if (item.kind !== 'literal') throw new QueryError('property-map values must be literals');
        return item.value;
      });
    }
    throw new QueryError(`expected a literal value, got ${this.describe(t)}`);
  }
}

function parseQuery(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new QueryError('query must be a non-empty string');
  }
  return new Parser(tokenize(text)).parseQuery();
}

module.exports = { parseQuery, Parser };
