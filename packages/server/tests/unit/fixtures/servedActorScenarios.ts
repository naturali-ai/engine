const TAGS = { team: 'support' };

/** What the scenarios act on: one person's items, and the project's own. */
export type PersonItems = {
  actor_id: string;
  session_id: string;
  conversation_id: string;
  document_id: string;
  file_id: string;
  case_id: string;
  decision_id: string;
  generation_id: string;
  trace_id: string;
  memory_id: string;
  actor_group_id: string;
  address_id: string;
  external_id: string;
  actor_token_id: string;
  access_token: string;
  refresh_token: string;
  exception_id: string;
  oauth_connection_id: string;
  orchestration_run_id: string;
  usage_event_id: string;
  subscription_id: string;
};

export type ProjectItems = {
  project_id: string;
  ai_provider_id: string;
  agent_id: string;
  playbook_id: string;
  memory_store_id: string;
  dataset_id: string;
  tool_id: string;
  oauth_client_id: string;
  orchestration_id: string;
};

type Named = { theirs: PersonItems; project: ProjectItems };
type Fields = Record<string, unknown>;
type Request = { query?: Fields; body?: Fields };

/**
 * How an operation answers a request serving actor A that reaches for actor
 * B's item: the path always names B's.
 */
export type Scenario = {
  request: (items: Named) => Request;
  answers:
    | { is: 'refused'; status: number; code: string }
    /** `200`, holding A's item of this kind and nothing of B's. */
    | { is: 'narrowed'; to: keyof PersonItems }
    /** A success naming nothing of B's. */
    | { is: 'own' };
};

const refused = (
  status: number,
  code: string,
  request: Scenario['request'] = () => {
    return {};
  }
): Scenario => {
  return { request, answers: { is: 'refused', status, code } };
};

/** B's item is `404`, as one that does not exist. */
const hidden = (body?: Fields): Scenario => {
  return refused(404, 'RESOURCE_NOT_FOUND', () => {
    return { body };
  });
};

/** System tags are an unrestricted credential's to write. */
const operatorOnly = refused(403, 'ADMIN_CREDENTIAL_REQUIRED', () => {
  return { body: TAGS };
});

/** Naming B as the owner of a new item is refused. */
const mismatch = (body: (items: Named) => Fields): Scenario => {
  return refused(400, 'ACTOR_MISMATCH', (items) => {
    return { body: { ...body(items), actor_id: items.theirs.actor_id } };
  });
};

/** The operation acts for whom it serves: its body takes no actor. */
const takesNoActor = (body: Fields): Scenario => {
  return refused(400, 'VALIDATION_FAILED', ({ theirs }) => {
    return { body: { ...body, actor_id: theirs.actor_id } };
  });
};

const narrowed = (
  to: keyof PersonItems,
  request: Scenario['request'] = () => {
    return {};
  }
): Scenario => {
  return { request, answers: { is: 'narrowed', to } };
};

/** The refusal of an item its module names by a code of its own. */
const hiddenAs = (code: string, body?: Fields): Scenario => {
  return refused(404, code, () => {
    return { body };
  });
};
const hiddenException = hiddenAs('EXCEPTION_NOT_FOUND');
const hiddenRun = hiddenAs('ORCHESTRATION_RUN_NOT_FOUND');

const EMAIL = 'someone-else@example.com';

const inStore: Scenario['request'] = ({ project }) => {
  return { query: { memory_store_id: project.memory_store_id } };
};

const SYSTEM_CONVERSATIONS = '/.system/conversations/';

/** The turns the engine filed, of which a listing answers A's own. */
const amongTurns: Scenario['request'] = ({ project }) => {
  return {
    query: {
      project_id: project.project_id,
      path_prefix: SYSTEM_CONVERSATIONS,
    },
  };
};

/**
 * One scenario per operation declared `own`, by `operationId`
 * (`tests/harness/servedActorDeclaration.test.mjs` fails on one missing).
 */
export const SCENARIOS: Readonly<Record<string, Scenario>> = {
  verifyActorSignInCode: refused(401, 'INVALID_TOKEN', () => {
    return {
      body: { email: EMAIL, code: '000000', audience: 'https://a.example' },
    };
  }),
  redeemActorSignInCode: refused(401, 'INVALID_TOKEN', () => {
    return { body: { email: EMAIL, code: '000000' } };
  }),
  sendActorLinkCode: takesNoActor({ email: EMAIL }),
  verifyActorLinkCode: takesNoActor({ email: EMAIL, code: '000000' }),
  createActorChannelLinkCode: takesNoActor({ channel_id: 'chn_any' }),
  verifyOauthSignIn: refused(400, 'OAUTH_SIGN_IN_CODE_INVALID', () => {
    return { body: { sign_in_code: 'unknown', audience: 'https://a.example' } };
  }),
  redeemOauthSignIn: refused(400, 'OAUTH_SIGN_IN_CODE_INVALID', () => {
    return { body: { sign_in_code: 'unknown' } };
  }),

  listActors: narrowed('actor_id'),
  createActor: refused(
    409,
    'IDENTITY_ALREADY_LINKED',
    ({ theirs, project }) => {
      return {
        body: {
          project_id: project.project_id,
          name: 'theirs',
          external_id: theirs.external_id,
        },
      };
    }
  ),
  getActor: hidden(),
  updateActor: hidden({ name: 'taken' }),
  deleteActor: hidden(),
  getActorTags: hidden(),
  replaceActorTags: hidden(TAGS),
  mergeActorTags: hidden(TAGS),
  replaceActorSystemTags: operatorOnly,
  mergeActorSystemTags: operatorOnly,
  listActorIdentities: hidden(),
  linkActorIdentity: hidden({ identity: 'login:person-new' }),
  unlinkActorIdentity: hidden(),

  listActorTokens: narrowed('actor_token_id'),
  createActorToken: refused(403, 'CREDENTIAL_NARROWED', ({ theirs }) => {
    return {
      body: {
        actor_id: theirs.actor_id,
        audience: 'https://a.example',
        policy_ids: ['pol_any'],
      },
    };
  }),
  refreshActorToken: refused(401, 'ACTOR_TOKEN_INVALID', ({ theirs }) => {
    return { body: { refresh_token: theirs.refresh_token } };
  }),
  deleteActorToken: hidden(),

  listExceptions: narrowed('exception_id'),
  getException: hiddenException,
  acknowledgeException: hiddenException,
  resolveException: hiddenAs('EXCEPTION_NOT_FOUND', { note: 'taken' }),

  listOauthConnections: narrowed('oauth_connection_id'),
  createOauthConnection: mismatch(({ project }) => {
    return { oauth_client_id: project.oauth_client_id };
  }),
  getOauthConnection: hidden(),
  deleteOauthConnection: hidden(),

  listOrchestrationRuns: narrowed('orchestration_run_id'),
  startOrchestrationRun: mismatch(({ project }) => {
    return { orchestration_id: project.orchestration_id };
  }),
  getOrchestrationRun: hiddenRun,
  listOrchestrationRunNodeExecutions: hiddenRun,
  cancelOrchestrationRun: hiddenRun,
  pauseOrchestrationRun: hiddenRun,
  resumeOrchestrationRun: hiddenRun,

  listUsageEvents: narrowed('usage_event_id'),
  getUsageAggregate: {
    request: ({ theirs, project }) => {
      return {
        query: {
          project_id: project.project_id,
          from: '2020-01-01T00:00:00Z',
          to: '2100-01-01T00:00:00Z',
          group_by: 'actor',
          actor_id: theirs.actor_id,
        },
      };
    },
    answers: { is: 'refused', status: 400, code: 'ACTOR_MISMATCH' },
  },
  getUsageReceipt: refused(404, 'RESOURCE_NOT_FOUND', ({ theirs }) => {
    return { query: { generation_id: theirs.generation_id } };
  }),

  callTool: mismatch(() => {
    return { input: {} };
  }),
  createAgentGeneration: refused(404, 'RESOURCE_NOT_FOUND', ({ theirs }) => {
    return {
      body: {
        messages: [{ role: 'user', content: 'hi' }],
        trace_id: theirs.trace_id,
      },
    };
  }),
  ingestDocument: mismatch(({ project }) => {
    return { project_id: project.project_id, file_id: 'file_any' };
  }),
  reingestDocument: hidden({}),

  listDocuments: narrowed('document_id', amongTurns),
  exportDocuments: narrowed('document_id', amongTurns),
  getDocument: hidden(),
  updateDocument: hidden({ title: 'taken' }),
  deleteDocument: hidden(),
  listDocumentRelations: hidden(),
  createDocumentRelation: hidden({
    type: 'supersedes',
    to_document_id: 'doc_any',
  }),
  deleteDocumentRelation: hidden(),
  getDocumentStatus: hidden(),
  withdrawDocument: hidden({}),
  listDocumentVersions: hidden(),
  getDocumentVersion: hidden(),
  restoreDocumentVersion: hidden({}),
  getDocumentTags: hidden(),
  replaceDocumentTags: hidden(TAGS),
  mergeDocumentTags: hidden(TAGS),
  replaceDocumentSystemTags: operatorOnly,
  mergeDocumentSystemTags: operatorOnly,

  listFiles: narrowed('file_id', amongTurns),
  getFile: hidden(),
  deleteFile: hidden(),
  downloadFile: hidden(),
  downloadFileBase64: hidden(),
  updateFileMetadata: hidden({ metadata: { a: 'b' } }),
  getFileTags: hidden(),
  replaceFileTags: hidden(TAGS),
  mergeFileTags: hidden(TAGS),
  replaceFileSystemTags: operatorOnly,
  mergeFileSystemTags: operatorOnly,

  createChatCompletion: refused(
    404,
    'RESOURCE_NOT_FOUND',
    ({ theirs, project }) => {
      return {
        body: {
          ai_provider_id: project.ai_provider_id,
          messages: [{ role: 'user', document_id: theirs.document_id }],
        },
      };
    }
  ),

  listActorGroups: narrowed('actor_group_id'),
  createActorGroup: {
    request: () => {
      return { body: { name: 'mine' } };
    },
    answers: { is: 'own' },
  },
  getActorGroup: hidden(),
  updateActorGroup: hidden({ name: 'taken' }),
  deleteActorGroup: hidden(),
  listActorGroupMembers: hidden(),
  putActorGroupMember: hidden({ role: 'admin' }),
  removeActorGroupMember: hidden(),

  listSubscriptions: narrowed('subscription_id'),
  getSubscription: hidden(),
  getSubscriptionEntitlements: refused(
    400,
    'ACTOR_MISMATCH',
    ({ theirs, project }) => {
      return {
        query: { project_id: project.project_id, actor_id: theirs.actor_id },
      };
    }
  ),

  listAddresses: narrowed('address_id'),
  createAddress: refused(403, 'ADDRESS_LINK_REQUIRED', ({ theirs }) => {
    return {
      body: { identifier: 'telegram:dm:1', actor_id: theirs.actor_id },
    };
  }),
  getAddress: hidden(),
  updateAddress: hidden({ display_name: 'taken' }),
  deleteAddress: hidden(),

  listConversations: narrowed('conversation_id'),
  createConversation: mismatch(() => {
    return { name: 'theirs' };
  }),
  getConversation: hidden(),
  updateConversation: hidden({ name: 'taken' }),
  deleteConversation: hidden(),
  listConversationMessages: hidden(),
  addConversationMessage: hidden({ message: 'hi', role: 'user' }),
  generateConversationMessage: hidden({ agent_id: 'agt_any' }),
  removeConversationMessage: hidden(),
  getConversationTags: hidden(),
  replaceConversationTags: hidden(TAGS),
  mergeConversationTags: hidden(TAGS),
  replaceConversationSystemTags: operatorOnly,
  mergeConversationSystemTags: operatorOnly,

  listDecisions: narrowed('decision_id'),
  listDecisionRecurrences: {
    request: () => {
      return { query: { min_count: 1 } };
    },
    answers: { is: 'own' },
  },
  getDecision: hidden(),
  answerDecision: hidden({ answers: [{ name: 'approval', approved: true }] }),
  cancelDecision: hidden(),

  submitAgentToolOutputs: refused(404, 'GENERATION_NOT_FOUND', () => {
    return { body: { tool_outputs: [{ tool_call_id: 'c', output: 'x' }] } };
  }),
  createDatasetItemFromGeneration: refused(
    404,
    'GENERATION_NOT_FOUND',
    ({ theirs }) => {
      return { body: { generation_id: theirs.generation_id } };
    }
  ),
  listGenerations: narrowed('generation_id'),
  getGeneration: hidden(),
  updateGeneration: hidden({ metadata: { a: 'b' } }),
  purgeGenerationContent: hidden(),
  listGenerationMemoryAssertions: hidden(),
  getGenerationTranscript: hidden(),
  listGenerationEvents: hidden(),
  listTraces: narrowed('trace_id'),
  getTrace: hidden(),
  getTraceTree: hidden(),
  purgeTraceContent: hidden(),

  searchKnowledge: narrowed('memory_id', ({ project }) => {
    return {
      body: {
        project_id: project.project_id,
        query: 'the fact',
        include_memories: true,
        include_documents: false,
        memory_store_ids: [project.memory_store_id],
      },
    };
  }),
  listMemories: narrowed('memory_id', inStore),
  createMemory: mismatch(({ project }) => {
    return { memory_store_id: project.memory_store_id, content: 'theirs' };
  }),
  getMemory: hidden(),
  updateMemory: hidden({ content: 'taken' }),
  deleteMemory: hidden(),
  retractMemory: hidden({}),
  listMemoryAssertions: hidden(),
  getMemoryTags: hidden(),
  replaceMemoryTags: hidden(TAGS),
  mergeMemoryTags: hidden(TAGS),
  replaceMemorySystemTags: operatorOnly,
  mergeMemorySystemTags: operatorOnly,
  listMemoryStoreAssertions: narrowed('memory_id'),
  exportMemories: narrowed('memory_id'),

  searchPlaybookKnowledge: narrowed('document_id', () => {
    return { body: { limit: 50 } };
  }),
  createPlaybookCase: mismatch(() => {
    return { subject: 'theirs' };
  }),
  listPlaybookCases: narrowed('case_id'),
  getPlaybookCase: hidden(),
  deletePlaybookCase: hidden(),
  writePlaybookCaseInputs: hidden({
    inputs: [
      { node_id: 'revenue', name: 'amount', value: 1, expected_revision: null },
    ],
  }),
  getPlaybookCaseMissing: hidden(),
  searchPlaybookCaseKnowledge: hidden({ node_id: 'revenue' }),
  listPlaybookCaseEntries: hidden(),
  runPlaybookCaseNode: hidden({}),
  listPlaybookCaseExecutions: hidden(),
  getPlaybookCaseExecution: hidden(),
  exportPlaybookCaseNode: hidden({}),
  listPlaybookCaseExports: hidden(),
  getPlaybookCaseExport: hidden(),
  upgradePlaybookCase: hidden({}),
  listPlaybookCaseUpgrades: hidden(),
  pausePlaybookCase: hidden(),
  resumePlaybookCase: hidden(),

  listSessions: narrowed('session_id'),
  createSession: mismatch(({ project }) => {
    return { agent_id: project.agent_id };
  }),
  getSession: hidden(),
  updateSession: hidden({ name: 'taken' }),
  deleteSession: hidden(),
  listSessionMessages: hidden(),
  addSessionMessage: hidden({ message: 'hi' }),
  generateSessionResponse: hidden({}),
  submitSessionToolOutputs: hidden({
    generation_id: 'gen_any',
    tool_outputs: [{ tool_call_id: 'c', output: 'x' }],
  }),
  forkSession: hidden({}),
  listSessionForks: hidden(),
  getSessionTags: hidden(),
  replaceSessionTags: hidden(TAGS),
  mergeSessionTags: hidden(TAGS),
  replaceSessionSystemTags: operatorOnly,
  mergeSessionSystemTags: operatorOnly,
};
