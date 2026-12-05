import assert from 'node:assert/strict';
import test from 'node:test';
import {asStringArray} from '../src/shared/coerce.ts';

test('asStringArray keeps arrays clean', () => {
  assert.deepEqual(asStringArray(['a', ' b ', '', 3, null, 'c']), ['a', 'b', '3', 'c']);
  assert.deepEqual(asStringArray([]), []);
});

test('asStringArray splits model-provided comma-separated strings', () => {
  assert.deepEqual(asStringArray('rainy, cozy, mystery'), ['rainy', 'cozy', 'mystery']);
  assert.deepEqual(asStringArray('tense; atmospheric | gothic'), ['tense', 'atmospheric', 'gothic']);
});

test('asStringArray returns [] for objects and undefined', () => {
  assert.deepEqual(asStringArray(undefined), []);
  assert.deepEqual(asStringArray(null), []);
  assert.deepEqual(asStringArray({moods: ['x']}), []);
});
