import { isAuthorized } from './auth';

const token = 't'.repeat(32);

test('accepts the exact bearer header', () => {
  expect(isAuthorized(`Bearer ${token}`, token)).toBe(true);
});

test('refuses a missing header', () => {
  expect(isAuthorized(undefined, token)).toBe(false);
});

test('refuses a token that differs in the last character', () => {
  expect(isAuthorized(`Bearer ${'t'.repeat(31)}u`, token)).toBe(false);
});

test('refuses a token of another length', () => {
  expect(isAuthorized(`Bearer ${'t'.repeat(33)}`, token)).toBe(false);
});

test('refuses the bare token without the scheme', () => {
  expect(isAuthorized(token, token)).toBe(false);
});

test('refuses an empty token even when the header is exactly "Bearer "', () => {
  expect(isAuthorized('Bearer ', '')).toBe(false);
});

test('refuses a lowercase scheme', () => {
  expect(isAuthorized(`bearer ${token}`, token)).toBe(false);
});

test('refuses a missing header when the configured token is empty', () => {
  expect(isAuthorized(undefined, '')).toBe(false);
});
