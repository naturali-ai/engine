// Deterministic `tool_choice` shim in front of Ollama.
//
// Ollama's OpenAI-compatible endpoint does not implement `tool_choice` and drops
// it silently, so a forcing agent gets no forcing at all — whether a run pauses
// on a client tool depends on whether `qwen2.5:0.5b` volunteers one.
//
// This implements exactly that missing field, for the tools in
// `TOOL_CHOICE_TOOLS`, and nothing else:
//
//   * forcing an allowlisted tool → a synthesized `tool_calls` response; the
//     model is never called, so the forced call is deterministic.
//   * forcing one the request does not offer → `400`. That is a wiring break,
//     and forwarding it moves the flake downstream, where it no longer looks
//     like one.
//   * everything else is forwarded to Ollama verbatim.
//
// Every request asking for forcing logs its outcome, so a downstream failure can
// be attributed without guessing. A forced tool whose arguments only the model
// can fill stays off the allowlist and runs against the real model.
//
// The model backend of the smoke and tutorials stacks under
// `MODEL_BACKEND=ollama` (tests/docker-compose.ollama.yml).
import { createServer } from 'node:http';

import {
  readBody,
  sendChatCompletion,
  sendJson,
} from './chatCompletionWire.mjs';
import {
  buildToolArguments,
  forcedToolName,
  isUnforced,
  lastUserText,
  toolCall,
} from './toolCalls.mjs';

const CHAT_COMPLETIONS_PATH = /\/chat\/completions$/;

const offeredNames = (tools) => {
  return tools.map((tool) => {
    return tool?.function?.name;
  });
};

/** A `tool_choice` that names its tool: force it, refuse it, or forward it. */
const decideNamed = (args) => {
  const { name, allowlisted, offeredTools, toolNames } = args;
  const match = allowlisted.find((tool) => {
    return tool.function.name === name;
  });
  if (match) {
    return { kind: 'force', tool: match.function };
  }

  if (toolNames.has(name)) {
    return {
      kind: 'reject',
      message:
        `tool_choice forces "${name}", which is allowlisted for deterministic ` +
        `forcing, but the request offers no such tool (offered: ` +
        `${offeredNames(offeredTools).join(', ') || 'none'}). ` +
        `Forwarding this to the model would make the result nondeterministic, ` +
        `so it is rejected instead.`,
    };
  }

  return { kind: 'forward' };
};

/**
 * Decides what to do with one chat completion, as a tagged result:
 *
 *   {kind:'force',   tool}    — synthesize the call, never touch the model
 *   {kind:'forward'}          — send it upstream unchanged
 *   {kind:'reject',  message} — 400; the request is misconfigured
 *
 * `toolNames` is an allowlist. The AI SDK enforces `tool_choice`, so an unlisted
 * forced tool the model declines fails the generation: a flow that must reach
 * its next step belongs on the list even when an argument is the model's (the
 * tutorials' sonnet tools).
 * A tool whose parameters are all pinned by `preset_parameters` is free either
 * way: the model sees an empty schema, so the synthesized call carries the same
 * empty arguments a real one would.
 *
 * The `reject` case exists because this shim's only purpose is to make a forced
 * **allowlisted** call deterministic. If such a call arrives and the tool is not
 * in `tools`, something upstream is misconfigured — and forwarding would hand
 * the outcome back to the sandbox model, turning the step into a coin flip with
 * no trace of why. Fail closed so a wiring break reads as a wiring break rather
 * than as a flaky assertion three steps later.
 */
const resolveDecision = (args) => {
  const { body, toolNames } = args;
  const toolChoice = body?.tool_choice;
  if (isUnforced(toolChoice)) {
    return { kind: 'forward' };
  }

  const offeredTools = Array.isArray(body?.tools) ? body.tools : [];
  const allowlisted = offeredTools.filter((tool) => {
    return tool?.function?.name && toolNames.has(tool.function.name);
  });

  if (toolChoice === 'required') {
    // "required" names no tool, so it is only unambiguous when the request
    // offers exactly one — and that one has to be allowlisted. Anything else is
    // a genuine model decision, not a misconfiguration, so it forwards.
    return offeredTools.length === 1 && allowlisted.length === 1
      ? { kind: 'force', tool: allowlisted[0].function }
      : { kind: 'forward' };
  }

  const name = forcedToolName(toolChoice);
  if (!name) {
    return { kind: 'forward' };
  }

  return decideNamed({ name, allowlisted, offeredTools, toolNames });
};

const describeOutcome = (decision) => {
  if (decision.kind === 'force') return `forced ${decision.tool.name}`;
  if (decision.kind === 'reject') return 'REJECTED (400)';
  return 'forwarded to model (not allowlisted)';
};

/**
 * Logs one line per request that *asked* for forcing, whatever the outcome.
 *
 * A request with no `tool_choice` (or `"auto"` / `"none"`) is the overwhelming
 * majority and says nothing, so it stays silent — but every forcing request is
 * recorded with what it asked for and what happened. Without this, a CI failure
 * three steps downstream ("the run completed instead of pausing") leaves no way
 * to tell whether forcing was requested, whether it was honored, or whether the
 * request reached this proxy at all.
 */
const logDecision = (args) => {
  const { body, decision } = args;
  const toolChoice = body?.tool_choice;
  if (isUnforced(toolChoice)) {
    return;
  }

  const asked =
    toolChoice === 'required'
      ? 'required'
      : (forcedToolName(toolChoice) ?? '?');
  const offered =
    offeredNames(Array.isArray(body?.tools) ? body.tools : [])
      .filter(Boolean)
      .join(', ') || 'none';

  console.log(
    `[tool-choice-proxy] tool_choice=${asked} offered=[${offered}] ` +
      `model=${body?.model} → ${describeOutcome(decision)}`
  );
};

const sendForcedToolCall = (args) => {
  const { res, body, forcedTool } = args;
  const call = toolCall({
    name: forcedTool.name,
    input: buildToolArguments({
      parameters: forcedTool.parameters,
      text: lastUserText(body.messages),
    }),
  });
  sendChatCompletion({
    res,
    body,
    message: { tool_calls: [call] },
    finishReason: 'tool_calls',
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  });
};

const forward = async (args) => {
  const { req, res, body, upstreamBaseUrl } = args;
  const headers = { ...req.headers };
  delete headers.host;
  delete headers['content-length'];
  delete headers.connection;

  const upstream = await fetch(`${upstreamBaseUrl}${req.url}`, {
    method: req.method,
    headers,
    body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
    duplex: 'half',
  });

  const responseHeaders = {};
  for (const [key, value] of upstream.headers.entries()) {
    if (key !== 'content-encoding' && key !== 'transfer-encoding') {
      responseHeaders[key] = value;
    }
  }
  res.writeHead(upstream.status, responseHeaders);
  if (!upstream.body) {
    res.end();
    return;
  }
  for await (const chunk of upstream.body) {
    res.write(chunk);
  }
  res.end();
};

/**
 * Creates the proxy server.
 *
 * - `upstreamBaseUrl` — the real Ollama origin, e.g. `http://ollama:11434`. The
 *   OpenAI-compatible routes live under `/v1` there, and the incoming path is
 *   preserved as-is when forwarding.
 * - `toolNames` — tools whose forcing is honored deterministically. Anything not
 *   listed goes to the model untouched, so the default (no list) is a pure
 *   pass-through proxy.
 * - `maxCompletionTokens` — optional output-token cap injected as `max_tokens`
 *   into every forwarded chat completion (a caller-set value below the cap is
 *   kept). Unset = bodies are forwarded verbatim.
 */
export const createToolChoiceProxy = (args) => {
  const { upstreamBaseUrl, maxCompletionTokens } = args;
  const toolNames = new Set(args.toolNames ?? []);

  return createServer((req, res) => {
    (async () => {
      const url = req.url ?? '/';

      if (url === '/health') {
        sendJson(res, 200, { status: 'ok' });
        return;
      }

      const rawBody = await readBody(req);

      if (
        req.method !== 'POST' ||
        !CHAT_COMPLETIONS_PATH.test(url.split('?')[0])
      ) {
        await forward({ req, res, body: rawBody, upstreamBaseUrl });
        return;
      }

      let body;
      try {
        body = JSON.parse(rawBody.toString('utf8'));
      } catch {
        await forward({ req, res, body: rawBody, upstreamBaseUrl });
        return;
      }

      const decision = resolveDecision({ body, toolNames });
      logDecision({ body, decision });

      if (decision.kind === 'reject') {
        sendJson(res, 400, {
          error: { message: `[tool-choice-proxy] ${decision.message}` },
        });
        return;
      }

      if (decision.kind === 'forward') {
        // Agents carry no max_tokens field, so nothing else bounds how many
        // tokens the model emits per completion — the dominant, and wildly
        // variable, cost of the CI suites. Cap it here, at the provider
        // boundary; a caller-set value below the cap is respected.
        if (maxCompletionTokens) {
          body.max_tokens = Math.min(
            body.max_tokens ?? maxCompletionTokens,
            maxCompletionTokens
          );
          await forward({
            req,
            res,
            body: Buffer.from(JSON.stringify(body)),
            upstreamBaseUrl,
          });
          return;
        }
        await forward({ req, res, body: rawBody, upstreamBaseUrl });
        return;
      }

      sendForcedToolCall({ res, body, forcedTool: decision.tool });
    })().catch((error) => {
      console.error('[tool-choice-proxy] error', error);
      if (!res.headersSent) {
        sendJson(res, 502, { error: { message: String(error) } });
        return;
      }
      res.end();
    });
  });
};

const isMain = process.argv[1] === new URL(import.meta.url).pathname;

if (isMain) {
  const port = Number(process.env.PORT ?? 11434);
  const upstreamBaseUrl = process.env.OLLAMA_UPSTREAM_URL;
  // Comma-separated tool names whose forcing is honored, e.g.
  // TOOL_CHOICE_TOOLS='get_order_status,get_weather'. Unset = pass-through only.
  const toolNames = (process.env.TOOL_CHOICE_TOOLS ?? '')
    .split(',')
    .map((name) => {
      return name.trim();
    })
    .filter(Boolean);
  // Output-token cap injected into every forwarded chat completion, e.g.
  // MAX_COMPLETION_TOKENS=256. Unset = no cap.
  const maxCompletionTokens =
    Number(process.env.MAX_COMPLETION_TOKENS) || undefined;
  if (!upstreamBaseUrl) {
    console.error('OLLAMA_UPSTREAM_URL is required');
    process.exit(1);
  }
  createToolChoiceProxy({
    upstreamBaseUrl,
    toolNames,
    maxCompletionTokens,
  }).listen(port, () => {
    console.log(
      `[tool-choice-proxy] listening on :${port} → ${upstreamBaseUrl} ` +
        `(forcing: ${toolNames.join(', ') || 'none'}; ` +
        `max_tokens cap: ${maxCompletionTokens ?? 'none'})`
    );
  });
}
