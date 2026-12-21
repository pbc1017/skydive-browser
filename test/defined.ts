import assert from 'node:assert/strict'

/** Fail at the fixture lookup if a required value is missing. */
export function defined<T>(value: T): NonNullable<T> {
  assert.ok(value != null, 'Expected a defined value')
  return value
}
