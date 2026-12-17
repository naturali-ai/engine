import createDebug from 'debug';

import { db } from '../db';
import { findSystemTaggedRow, isSystemTaggedType } from './systemTaggedRecords';
import { systemTagPrefix } from './systemTags';
import type { SystemTags } from './tags';

const log = createDebug('naturali-engine:system-tag-inheritance');

/**
 * The system tags a record created under `parent` inherits: the operator's
 * keys, those under the deployment's prefix. The engine's own keys describe
 * the parent alone, and with no prefix configured nothing is inherited.
 */
export const inheritedSystemTags = (
  parent: SystemTags | null | undefined
): SystemTags => {
  const prefix = systemTagPrefix();
  if (prefix === null) return {};
  return Object.fromEntries(
    Object.entries(parent ?? {}).filter(([key]) => {
      return key.startsWith(prefix);
    })
  );
};

/**
 * Merges the formation's operator system tags into a resource its apply just
 * created. A type that carries no `system_tags` takes none; a system-tagged
 * resource its module answered with an id naming no record fails the apply.
 */
export const stampFormationSystemTags = async (args: {
  /** The formation's ledger row of the resource. */
  resourceKey: string;
  resourceType: string;
  physicalResourceId: string;
}): Promise<void> => {
  if (!isSystemTaggedType(args.resourceType)) return;
  const ledger = await db.FormationResource.findOne({
    where: { publicId: args.resourceKey },
    include: [{ model: db.Formation, as: 'formation' }],
  });
  const inherited = inheritedSystemTags(ledger?.formation?.systemTags);
  if (Object.keys(inherited).length === 0) return;
  const row = await findSystemTaggedRow({
    type: args.resourceType,
    publicId: args.physicalResourceId,
  });
  if (!row) {
    throw new Error(
      `formation resource ${args.resourceType} '${args.physicalResourceId}' names no record to stamp`
    );
  }
  log(
    'stampFormationSystemTags: %s %s keys=%o',
    args.resourceType,
    args.physicalResourceId,
    Object.keys(inherited)
  );
  await row.update({ systemTags: { ...row.systemTags, ...inherited } });
};
