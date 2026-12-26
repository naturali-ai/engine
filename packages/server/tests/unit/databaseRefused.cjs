throw new Error(
  'A test file of the `light` Jest project loaded the app, the database or a ' +
    'model through an import `lightProject.mjs` cannot read. Import it statically.'
);
