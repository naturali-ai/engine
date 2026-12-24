import fs from 'node:fs';
import path from 'node:path';

import type { JsonObject, Sender } from '@naturali/control';
import { submitEvent } from 'src/lib/supervisionEvents';
import { loadSupervision } from 'src/lib/supervisions';

import { authenticatedTestClient } from '../testClient';

/** A kind of the conformance kit, which any host decides the same way. */
export const conformanceKind = (name: string): JsonObject => {
  const file = `../../../../control/conformance/kinds/${name}.json`;
  return JSON.parse(fs.readFileSync(path.join(__dirname, file), 'utf-8'));
};

const HOST: Sender = {
  type: 'system',
  id: 'supervision_clock',
  kind: 'service',
  identity: 'system:supervision_clock',
  acts_for: null,
};

/** Sends an event as the host does: it waits, and states no generation. */
export const sendAsHost = async (args: {
  id: string;
  eventId?: string;
  type?: string;
}) => {
  const { id, eventId = null, type = 'tick' } = args;
  return submitEvent({
    supervision: await loadSupervision(id),
    event: { id: eventId, type, input: null, cause: null, principal: HOST },
    expectedGeneration: null,
  });
};

/** A key an admin says is held by `service`. */
export const createServiceKey = async (args: {
  adminToken: string;
  projectId: string;
  service: string;
}): Promise<{ id: string; key: string }> => {
  const { adminToken, projectId, service } = args;
  const res = await authenticatedTestClient(adminToken)
    .post('/api/v1/api-keys')
    .send({ name: `key of ${service}`, project_id: projectId, service });
  expect({ status: res.status, service: res.body.service }).toEqual({
    status: 201,
    service,
  });
  return res.body;
};
