import { ViewRequest } from '../src/ui/lib/view-cache.js';

const rows = new ViewRequest(async (page: number) => ({ page }));
rows.bind([1], 'account');
// @ts-expect-error the parameter tuple must match the request
rows.bind(['1']);
// @ts-expect-error opaque dependencies cannot be shared across visits
rows.bind([1], { account: 'owner' });
// @ts-expect-error a descriptor cannot stand in for a different response shape
const _wrong: ViewRequest<[number], string> = rows;
// @ts-expect-error the stored response must come from this descriptor's type
rows.bind([1]).keep(undefined, 'other');
