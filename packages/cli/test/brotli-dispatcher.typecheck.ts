import { Agent, type Dispatcher } from 'undici';
import { refuseBrotliResponses, withBrotliRefusal } from '@origintrail-official/dkg-http-utils';

// Callers use undici's own types without an adaptation at each call site.
const interceptor: Dispatcher.DispatcherComposeInterceptor = refuseBrotliResponses;
declare const dispatch: Dispatcher['dispatch'];
const wrapped: Dispatcher['dispatch'] = refuseBrotliResponses(dispatch);
const agent = new Agent();
const composed: Dispatcher = agent.compose(interceptor);
const refusing: Agent = withBrotliRefusal(agent);
void [wrapped, composed, refusing.close(), refusing.destroy()];

// Preserve the caller's required arguments instead of widening to an object.
// @ts-expect-error Dispatch requires an origin, path and method.
wrapped({}, {});
