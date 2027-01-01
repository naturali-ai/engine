// The Node the server tests run on: the root `package.json`'s `engines.node`.
// An older one fails tests unrelated to any change (its bundled undici rejects
// the egress guard's dispatcher), so the Jest config stops before any file runs.
import fs from 'node:fs';

const CARET = /^\^(\d+)\.(\d+)\.(\d+)$/;

const parts = (version) => {
  return version.split('.').map(Number);
};

/** Throws, naming the step to run, unless `version` satisfies the caret `range`. */
export const assertNodeEngine = ({ version, range }) => {
  const floor = CARET.exec(range ?? '')
    ?.slice(1)
    .map(Number);
  if (!floor) {
    throw new Error(
      `cannot read engines.node ${range} in the root package.json: write it as ^MAJOR.MINOR.PATCH`
    );
  }
  const [major, minor = 0, patch = 0] = parts(version);
  const satisfies =
    major === floor[0] &&
    (minor > floor[1] || (minor === floor[1] && patch >= floor[2]));
  if (!satisfies) {
    throw new Error(
      `needs Node ${range} (engines in the root package.json), found ${version}: install it (e.g. \`nvm install ${floor[0]}\`) and run again`
    );
  }
};

/** `engines.node` of the workspace root. */
export const rootNodeEngine = () => {
  const root = new URL('../../../../package.json', import.meta.url);
  return JSON.parse(fs.readFileSync(root, 'utf8')).engines?.node;
};
