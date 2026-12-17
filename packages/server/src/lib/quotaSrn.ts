import { organizationSrn, rowSrn } from './srnNames';

/** A quota's `srn`: in its organization for an organization's quota. */
export const quotaSrn = (args: {
  quota: {
    publicId: string;
    scope: string;
    scopeRef: string | null;
    project?: { publicId: string } | null;
  };
}): string => {
  const { quota } = args;
  if (quota.scope === 'organization' && quota.scopeRef !== null) {
    return organizationSrn({
      organizationId: quota.scopeRef,
      type: 'quota',
      id: quota.publicId,
    });
  }
  return rowSrn({ type: 'quota', row: quota });
};
