export {
  checkExpression,
  type ExpressionProblem,
  type PathShape,
} from './expr/check';
export { ExpressionError, type ExpressionErrorReason } from './expr/error';
export { evaluate } from './expr/evaluate';
export { MAX_ITERATED_ITEMS } from './expr/syntax';
export { canonicalJson, type JsonObject, type JsonValue } from './json';
