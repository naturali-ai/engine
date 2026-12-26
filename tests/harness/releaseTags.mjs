/**
 * The newest version whose tag is pushed. `main.yml` tags a release only on
 * the merge queue's proof of it, so a merged release can lack its tag; its migrations then
 * count as unreleased, which checks more of them, never fewer.
 */
export const newestTaggedVersion = (args) => {
  const version = args.versions.find(args.isTagged);
  if (!version) {
    throw new Error('No published version has a pushed tag');
  }
  return version;
};
