import { Router } from '@ttoss/http-server';

import { SERVED_ROUTE_PREFIX } from '../lib/servedRoutePrefix';
import { admissionMiddleware } from '../middleware/admission';
import { responseContractMiddleware } from '../middleware/responseContract';
import { servedActorMiddleware } from '../middleware/servedActor';
import { strictFieldsMiddleware } from '../middleware/strictFields';
import { v1Router } from './v1';

const restRouter = new Router();

// These two check the snake_case wire contract holds; neither modifies a body.
// `responseContract` is outermost so it observes the final response body.
restRouter.use(responseContractMiddleware);
// Ahead of every handler and validation: a request serving an actor reaches
// only the operations that state how they confine it.
restRouter.use(servedActorMiddleware);
// Rejects unknown request-body fields against the OpenAPI spec. Runs after the
// app-level authMiddleware (ctx.authUser resolved), before any route handler.
restRouter.use(strictFieldsMiddleware);
restRouter.use(admissionMiddleware);
restRouter.use(SERVED_ROUTE_PREFIX, v1Router.routes());

export { restRouter };
