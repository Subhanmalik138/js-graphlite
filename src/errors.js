'use strict';

class GraphError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GraphError';
  }
}

class NotFoundError extends GraphError {
  constructor(message) {
    super(message);
    this.name = 'NotFoundError';
  }
}

class ValidationError extends GraphError {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

class QueryError extends GraphError {
  constructor(message) {
    super(message);
    this.name = 'QueryError';
  }
}

module.exports = { GraphError, NotFoundError, ValidationError, QueryError };
