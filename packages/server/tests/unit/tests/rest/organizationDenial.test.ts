import { declareDenialCodes, parseDenialCodes } from 'src/errors';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient } from '../../testClient';

// An organization action refused by a `Deny` answers that Deny's declared
// code, as a project action does.

const CODE = 'PLAN_POLICIES_LOCKED';
const HINT = 'Upgrade the plan to edit organization policies.';
const DENIAL = {
  code: CODE,
  message: 'Organization policies are locked on this plan.',
  meta: { feature: 'organization_policies' },
};

describe('an organization action refused by a Deny', () => {
  let adminToken: string;
  let ownerToken: string;
  let organizationId: string;
  let policyId: string;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  beforeAll(async () => {
    declareDenialCodes({
      codes: parseDenialCodes({
        config: { denial_codes: [{ code: CODE, hint: HINT }] },
        source: 'test',
      }),
    });
    const setup = await setupProjectWithUsers({
      prefix: 'orgdenial',
      policyActions: ['secrets:*'],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    ownerToken = setup.userToken;
    const group = await admin()
      .post('/api/v1/organizations')
      .send({ name: 'Denied', owner_id: setup.userId });
    expect(group.status).toBe(201);
    organizationId = group.body.id;
    const policy = await authenticatedTestClient(ownerToken)
      .post('/api/v1/policies')
      .send({
        organization_id: organizationId,
        document: {
          statement: [{ effect: 'Allow', action: ['secrets:ListSecrets'] }],
        },
      });
    expect(policy.status).toBe(201);
    policyId = policy.body.id;
    const control = await admin()
      .post('/api/v1/policies')
      .send({
        document: {
          statement: [
            { effect: 'Allow', action: ['*'] },
            {
              effect: 'Deny',
              action: ['organizations:UpdatePolicy'],
              denial: DENIAL,
            },
            { effect: 'Deny', action: ['organizations:DeletePolicy'] },
          ],
        },
      });
    expect(control.status).toBe(201);
    const attached = await admin()
      .patch(`/api/v1/organizations/${organizationId}`)
      .send({ control_policy_ids: [control.body.id] });
    expect(attached.status).toBe(200);
  });

  afterAll(() => {
    declareDenialCodes({ codes: new Map() });
  });

  test("answers the Deny's declared code", async () => {
    const res = await authenticatedTestClient(ownerToken)
      .put(`/api/v1/policies/${policyId}`)
      .send({
        document: {
          statement: [{ effect: 'Allow', action: ['secrets:GetSecret'] }],
        },
      });

    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: CODE,
      message: DENIAL.message,
      hint: HINT,
      meta: {
        feature: 'organization_policies',
        action: 'organizations:UpdatePolicy',
        denied_by: { type: 'organization', id: organizationId },
      },
    });
  });

  test('a Deny with no denial still answers FORBIDDEN', async () => {
    const res = await authenticatedTestClient(ownerToken).delete(
      `/api/v1/policies/${policyId}`
    );

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(res.body.error.message).toContain('organizations:DeletePolicy');
  });
});
