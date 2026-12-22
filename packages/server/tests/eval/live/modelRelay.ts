import type {
  ChatReply,
  ChatRequest,
  ScriptedToolCall,
} from '../../unit/fixtures/chatCompletionStub';

/**
 * Answers a local engine's model requests with a real model, through an agent
 * of a naturali project: the system messages become the agent's instructions
 * and each tool a `client` tool, so the calls come back for the local engine
 * to run on its own database. Everything it creates is deleted by `close`.
 *
 * A conversation's earlier tool calls have no place in a generation's
 * `messages`: the model sees the text of earlier turns only.
 */
const API_URL = process.env.NATURALI_API_URL ?? 'https://api.naturali.ai';

export const requiredEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set to run a live scenario.`);
  return value;
};

type PendingCall = { id: string; name: string; args: Record<string, unknown> };

type Generation = {
  id: string;
  status: 'completed' | 'requires_action';
  output?: { content: string; object?: unknown };
  required_action?: {
    tool_calls: Array<Record<string, unknown>>;
  };
};

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part: { type?: string; text?: string }) => {
      return part.type === 'text' && part.text ? [part.text] : [];
    })
    .join('\n');
};

const pendingCallsOf = (generation: Generation): PendingCall[] => {
  return (generation.required_action?.tool_calls ?? []).map((call) => {
    const { id, name, tool_name, args, arguments: input } = call;
    return {
      id: String(id),
      name: String(name ?? tool_name),
      args: (args ?? input ?? {}) as Record<string, unknown>,
    };
  });
};

const systemTextOf = (request: ChatRequest): string => {
  return request.messages
    .filter(({ role }) => {
      return role === 'system';
    })
    .map(({ content }) => {
      return textOf(content);
    })
    .join('\n\n');
};

const spokenTurnsOf = (request: ChatRequest) => {
  return request.messages.flatMap(({ role, content }) => {
    const text = textOf(content);
    return (role === 'user' || role === 'assistant') && text
      ? [{ role, content: text }]
      : [];
  });
};

/** The project's API, and what the relay created in it, for `close`. */
const createRelayApi = () => {
  const token = requiredEnv('NATURALI_TOKEN');
  const aiProviderId = requiredEnv('NATURALI_AI_PROVIDER_ID');
  const project = `${API_URL}/v1/projects/${requiredEnv('NATURALI_PROJECT_ID')}`;
  const runId = crypto.randomUUID().slice(0, 8);
  const agentIds: string[] = [];
  const tools = new Map<string, Promise<string>>();

  const call = async <T>(request: {
    method: string;
    path: string;
    body?: unknown;
  }): Promise<T> => {
    const res = await fetch(`${project}${request.path}`, {
      method: request.method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      ...(request.body !== undefined && { body: JSON.stringify(request.body) }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `${request.method} ${request.path} answered ${res.status}: ${text}`
      );
    }
    return (text ? JSON.parse(text) : undefined) as T;
  };

  const createAgent = async (body: Record<string, unknown>) => {
    const agent = await call<{ id: string }>({
      method: 'POST',
      path: '/agents',
      body: {
        name: `live-${runId}-${agentIds.length}`,
        ai_provider_id: aiProviderId,
        ...body,
      },
    });
    agentIds.push(agent.id);
    return agent.id;
  };

  const clientTool = (tool: NonNullable<ChatRequest['tools']>[number]) => {
    const { name, description, parameters } = tool.function;
    const known = tools.get(name);
    if (known) return known;
    const created = call<{ id: string }>({
      method: 'POST',
      path: '/tools',
      body: { name, type: 'client', description, parameters },
    }).then(({ id }) => {
      return id;
    });
    tools.set(name, created);
    return created;
  };

  const close = async (): Promise<void> => {
    for (const id of agentIds) {
      await call({ method: 'DELETE', path: `/agents/${id}?force=true` });
    }
    for (const id of await Promise.all(tools.values())) {
      await call({ method: 'DELETE', path: `/tools/${id}` });
    }
  };

  return { call, createAgent, clientTool, close };
};

/** One question to a model that answers in `schema`. */
const createAsk = ({
  call,
  createAgent,
}: ReturnType<typeof createRelayApi>) => {
  return async <T>(question: {
    model: string;
    instructions: string;
    input: string;
    schema: object;
  }): Promise<T> => {
    const agentId = await createAgent({
      model: question.model,
      instructions: question.instructions,
      output_schema: question.schema,
    });
    const generation = await call<Generation>({
      method: 'POST',
      path: `/agents/${agentId}/generate?wait=true`,
      body: { messages: [{ role: 'user', content: question.input }] },
    });
    return generation.output?.object as T;
  };
};

export const createModelRelay = (args: { model: string }) => {
  const api = createRelayApi();
  const { call, createAgent, clientTool, close } = api;
  const paused = new Map<string, { agentId: string; generationId: string }>();

  const replyOf = (read: {
    agentId: string;
    generation: Generation;
  }): ChatReply => {
    const { agentId, generation } = read;
    if (generation.status === 'completed') {
      return { content: generation.output?.content ?? '' };
    }
    const toolCalls: ScriptedToolCall[] = pendingCallsOf(generation).map(
      ({ id, name, args: input }) => {
        paused.set(id, { agentId, generationId: generation.id });
        return { id, name, arguments: input };
      }
    );
    return { toolCalls };
  };

  const resume = async (request: ChatRequest): Promise<ChatReply> => {
    const results = request.messages.filter((message) => {
      return message.role === 'tool' && paused.has(message.tool_call_id ?? '');
    });
    const held = paused.get(results[0]?.tool_call_id ?? '');
    if (!held) throw new Error('A tool result answers no paused generation.');
    for (const result of results) paused.delete(result.tool_call_id ?? '');
    const generation = await call<Generation>({
      method: 'POST',
      path: `/agents/${held.agentId}/generate/${held.generationId}/tool-outputs`,
      body: {
        tool_outputs: results.map((result) => {
          return {
            tool_call_id: result.tool_call_id,
            output: textOf(result.content),
          };
        }),
      },
    });
    return replyOf({ agentId: held.agentId, generation });
  };

  const start = async (request: ChatRequest): Promise<ChatReply> => {
    const toolIds = await Promise.all((request.tools ?? []).map(clientTool));
    const agentId = await createAgent({
      model: args.model,
      instructions: systemTextOf(request),
      tool_bindings: toolIds.map((tool_id) => {
        return { tool_id };
      }),
    });
    const generation = await call<Generation>({
      method: 'POST',
      path: `/agents/${agentId}/generate?wait=true`,
      body: {
        messages: spokenTurnsOf(request),
      },
    });
    return replyOf({ agentId, generation });
  };

  return {
    /** A failed relay fails the turn at once, as a provider's refusal does. */
    reply: async (request: ChatRequest): Promise<ChatReply> => {
      try {
        return request.messages.at(-1)?.role === 'tool'
          ? await resume(request)
          : await start(request);
      } catch (error) {
        return { error: String(error) };
      }
    },

    ask: createAsk(api),
    close,
  };
};
