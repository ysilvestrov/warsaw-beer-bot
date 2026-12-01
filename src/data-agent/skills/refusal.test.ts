import { parseRefusal, refusalText } from './refusal';

test('the refusal text is the fixed prefix and the reason', () => {
  expect(refusalText('busy')).toBe('refused: busy');
});

test.each([
  ['refused: invalid_input', 'invalid_input'],
  ['refused: busy', 'busy'],
  ['refused: circuit_open', 'circuit_open'],
  ['refused: budget_exhausted', 'budget_exhausted'],
  ['refused: canary_failed', 'canary_failed'],
])('%s parses to its reason', (text, reason) => {
  expect(parseRefusal(text)).toBe(reason);
});

test.each([
  ['refused: nope'],
  ['refused: busy '],
  ['Refused: busy'],
  [undefined],
  ['unknown skill'],
])('%s is not a refusal', (text) => {
  expect(parseRefusal(text)).toBe(null);
});
