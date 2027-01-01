import { applyFormationConditions } from 'src/lib/formationsConditions';
import { conditionErrors } from 'src/lib/formationsConditionsValidation';
import type { FormationTemplate } from 'src/lib/formationsTypes';

const template = (): FormationTemplate => {
  return {
    parameters: {
      ClientId: { type: 'string', default: '' },
      Mode: { type: 'string', default: 'basic' },
    },
    conditions: {
      HasClient: { not: { equals: [{ param: 'ClientId' }, ''] } },
      Full: {
        and: [
          { condition: 'HasClient' },
          { equals: [{ param: 'Mode' }, 'full'] },
        ],
      },
    },
    resources: {
      Store: { type: 'memory_store', properties: { name: 'store' } },
      Client: {
        type: 'oauth_client',
        condition: 'HasClient',
        properties: { name: 'linkedin', client_id: { param: 'ClientId' } },
      },
      ClientTool: {
        type: 'tool',
        condition: 'HasClient',
        properties: {
          name: 'me',
          auth: { oauth_client_id: { ref: 'Client' } },
        },
      },
      Agent: {
        type: 'agent',
        depends_on: ['ClientTool', 'Store'],
        properties: {
          name: 'coach',
          tool_bindings: [
            { tool_id: { ref: 'ClientTool' } },
            { tool_id: { ref: 'Store' } },
          ],
          note: { sub: 'store ${Store}' },
          srns: [{ srn: 'Client' }, { srn: 'Store' }],
        },
      },
    },
    outputs: {
      client_id: { ref: 'Client' },
      store_id: { ref: 'Store' },
    },
  } as unknown as FormationTemplate;
};

describe('applyFormationConditions', () => {
  test('leaves out what a false condition guards, and every list entry and output naming it', () => {
    const applied = applyFormationConditions({ template: template() });
    expect(Object.keys(applied.template.resources)).toEqual(['Store', 'Agent']);
    expect(applied.leftOut).toEqual([
      { logicalId: 'Client', condition: 'HasClient' },
      { logicalId: 'ClientTool', condition: 'HasClient' },
    ]);
    const agent = applied.template.resources.Agent;
    expect(agent.depends_on).toEqual(['Store']);
    expect(agent.properties.tool_bindings).toEqual([
      { tool_id: { ref: 'Store' } },
    ]);
    expect(agent.properties.srns).toEqual([{ srn: 'Store' }]);
    expect(agent.properties.note).toEqual({ sub: 'store ${Store}' });
    expect(applied.template.outputs).toEqual({ store_id: { ref: 'Store' } });
    expect(applied.template).not.toHaveProperty('conditions');
  });

  test('keeps it all when the condition holds, without the condition keys', () => {
    const applied = applyFormationConditions({
      template: template(),
      parameters: { ClientId: 'abc' },
    });
    expect(Object.keys(applied.template.resources)).toEqual([
      'Store',
      'Client',
      'ClientTool',
      'Agent',
    ]);
    expect(applied.leftOut).toEqual([]);
    expect(applied.template.resources.Client).not.toHaveProperty('condition');
    expect(
      applied.template.resources.Agent.properties.tool_bindings
    ).toHaveLength(2);
    expect(applied.template.outputs).toHaveProperty('client_id');
  });

  test('a use_previous_value parameter left out reads the value the last deploy recorded', () => {
    const tmpl = template();
    tmpl.parameters!.ClientId = { type: 'string', use_previous_value: true };
    const applied = applyFormationConditions({
      template: tmpl,
      previous: { ClientId: 'from-last-deploy' },
    });
    expect(applied.leftOut).toEqual([]);
  });

  test('and, or, not and a named condition evaluate as written', () => {
    const applied = applyFormationConditions({
      template: {
        ...template(),
        resources: {
          ...template().resources,
          Extra: {
            type: 'memory_store',
            condition: 'Full',
            properties: { name: 'extra' },
          },
        },
      } as FormationTemplate,
      parameters: { ClientId: 'abc', Mode: 'full' },
    });
    expect(applied.template.resources).toHaveProperty('Extra');
  });

  describe('each operator', () => {
    const YES = { equals: ['a', 'a'] };
    const NO = { equals: ['a', 'b'] };

    test.each([
      ['and, every operand true', { and: [YES, YES] }, true],
      ['and, one operand false', { and: [YES, NO] }, false],
      ['or, one operand true', { or: [NO, YES] }, true],
      ['or, every operand false', { or: [NO, NO] }, false],
      ['a condition that holds', { condition: 'Yes' }, true],
      ['a condition that does not hold', { condition: 'No' }, false],
    ])('%s', (_label, expression, holds) => {
      const { leftOut } = applyFormationConditions({
        template: {
          conditions: { Yes: YES, No: NO, Tested: expression },
          resources: {
            Guarded: {
              type: 'memory_store',
              condition: 'Tested',
              properties: { name: 'guarded' },
            },
          },
        },
      });
      expect(leftOut).toEqual(
        holds ? [] : [{ logicalId: 'Guarded', condition: 'Tested' }]
      );
    });
  });

  test('a list entry naming a left-out resource by ref_attr or a sub token is dropped', () => {
    const tmpl = template();
    tmpl.resources.Agent.properties.entries = [
      { ref_attr: 'Client.client_id' },
      { ref_attr: 'Store.name' },
      { sub: '${Store} then ${Client}' },
      { sub: 'only ${Store}' },
    ];
    const { resources } = applyFormationConditions({ template: tmpl }).template;
    expect(resources.Agent.properties.entries).toEqual([
      { ref_attr: 'Store.name' },
      { sub: 'only ${Store}' },
    ]);
  });

  test('a single reference to a left-out resource outside a list is refused, naming both', () => {
    const tmpl = template();
    (tmpl.resources.Store.properties as Record<string, unknown>).owner = {
      ref: 'Client',
    };
    expect(() => {
      return applyFormationConditions({ template: tmpl });
    }).toThrow(/Store.*Client.*HasClient/);
  });

  test('a template without conditions is returned as is', () => {
    const tmpl = { resources: template().resources } as FormationTemplate;
    delete tmpl.resources.Client.condition;
    delete tmpl.resources.ClientTool.condition;
    expect(applyFormationConditions({ template: tmpl }).template).toBe(tmpl);
  });
});

describe('conditionErrors', () => {
  const errorsOf = (
    conditions: unknown,
    extra: Record<string, unknown> = {}
  ) => {
    return conditionErrors({
      template: {
        parameters: {
          P: { type: 'string', default: '' },
          Secret: { type: 'string', no_echo: true, default: '' },
        },
        conditions,
        resources: {
          R: { type: 'memory_store', properties: { name: 'r' }, ...extra },
        },
      },
    }).map((error) => {
      return error.path;
    });
  };

  test('accepts the operators over literals and parameters', () => {
    expect(
      errorsOf(
        {
          A: { equals: [{ param: 'P' }, 'x'] },
          B: { or: [{ condition: 'A' }, { not: { condition: 'A' } }] },
        },
        { condition: 'B' }
      )
    ).toEqual([]);
  });

  test.each([
    ['not an object', 'yes', 'conditions'],
    ['an unknown operator', { A: { gt: [1, 2] } }, 'conditions.A'],
    ['equals with one operand', { A: { equals: ['x'] } }, 'conditions.A'],
    [
      'an undeclared parameter',
      { A: { equals: [{ param: 'Q' }, 'x'] } },
      'conditions.A',
    ],
    [
      'a no_echo parameter, whose value is never recorded',
      { A: { equals: [{ param: 'Secret' }, ''] } },
      'conditions.A',
    ],
    ['an unknown condition', { A: { condition: 'Nope' } }, 'conditions.A'],
    ['a cycle', { A: { condition: 'B' }, B: { condition: 'A' } }, 'conditions'],
  ])('refuses %s', (_label, conditions, path) => {
    expect(errorsOf(conditions)).toContain(path);
  });

  test('refuses a resource naming an undeclared condition', () => {
    expect(errorsOf({}, { condition: 'Nope' })).toEqual([
      'resources.R.condition',
    ]);
  });
});
