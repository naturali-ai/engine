import { type AuditEntry, type AuditHeader, openSupervision } from 'src/index';

import { RESTOCK_CONFIG } from './kinds';
import { at, restock, SALTS } from './supervision';

export const OTHER = `sha256s:${'0'.repeat(64)}`;

/** What changes the export of `restocked`, where it is found, and as what. */
export const ALTERED: [
  string,
  (e: AuditEntry[], h: AuditHeader) => void,
  number,
  string,
][] = [
  [
    'an edited record',
    (e) => {
      e[3].record.decision.status = 'OK';
    },
    4,
    'chain',
  ],
  [
    'a removed record',
    (e) => {
      e.splice(3, 1);
    },
    4,
    'sequence',
  ],
  [
    'two records in another order',
    (e) => {
      e.splice(3, 2, e[4], e[3]);
    },
    4,
    'sequence',
  ],
  [
    'a repeated record',
    (e) => {
      e.splice(3, 0, structuredClone(e[2]));
    },
    4,
    'sequence',
  ],
  [
    'a record after the head',
    (e, h) => {
      h.head = e[6].record.digest;
    },
    8,
    'head',
  ],
  [
    'a supervision cut at the end',
    (e) => {
      e.splice(7);
    },
    8,
    'head',
  ],
  [
    'a record of another supervision',
    (e) => {
      e[3].record.supervision_id = 'sup_2';
    },
    4,
    'sequence',
  ],
  [
    'another commitment of the config, and of its opening',
    (_, h) => {
      const config_salt = SALTS.input;
      const { supervision } = openSupervision({
        ...h,
        config: RESTOCK_CONFIG,
        config_salt,
      });
      h.config_commitment = supervision.config_commitment;
      if (h.config_salt) h.config_salt = '03'.repeat(16);
    },
    1,
    'chain',
  ],
  [
    'another kind',
    (_, h) => {
      h.kind = { ...restock, version: 3 };
    },
    1,
    'chain',
  ],
  [
    'a generation of zero',
    (e) => {
      e[3].record.generation = 0;
    },
    4,
    'sequence',
  ],
  [
    'the value of a reading',
    (e) => {
      const { body } = e[3].observations[0];
      if (body) body.value = { qty: 2 };
    },
    4,
    'input',
  ],
  [
    'the time of a reading',
    (e) => {
      const { body } = e[3].observations[0];
      if (body) body.recorded_at = at(38);
    },
    4,
    'input',
  ],
  [
    'who made a reading',
    (e) => {
      const { observer } = e[3].observations[0];
      if (observer) observer.identity = 'svc:other';
    },
    4,
    'input',
  ],
  [
    'the nature of who made a reading',
    (e) => {
      const { observer } = e[3].observations[0];
      if (observer) observer.kind = 'human';
    },
    4,
    'input',
  ],
  [
    'the input of an event',
    (e) => {
      e[5].content.input = { outcome: 'cancelled', note: 'x' };
    },
    6,
    'input',
  ],
  [
    'the id of an event',
    (e) => {
      e[5].content.event_id = null;
    },
    6,
    'input',
  ],
  [
    'an id given to the clock',
    (e) => {
      e[4].content.event_id = 'x';
    },
    5,
    'input',
  ],
  [
    'an action the supervision did not take',
    (e) => {
      e[2].content.action = { order_up_to: 1 };
    },
    3,
    'input',
  ],
  [
    'an action of another size',
    (e) => {
      e[3].content.action = { order_up_to: 1 };
    },
    4,
    'input',
  ],
  [
    'the memory after a decision',
    (e) => {
      const { memory } = e[3].content;
      if (memory) memory.open_action = 0;
    },
    4,
    'memory',
  ],
];

/** Where the sixth record starts, and what that means. */
const STAYED = { state_to: 'review_overdue', meaning: 'calls' };

/** What the sixth record says in the clear, and the kind or the course denies. */
export const DENIED: [string, (e: AuditEntry) => void][] = [
  [
    'another version of the kind',
    ({ record }) => {
      record.versions.kind.version = 7;
    },
  ],
  [
    'another config',
    ({ record }) => {
      record.versions.config_commitment = OTHER;
    },
  ],
  [
    'a state the supervision was not in',
    ({ record }) => {
      record.decision.state_from = 'normal';
    },
  ],
  [
    'a state the kind has not',
    ({ record, content }) => {
      record.decision.state_to = 'constructor';
      delete content.memory;
    },
  ],
  [
    'a memory in another state',
    ({ content, salts }) => {
      if (content.memory) content.memory.state = 'blind';
      delete salts.memory;
    },
  ],
  [
    'a status the kind has not',
    ({ record }) => {
      record.decision.status = 'nothing';
    },
  ],
  [
    'a meaning its status has not',
    ({ record }) => {
      record.decision.meaning = 'waits';
    },
  ],
  [
    'an effect of an action it did not take',
    ({ record }) => {
      record.decision.effect = 'acts';
    },
  ],
  [
    'the end of an action it did not take',
    ({ record }) => {
      record.decision.action_until = at(9999);
    },
  ],
  [
    'an event the kind has not',
    ({ record }) => {
      record.event.type = 'other';
    },
  ],
  [
    'a time in another form',
    ({ record }) => {
      record.evaluated_at = 'yesterday';
    },
  ],
  [
    'an effect that is none',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, { effect: 'bogus' });
    },
  ],
  [
    'an effect its row has not',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, { effect: 'keeps' });
    },
  ],
  [
    'a reason the kind has not',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, { reason: 'bogus' });
    },
  ],
  [
    'a reason its row has not',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, { reason: 'restocked' });
    },
  ],
  [
    'a row the kind has not',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, { rule_id: 'bogus' });
    },
  ],
  [
    'no row',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, { rule_id: null });
    },
  ],
  [
    'a hold where nothing was stopped',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, {
        status: 'HELD',
        reason: 'stopped',
        effect: 'keeps',
        ...STAYED,
      });
    },
  ],
  [
    'a close that nobody asked for',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, {
        status: 'CLOSED',
        reason: 'closed',
        rule_id: null,
        effect: 'keeps',
        ...STAYED,
      });
    },
  ],
  [
    'a wake in another form',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, { wake_at: 'soon' });
    },
  ],
  [
    'a wake at once',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, { wake_at: at(3700) });
    },
  ],
  [
    'the row of another reason',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, { rule_id: 'restocked' });
    },
  ],
  [
    'a state its row does not lead to',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, { ...STAYED });
    },
  ],
  [
    'a failure of no such reason',
    ({ record, content }) => {
      delete content.memory;
      Object.assign(record.decision, {
        status: 'CONTROL_INVALID',
        reason: 'closed',
        effect: 'keeps',
        ...STAYED,
      });
    },
  ],
  [
    'the evidence only a clock looks for',
    ({ record }) => {
      Object.assign(record.decision, {
        reason: 'restocked',
        rule_id: 'restocked',
        effect: 'confirms',
      });
    },
  ],
];
