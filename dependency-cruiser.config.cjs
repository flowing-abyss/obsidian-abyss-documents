/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      comment:
        'Import cycles are hard to spot in a diff and easy to introduce as src/ grows past main.ts.',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'no-unlisted-dependencies',
      comment:
        'Catches an import that only resolved because a transitive dependency happened to hoist it.',
      severity: 'error',
      from: {},
      to: { dependencyTypes: ['npm-no-pkg'] },
    },
    {
      name: 'document-core-does-not-depend-on-reader',
      severity: 'error',
      from: { path: '^src/document-core/' },
      to: { path: '^src/reader/' },
    },
    {
      name: 'core-and-reader-do-not-depend-on-adapters',
      comment:
        'Document Core owns save contracts; reader UI consumes Core rather than PDF adapters.',
      severity: 'error',
      from: { path: '^src/(document-core|reader)/' },
      to: { path: '^src/adapters/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    moduleSystems: ['es6', 'cjs'],
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: { conditionNames: ['types', 'import', 'node', 'default'] },
  },
};
