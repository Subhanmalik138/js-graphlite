'use strict';

const { QueryError } = require('../errors');

const KEYWORDS = new Set([
  'MATCH', 'WHERE', 'RETURN', 'ORDER', 'BY', 'SKIP', 'LIMIT', 'AS',
  'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'TRUE', 'FALSE',
  'STARTS', 'ENDS', 'CONTAINS', 'COUNT', 'ASC', 'DESC', 'WITH',
]);

/**
 * Tokenizer for the Cypher-lite query language. Keywords are case-insensitive;
 * identifiers keep their original case. Strings use single or double quotes
 * with backslash escapes. Numbers are JSON-style (integers and decimals).
 */
function tokenize(input) {
  const tokens = [];
  let i = 0;

  const push = (type, value) => tokens.push({ type, value });

  while (i < input.length) {
    const ch = input[i];

    if (/\s/.test(ch)) { i++; continue; }

    // Comments: // to end of line.
    if (ch === '/' && input[i + 1] === '/') {
      while (i < input.length && input[i] !== '\n') i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let value = '';
      while (i < input.length && input[i] !== quote) {
        if (input[i] === '\\' && i + 1 < input.length) {
          const esc = input[++i];
          value += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc === 'r' ? '\r' : esc;
          i++;
        } else {
          value += input[i++];
        }
      }
      if (i >= input.length) throw new QueryError('unterminated string literal');
      i++; // closing quote
      push('string', value);
      continue;
    }

    if (/[0-9]/.test(ch)) {
      // Numbers are unsigned here; unary minus is the parser's job, so that
      // `a.age-1` still lexes as subtraction instead of the literal -1.
      let j = i;
      while (j < input.length && /[0-9]/.test(input[j])) j++;
      if (input[j] === '.' && /[0-9]/.test(input[j + 1] ?? '')) {
        j++;
        while (j < input.length && /[0-9]/.test(input[j])) j++;
      }
      const raw = input.slice(i, j);
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new QueryError(`invalid number: ${raw}`);
      push('number', value);
      i = j;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < input.length && /[A-Za-z0-9_]/.test(input[j])) j++;
      const word = input.slice(i, j);
      const upper = word.toUpperCase();
      push(KEYWORDS.has(upper) ? 'keyword' : 'ident', KEYWORDS.has(upper) ? upper : word);
      i = j;
      continue;
    }

    const two = input.slice(i, i + 2);
    if (two === '<>' || two === '<=' || two === '>=' || two === '!=' || two === '..' || two === '->' || two === '<-') {
      push('symbol', two);
      i += 2;
      continue;
    }
    if ('()[]{},:.-<>+=*/%|'.includes(ch)) {
      push('symbol', ch);
      i++;
      continue;
    }

    throw new QueryError(`unexpected character ${JSON.stringify(ch)} at position ${i}`);
  }

  push('eof', null);
  return tokens;
}

module.exports = { tokenize };
