# N6 · Peer activity in the Context Graph overview

Decision for #705, option 2. Combine local lifecycle history with the latest 40 shared-memory operations from other publishers. Keep the existing feed limit and ordering. A publisher peer ID identifies the originating node even when several agent identities use it. Wait for local node identity before reading peer events. Exclude missing, empty and unknown publisher IDs. Use the earliest valid timestamp for each operation before applying the limit.

Show one promotion for a graph-scoped asset or legacy bundle. For a legacy bundle, use the first root in lexical order as its representative. The operation identifies the row, so repeated shares are distinct. Refresh on shared-memory changes, including background pulls that only write metadata. These notifications do not renew the pull activity window. Retiring a shared operation can remove its activity. The feed does not claim to be a permanent history of remote drafts.

The Overview requests a single graph from `/api/query/peer-promotions`. The daemon checks graph access for the caller and separately for each live refresh listener. Catalog entries come from locally applied heads and their matching verified seals. Reading the feed never writes replicated workspace metadata. A replay retains the seal identifier, author and original timestamp.
