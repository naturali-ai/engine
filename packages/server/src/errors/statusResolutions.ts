/**
 * The fallback hint for a status class. Deliberately short and generic: it is
 * the hint a code gets when nothing more specific is known about it, so it must
 * be true of every code that shares the status.
 */
export const STATUS_RESOLUTIONS: Record<number, string> = {
  400: 'Fix the request and retry — the payload, parameters, or referenced ids are invalid. Compare the request against the operation in `{{openapi_document}}`.',
  401: 'Authenticate the request: send a valid bearer token or project API key in the `Authorization` header.',
  402: 'The account that pays for this spend cannot pay. Fund it, then retry.',
  403: 'The credential is authenticated but lacks this action, or is scoped to another project. Grant the action in an IAM policy, or use a credential that has it.',
  404: 'Check the id and the project the credential can see, then retry. Listing the collection confirms whether the resource exists.',
  409: 'The request is well-formed but the resource is not in a state that allows it. Resolve the conflicting state named in the message, then retry.',
  410: 'The resource existed and is gone for good. Create a new one; retrying against this id will keep failing.',
  411: 'Send the request with a `Content-Length` header; this route bounds the body by its declared size before reading it.',
  413: 'The payload exceeds the accepted size. Send less in one request, or use the upload flow for large bodies.',
  415: 'Send the body with the content type the operation accepts; the message names it.',
  422: 'The request was accepted and then could not be carried out. The failure is in the work, not the request shape — read `meta` and the trace for which step failed before retrying.',
  429: 'Back off and retry after the window named by `Retry-After`.',
  500: 'Retry with backoff. If it persists, the server log carries the detail the response deliberately omits.',
  501: 'Not implemented on this deployment. Retrying will not change the outcome.',
  502: 'An upstream dependency failed rather than this server itself. Retry with backoff and check that dependency.',
  503: 'A capability this operation needs is not configured on this deployment. Configure it — the message names which — rather than retrying.',
  504: 'What the request waited on did not answer in time. Retry it, or read the resource to see how it ended.',
};
