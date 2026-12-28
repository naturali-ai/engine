import fs from 'node:fs/promises';
import path from 'node:path';

import { load } from 'js-yaml';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { conformanceKind, restockConfig } from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

type Method = 'delete' | 'get' | 'post';

const EVENT = { type: 'settle', input: { outcome: 'cancelled', note: 'x' } };

describe('the permissions of supervisions and observations', () => {
  let projectId: string;
  let adminToken: string;
  let noPermToken: string;

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'supervisionpermissions',
      policyActions: [],
    });
    ({ projectId, adminToken } = setup);
    noPermToken = setup.noPermToken as string;
  }, 60_000);

  const person = (username: string, actions: string[]) => {
    return createScopedPrincipal({ adminToken, projectId, username, actions });
  };

  const post = (route: string, body: object, token = adminToken) => {
    return authenticatedTestClient(token).post(`/api/v1${route}`).send(body);
  };

  const idOf = async (route: string, body: object): Promise<string> => {
    const { status, body: made } = await post(route, body);
    expect({ status, error: made.error }).toEqual({ status: 201 });
    return made.id;
  };

  /** Each operation of the module and of observations, by its permission. */
  const operations = async () => {
    const files = ['supervisions', 'observations'].map(async (name) => {
      const file = path.join('src/rest/openapi/v1', `${name}.yaml`);
      const { paths } = load(await fs.readFile(file, 'utf-8')) as {
        paths: Record<string, Record<string, { 'x-iam-action': string }>>;
      };
      return Object.entries(paths).flatMap(([route, methods]) => {
        return Object.entries(methods).map(([method, operation]) => {
          return {
            route,
            method: method as Method,
            action: operation['x-iam-action'],
          };
        });
      });
    });
    return (await Promise.all(files)).flat();
  };

  test('each operation takes the permission it declares', async () => {
    const all = await operations();
    const actions = all.map(({ action }) => {
      return action;
    });
    const scope = { project_id: projectId };
    const kind = { ...scope, content: conformanceKind('restock') };
    const admin = {
      type: 'user',
      id: String(decodeJwtClaims(adminToken).publicId),
    };
    const supervision = {
      ...scope,
      kind: { key: 'restock', version: 1 },
      config: restockConfig({ subject: 'store', person: admin }),
    };
    const stop = { ...scope, reason: 'x' };
    const purge = { ...scope, subject: 'store' };
    const observation = {
      ...scope,
      subject: 'store',
      name: 'stock.level',
      value: null,
      observed_at: new Date().toISOString(),
    };
    const ids: Record<string, string> = {
      kind_id: await idOf('/supervision-kinds', kind),
      supervision_id: await idOf('/supervisions', supervision),
      stop_id: await idOf('/action-stops', stop),
      hold_id: await idOf('/legal-holds', stop),
      observation_id: await idOf('/observations', observation),
    };
    const bodies: Record<string, object> = {
      PublishSupervisionKind: kind,
      CreateSupervision: supervision,
      CreateActionStop: stop,
      CreateLegalHold: stop,
      CreateSupervisionPurge: purge,
      PreviewSupervisionPurge: purge,
      CreateObservation: observation,
      SubmitSupervisionEvent: {
        event: { id: 'e', ...EVENT },
        expected_generation: 0,
      },
      PreviewSupervisionEvent: { event: EVENT },
    };
    const answer = async (operation: (typeof all)[number], by: string) => {
      const { route, method, action } = operation;
      const url = route
        .replace('/api/v1', '')
        .replace(/\{(\w+)\}/, (_whole, name: string) => {
          return ids[name];
        });
      const query = route.includes('{') ? {} : scope;
      const sent = bodies[action.split(':')[1]] ?? {};
      const client = authenticatedTestClient(by);
      const { status, body } = await (method === 'post'
        ? post(url, sent, by)
        : client[method](`/api/v1${url}`).query(query));
      return body.error?.code ?? status;
    };
    const answers: Record<string, unknown> = {};
    for (const [at, operation] of all.entries()) {
      const { action } = operation;
      const lacking = await person(
        `suppermission${at}`,
        actions.filter((each) => {
          return each !== action;
        })
      );
      answers[action] = [
        await answer(operation, lacking),
        await answer(operation, noPermToken),
        await answer(operation, 'no-credential'),
      ];
    }
    expect(answers).toEqual(
      Object.fromEntries(
        all.map(({ route, action }) => {
          const hidden = route.includes('{')
            ? 'RESOURCE_NOT_FOUND'
            : 'FORBIDDEN';
          return [action, ['FORBIDDEN', hidden, 'UNAUTHORIZED']];
        })
      )
    );
  });
});
