const { babelConfig } = require('@ttoss/config');

/**
 * Renames a `require` a module declares inside a function, before Babel writes
 * `import.meta.url` with the global one, which such a declaration hides.
 */
const renameLocalRequire = () => {
  return {
    visitor: {},
    pre: ({ path }) => {
      path.traverse({
        Scope: ({ scope }) => {
          if (scope.hasOwnBinding('require')) {
            scope.rename('require', 'localRequire');
          }
        },
      });
    },
  };
};

const config = babelConfig({
  overrides: [
    { test: /chat-xdk-server[\\/]chat\.js$/, plugins: [renameLocalRequire] },
  ],
});

module.exports = config;
