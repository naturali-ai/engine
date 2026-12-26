// babel-jest, with a cache key that leaves the Jest project out: a project
// lists its test files, so one more file would otherwise miss the whole cache.
import babelJest from 'babel-jest';

export default {
  createTransformer: (options) => {
    const transformer = babelJest.createTransformer(options);
    return {
      ...transformer,
      getCacheKey: (source, file, transformOptions) => {
        return transformer.getCacheKey(source, file, {
          ...transformOptions,
          configString: '',
        });
      },
      getCacheKeyAsync: (source, file, transformOptions) => {
        return transformer.getCacheKeyAsync(source, file, {
          ...transformOptions,
          configString: '',
        });
      },
    };
  },
};
