import { routes } from '../../../src/generated/routes';
import { createCliTestClient } from '../testClient';

const routesDeclaringId = Object.entries(routes).filter(([, route]) => {
  return route.flags.some((flag) => {
    return flag.name === 'id';
  });
});

describe('--id fills a field the command declares as id', () => {
  const cliTestClient = createCliTestClient();

  beforeEach(() => {
    cliTestClient.reset();
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  test('apply-subscription-event sends --id in its body', async () => {
    const requests = await cliTestClient.call([
      'apply-subscription-event',
      '--id',
      'evt_1',
      '--external-reference',
      'sub_1',
    ]);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      id: 'evt_1',
      external_reference: 'sub_1',
    });
  });

  test('some command declares an id field', () => {
    expect(routesDeclaringId.length).toBeGreaterThan(0);
  });

  test.each(routesDeclaringId)(
    '%s sends --id as its id field',
    async (name, route) => {
      const idFlag = route.flags.find((flag) => {
        return flag.name === 'id';
      });
      const pathFlags = route.pathParams
        .filter((param) => {
          return param !== 'id';
        })
        .flatMap((param) => {
          return [`--${param}`, `${param}_value`];
        });

      const requests = await cliTestClient.call([
        name,
        ...pathFlags,
        '--id',
        'id_value',
      ]);

      expect(requests).toHaveLength(1);
      const request = requests[0];
      if (idFlag?.in === 'query') {
        expect(request?.query['id']).toBe('id_value');
      } else if (idFlag?.in === 'path') {
        expect(request?.path).toContain('/id_value');
      } else {
        expect(request?.body).toMatchObject({ id: 'id_value' });
      }
    }
  );
});
