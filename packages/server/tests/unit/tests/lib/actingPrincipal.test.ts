import {
  ACTING_PRINCIPAL_TYPES,
  parsePrincipal,
} from 'src/lib/actingPrincipal';

describe('parsePrincipal', () => {
  test.each(
    ACTING_PRINCIPAL_TYPES.map((type) => {
      return [type];
    })
  )('reads a stored %s', (type) => {
    expect(parsePrincipal({ type, id: 'id_1', extra: true })).toEqual({
      type,
      id: 'id_1',
    });
  });

  // Stored work whose principal does not read acts as no one.
  test.each([
    ['no value', null],
    ['a string', 'user_1'],
    ['no id', { type: 'user' }],
    ['an empty id', { type: 'user', id: '' }],
    ['an id that is no string', { type: 'user', id: 1 }],
    ['no type', { id: 'user_1' }],
    ['a type that does not act', { type: 'actor_group', id: 'agrp_1' }],
  ])('refuses %s', (_name, value) => {
    expect(parsePrincipal(value)).toBeNull();
  });
});
