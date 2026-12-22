---
paths:
  - "packages/server/src/**"
---

# Debug Logging

Use the `debug` package, never `console.*`, in lib and route code. One
namespace per module file, `naturali-engine:<module>`:

```ts
import createDebug from 'debug';

const log = createDebug('naturali-engine:<module>');
```

Log at the entry of every exported lib function and at significant branches
(auto-created linked resources, `findOrCreate` results, early returns, resolved
ids), prefixed with the function name:

```ts
log('createActor: projectId=%d name=%s', args.projectId, args.name);
```

Never log secrets (passwords, tokens, keys). Never log inside tests; add lib
logging instead.
