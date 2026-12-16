import { viewKey } from '../src/ui/lib/view-cache.js';

viewKey('rows', ['owner', 1, true, null, undefined]);
// @ts-expect-error opaque dependencies cannot be shared across visits
viewKey('rows', [{ account: 'owner' }]);
