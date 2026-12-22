export {
  checkExpression,
  type ExpressionProblem,
  type PathShape,
} from './expr/check';
export { ExpressionError, type ExpressionErrorReason } from './expr/error';
export { evaluate } from './expr/evaluate';
export { MAX_LIST_ITEMS } from './expr/operators';
export {
  canonicalJson,
  CanonicalJsonError,
  type JsonObject,
  type JsonValue,
} from './json';
