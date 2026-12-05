import { Agent, type Dispatcher } from 'undici';
import { refuseBrotliResponses, withBrotliRefusal } from '@origintrail-official/dkg-http-utils';

// Callers use undici's own types without an adaptation at each call site.
const interceptor: Dispatcher.DispatcherComposeInterceptor = refuseBrotliResponses;
declare const dispatch: Dispatcher['dispatch'];
const wrapped: Dispatcher['dispatch'] = refuseBrotliResponses(dispatch);
const agent = new Agent();
const composed: Dispatcher = agent.compose(interceptor);
const refusing: Dispatcher = withBrotliRefusal(agent);
void [wrapped, composed, refusing.close(), refusing.destroy()];

// Preserve the caller's required arguments instead of widening to an object.
// @ts-expect-error Dispatch requires an origin, path and method.
wrapped({}, {});

// A plain function wrapper retains the call signature, not attached metadata.
const taggedDispatch = Object.assign(dispatch, { label: 'original' });
const wrappedTagged = refuseBrotliResponses(taggedDispatch);
const callable: Dispatcher['dispatch'] = wrappedTagged;
// @ts-expect-error The new callable does not copy properties from the input.
void wrappedTagged.label;

// Composition may deliberately return a narrower dispatcher view.
const view = { dispatch, close: async () => {} };
const composer = {
  ...view,
  label: 'original',
  compose: (_interceptor: typeof refuseBrotliResponses) => view,
};
const narrowed: typeof view = withBrotliRefusal(composer);
// @ts-expect-error The composed view does not retain the input's label.
void withBrotliRefusal(composer).label;
void [callable, narrowed];
