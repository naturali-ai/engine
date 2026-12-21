import type { IsAllowedFn } from '../middleware/authProjectResolvers';
import type {
  BuiltinExecutor,
  PlaybookDefinition,
  PlaybookExecutor,
  PlaybookNode,
} from './playbookDefinition';
import {
  deciderWaitProblem,
  executorResolves,
  toolCallProblem,
  type ToolStart,
} from './playbookExecutorReferences';
import { resolveExecutor } from './playbookExecutorResolution';
import { knowledgeGrantProblems } from './playbookKnowledgeGrant';
import { throwPlaybookDefinitionProblems } from './playbookWire';
import { policiesAllow } from './policiesAllow';
import { mayStart, startCheck } from './startActions';
import type { ValidationProblem } from './validationProblems';
import { assertWriterHolds, startOf, type Writer } from './writerRule';

/**
 * What a node starts: its executor and each export's tool, with
 * the field of the node that names it.
 */
const startsOf = (
  node: PlaybookNode
): { executor: PlaybookExecutor; field: string; start: ToolStart }[] => {
  return [
    ...(node.executor
      ? [
          {
            executor: node.executor,
            field: 'executor.id',
            start: 'executor' as const,
          },
        ]
      : []),
    ...(node.transformations ?? []).map((transformation, index) => {
      return {
        executor: { type: 'tool' as const, id: transformation.tool },
        field: `transformations[${index}].tool`,
        start: 'transformation' as const,
      };
    }),
  ];
};

/** A start of a node, with the executor it resolves to (`resolveExecutor`). */
type ResolvedStart = {
  node: PlaybookNode;
  index: number;
  executor: PlaybookExecutor;
  resolved: BuiltinExecutor | null;
  field: string;
  start: ToolStart;
};

/** Every start of the definition, each resolved once. */
const resolveStarts = async (args: {
  definition: PlaybookDefinition;
  projectPublicId: string;
}): Promise<ResolvedStart[]> => {
  const starts: ResolvedStart[] = [];
  for (const [index, node] of args.definition.nodes.entries()) {
    for (const { executor, field, start } of startsOf(node)) {
      starts.push({
        node,
        index,
        executor,
        field,
        start,
        resolved: await resolveExecutor({
          executor,
          projectPublicId: args.projectPublicId,
        }),
      });
    }
  }
  return starts;
};

/**
 * A start the version's grant refuses fails every run of its node, so the
 * write is refused instead. `undefined` states no grant, and checks none.
 */
const ungrantedProblem = async (args: {
  executor: BuiltinExecutor;
  policyIds: string[] | null | undefined;
  projectPublicId: string;
  node: PlaybookNode;
  path: string;
}): Promise<ValidationProblem | null> => {
  const { executor, policyIds, node } = args;
  if (policyIds === undefined) return null;
  const check = await startCheck({
    projectPublicId: args.projectPublicId,
    type: executor.type,
    id: executor.id,
  });
  if (
    await policiesAllow({
      carrier: 'playbookVersions',
      policyIds,
      projectPublicId: args.projectPublicId,
      ...check,
    })
  ) {
    return null;
  }
  return {
    code: 'EXECUTOR_NOT_GRANTED',
    path: args.path,
    message: `Node '${node.id}' starts ${executor.type} '${executor.id}', but the playbook's policy_ids do not allow ${check.action} on ${check.resource}.`,
  };
};

/**
 * Why a run could not do what the node starts: call its tool, or wait for its
 * decider's decision.
 */
const runProblems = async (args: {
  executor: BuiltinExecutor;
  start: ToolStart;
  node: PlaybookNode;
  at: string;
  field: string;
  projectId: number;
}): Promise<ValidationProblem[]> => {
  const { node, at, field } = args;
  const problems: ValidationProblem[] = [];
  const callProblem = await toolCallProblem(args);
  if (callProblem) {
    problems.push({
      code: callProblem.code,
      path: `${at}.${callProblem.on === 'tool' ? field : 'executor.operation_id'}`,
      message: `Node '${node.id}': ${callProblem.message}`,
    });
  }
  const waitProblem = await deciderWaitProblem(args);
  if (waitProblem) {
    problems.push({
      code: 'DECIDER_WAITS_ON_PERSON',
      path: `${at}.${field}`,
      message: `Node '${node.id}': ${waitProblem}`,
    });
  }
  return problems;
};

const notFound = (args: ResolvedStart): ValidationProblem => {
  const { node, executor } = args;
  return {
    code: 'EXECUTOR_NOT_FOUND',
    path: `definition.nodes[${args.index}].${args.field}`,
    message: `Node '${node.id}' starts ${executor.type} '${executor.id}', which does not exist in the project.`,
  };
};

const startProblems = async (args: {
  starts: ResolvedStart[];
  definition: PlaybookDefinition;
  policyIds: string[] | null | undefined;
  projectId: number;
  projectPublicId: string;
  isAllowed: IsAllowedFn;
}): Promise<ValidationProblem[]> => {
  const problems: ValidationProblem[] = [];
  for (const start of args.starts) {
    const { node, index, field, resolved } = start;
    if (!resolved) {
      problems.push(notFound(start));
      continue;
    }
    const allowed = await mayStart({
      isAllowed: args.isAllowed,
      projectPublicId: args.projectPublicId,
      type: resolved.type,
      id: resolved.id,
    });
    if (!allowed) continue;
    if (
      !(await executorResolves({
        executor: resolved,
        projectId: args.projectId,
      }))
    ) {
      problems.push(notFound(start));
      continue;
    }
    const ungranted = await ungrantedProblem({
      executor: resolved,
      policyIds: args.policyIds,
      projectPublicId: args.projectPublicId,
      node,
      path: `definition.nodes[${index}].${field}`,
    });
    if (ungranted) problems.push(ungranted);
    problems.push(
      ...(await runProblems({
        executor: resolved,
        start: start.start,
        node,
        at: `definition.nodes[${index}]`,
        field,
        projectId: args.projectId,
      }))
    );
  }
  problems.push(...(await knowledgeGrantProblems(args)));
  return problems;
};

/**
 * Every executor that resolves to nothing, or that `isAllowed` may start and
 * names nothing a run in the project could start, a tool or tool action a run
 * could not call, a decider that can wait on a person, or a start `policyIds`
 * do not grant; and knowledge `policyIds` do not let a run read. An executor
 * it may not start is left to the permission check, so the answer never tells
 * a caller whether a resource it cannot start exists.
 */
export const definitionRunProblems = async (args: {
  definition: PlaybookDefinition;
  policyIds: string[] | null | undefined;
  projectId: number;
  projectPublicId: string;
  isAllowed: IsAllowedFn;
}): Promise<ValidationProblem[]> => {
  return startProblems({ ...args, starts: await resolveStarts(args) });
};

/**
 * Refuses a definition whose writer does not hold what it starts or the
 * `policy_ids` it runs under, one naming an executor that does not exist, or
 * one whose `policy_ids` do not grant a start or let it read its knowledge.
 */
export const assertWriterCanRun = async (args: {
  definition: PlaybookDefinition;
  policyIds: string[] | null | undefined;
  projectId: number;
  projectPublicId: string;
  writer: Writer;
}): Promise<void> => {
  const { definition, writer } = args;
  const starts = await resolveStarts(args);
  await assertWriterHolds({
    carrier: 'playbookVersions',
    writer,
    projectId: args.projectId,
    carried: {
      policyIds: args.policyIds,
      actions: starts.flatMap(({ resolved }) => {
        return resolved ? [startOf(resolved)] : [];
      }),
    },
  });
  throwPlaybookDefinitionProblems(
    await startProblems({
      starts,
      definition,
      policyIds: args.policyIds ?? null,
      projectId: args.projectId,
      projectPublicId: args.projectPublicId,
      isAllowed: writer.isAllowed,
    })
  );
};
