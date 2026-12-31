const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

const { errorForLog } = loader({ Error, String })('app/util/error-for-log.ts');

test('a logged error has its kind and HTTP status, and nothing of the request', () => {
  assert.equal(errorForLog(new Error('Search failed (HTTP 422: "12 Pine St" at 37.77,-122.41, token=pk.abc).')), 'Error, HTTP 422');
  assert.equal(errorForLog(new TypeError('12 Pine St')), 'TypeError');
  assert.equal(errorForLog('12 Pine St'), 'string'); assert.equal(errorForLog(undefined), 'undefined');
});
