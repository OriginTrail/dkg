# Changelog

All notable changes to the DKG V10 node are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- With `includeSharedMemory: true` and no explicit `GRAPH`, `ORDER BY`, `LIMIT`
  and `OFFSET` now apply once across published and shared results. To page each
  layer separately, query published data first and use `graphSuffix: "_shared_memory"`
  for the shared page without setting `includeSharedMemory`. (#4471)

## [10.2.9] - 2026-12-31

Larger marketplace calls, fixes and improvements after 10.2.8. Nothing changes on
chain, so a node on 10.2.8 is updated and restarted without further steps.

### Added

- Marketplace calls can be larger than 512 KiB: up to 5 MiB and 4,096 messages, to
  a seller that names its model's context in `contextTokens`. Your node picks such
  a seller and asks it for room before it signs the call.
  `GET /api/marketplace/v1/models` shows the largest body per model, and a call
  above it answers `413` `request_too_large` with that size. Both nodes need
  10.2.9. A large call sets aside much more of the budget until it is answered, and
  one that gets no answer keeps that amount until the epoch ends: read
  "Large calls" in `docs/use-dkg/marketplace-buying.md` first. (#4564)
- The daemon logs one `sync_progress` line every five minutes while sync has
  something to report: how many graphs still recover, what was stored and what
  held it up. Two lines in a row usually show whether a node is catching up or
  stuck. (#4463, #2063)

### Changed

- Gnosis mainnet nodes use `mainnet-gnosis-marketplace` as their Marketplace
  Context Graph, as Base mainnet nodes use `mainnet-base-marketplace`. A node
  that turns the marketplace on needs no `contextGraphId` in its settings; a
  node that names its own graph keeps it. (#4601)
- When a marketplace seller refuses a call, or its model fails, your next call to
  that seller takes over the amount set aside for it. Before, every refused call
  kept its amount until the epoch ended.
- A marketplace call with more tokens than the model takes answers `413`
  `request_too_large` with the model's context length, so a client knows that it
  has to shorten the conversation. Such calls don't count against the seller.
  (#4564)
- Large assets, of more than about 16,000 triples, are published, stored and
  fetched in seconds on nodes with an Oxigraph server. (#4588)
- A node answers within seconds for a context graph with many shares. Before, the
  answer could take so long that the asking node gave up. (#4586)
- Members of a private context graph receive many newly published assets sooner:
  after the first one, up to ten travel together, with far fewer requests to the
  owner's node.
- A new member of a private context graph gets its first assets sooner. The node
  no longer reads the member list again for every page of a download, and it looks
  at a private graph in which nothing changes every 15 minutes, as documented.
  (#4578)
- Updates to an asset reach other nodes sooner: a node now notices them in its
  own chain log within seconds instead of once a minute, at no extra chain
  requests. An asset that is updated all the time is still refreshed about once
  a minute. (#4567)
- Subscribing to a public context graph that is not registered on chain is
  faster: the node asks the owner's node beside its other peers and starts the
  graph's shared-memory sync at once. (#4570)
- While the store is overloaded or the chain endpoints do not answer, the node
  waits longer between its tries to write the local records of a publish that is
  already confirmed on chain (from 5 seconds up to 2 minutes). It tries again
  within seconds when new content or another publish of the same asset waits for
  it, and within about 35 seconds for a client that reads the job by its id.
- Sharing stays fast on a node that is short of disk space, however many shares
  it holds. (#4568)
- A share or publish in a private context graph that waits because members have
  no node on the graph's list of nodes now answers `409`
  `CONTEXT_GRAPH_NODE_LIST_INCOMPLETE`. The text names those members and says how
  the owner adds their nodes. (#4566)
- The marketplace gateway now answers `413` `request_too_large`, naming the size
  limit, when a call's body is too large.
- When an asset is shared again before it is published, every node keeps the later
  share, in whichever order the two arrive. (#2964)
- A catch-up from a member's node that you name brings the shares that their
  authors have signed, also while the graph's owner is offline.
- Once an asset is published, its shared memory stays clear: a late share or a
  sync from another node no longer brings the published version, or an older one,
  back. A change that you share next appears as before.
- Each node now applies its own time limit for shared memory also to shares that
  reached it only through their author's signed list, counted from their arrival,
  and later lists do not bring them back. (#4504)
- A node reports a context graph as complete as soon as it has everything on its
  authors' signed lists, also when a share arrives after the list that brought it.
  A graph that already shows as incomplete for this reason clears with its
  author's next share. (#3128)
- A share that another node can't take at that moment, for example because it is
  applying an author's list, arrives there within seconds. The sender tries again
  after about 5, 15 and 30 seconds, and every try reaches the other node. Before,
  only the first two did, and the share could take about five minutes.

### Fixed

- A node now receives another node's profile, assets and shared-memory metadata
  even while they are being written to, and a private share looks for every
  member's key at up to three Cores and says whose key is missing. (#4572)
- A former owner who publishes the next version of an asset by name now gets
  `403 KA_UPDATE_AUTHOR_NOT_OWNER`, and a queued publish ends at once instead of
  being tried again. The guide says how the new owner updates the asset.
- A node finds a peer again after the peer's address has changed: when every known
  address fails, it asks the network once more for a current one. (#4594, #4514)
- A newly published asset whose share a node already holds is fetched from another
  node at once when the chain can't confirm it in that moment. Before, the asset
  waited for the next pass, up to a minute.
- On a node with several wallets, a publish now goes out from another wallet when
  the one that the node chose can't pay the gas. If none can, the answer lists the
  wallets and the gas needed, and an unlisted marketplace offer says whether gas
  or TRAC is missing. (#4584)
- Shares with letters such as é or č, or with an emoji, now reach every member and
  are recognised there, whichever store each node uses, and one share that a store
  can't take no longer holds back the others. (#4585)
- An asset with many values of one property arrives in one go: a page that ended
  between two of them could leave rows out or send them twice, and the transfer
  then started again. (#4587)
- A sync of a whole context graph goes on after the last row it sent. With long
  values, a row could be left out when the graph changed at the same moment.
- A queued publish that couldn't note its transaction in time, because the node's
  database was slow, is now tried again by the node itself. Nothing had been sent,
  but the job used to wait for an operator. (#4583)
- New content of an asset can be queued for publishing while its share is still
  being sent to other nodes, and after a restart during that time. (#4353)
- The publish queue finishes an interrupted publish without waiting for the
  catalog to sign the same asset. (#4306)
- Shares into a private context graph go on working after the node's database was
  slow for a while. Before, one update that ran out of time could make the node
  refuse or retry later shares and publishes until it was restarted. (#4306)
- Shares go through sooner in a private context graph that several members share
  into at the same time: a node applies the members' long asset lists one by one
  now and leaves time for the waiting shares in between. An asset that a node has
  missed and gets only through such a list can arrive up to a minute later.
- A node that couldn't take a peer's shares because it was just applying the
  graph's list asks again as soon as it is done, instead of minutes later.
- A node with many private publications stays responsive while it works through
  them: it reads their list in small steps, and other requests run in between.
  (#4599)
- On a node with Blazegraph, `dkg status` now also tells when the database still
  answers a simple question but can't read a graph any more. (#4597)
- When an asset is updated soon after its publish, a node now checks the first
  publish until it is confirmed and is done with it. Before, it could go on asking
  the chain about it every five seconds, about 2,000 requests an hour, also after
  a restart. (#4600)
- Published content stays in place while a chain endpoint is slow to answer: a node
  takes it back only when the transaction is missing five times in a row. Looks
  without an answer no longer count. (#4600)
- A node that keeps publishing into a graph hands over all the assets that
  another node asks it for in one request. Before, any other write could end
  such a transfer after two or three assets, and the rest came with the next
  round. (#4562)
- A node no longer warns of a failed transfer each time it has told another node
  that it does not have an asset. (#4563)
- A share is no longer refused when an older Blazegraph server leaves out a
  value that it has, which can happen right after the server's start. The node
  looks again first. (#4565)
- A node's first start no longer fails when the download of its Oxigraph server
  meets a busy server or a broken connection. The node asks up to three times.
  (#4571)
- A node with an external signer no longer loses a signing request because the
  signer closes an idle connection at that very moment. (#4573)
- Error messages name a chain endpoint as `[rpc]` in place of its whole address,
  also when the address holds quotes or brackets.
- When a node fetches several assets and the other node doesn't have one of them,
  it keeps what has arrived in full and goes on with the others at once.
- An asset keeps its shared copy while its publish is open: neither a later share,
  nor a sync, nor another publish with `clearAfter` takes it away before the
  result is known. When a publish clears no shares for that reason, its answer
  names the asset it waits for.
- The clean-up of expired shares keeps each share that a publish still needs, and
  a context graph that fails no longer ends the round for the others.
- Nodes on computers that are set to different languages accept each other's
  shares: the checksum of a share no longer depends on the system's language.
  (#2929)
- When another node publishes an asset that you shared, your node also updates
  its record if the chain endpoint or the store fails meanwhile: it looks again,
  and the asset's name can be used again at once. Before, the name could be
  refused until the share expired. (#4560)

## [10.2.8] - 2026-12-29

Fixes and improvements after 10.2.7. Nothing changes on chain, so a node
updates from 10.2.7 by restarting. If you use OpenClaw, restart it after the
update. If you use the Hermes plugin, run `dkg hermes setup` once after the
update.

### Changed

- A context graph you subscribe to gets its published assets much sooner. While
  you wait for them, the node reads the chain with requests that would
  otherwise go unused, asks for all assets of a download together, and its
  first pass goes on when the graph's name is confirmed on chain. The request
  limits stay the same.
- A share into a private context graph that isn't registered on chain answers
  much sooner, above all on a chain that makes several blocks a second. The
  node still asks the chain every time whether the graph has been registered
  meanwhile, now in two requests at the same time instead of several one after
  the other. It also makes fewer chain requests in the background.
- When a transaction isn't confirmed at the first look, the node looks again
  after a quarter, a half and one second instead of two, on chains with fast
  blocks. Nodes whose chain endpoints are a little behind now take over new
  assets and public updates within about three seconds.
- Each stored graph name now belongs to exactly one context graph, and every
  read, write and signature follows that graph's policy. A context graph can
  have an id inside another one's, such as `library/drafts` beside `library`,
  as long as `library` has no sub-graph `drafts`. An agent with a token of its
  own creates graphs under its own wallet address, or with an id that has no
  address. The node operator can still prepare a private graph under another
  wallet's address.
- Memory search finds a stored fact by its name, also when the name stands
  next to punctuation, as in a question that ends with `?`, and after earlier
  questions worded like the new one. Matches are ranked by how rare their
  words are, and each memory layer offers up to 200 of them. This covers
  `memory_search` and the automatic recall in OpenClaw, `dkg_memory_search` in
  the MCP server and `memory_search` in Hermes. A search can take longer on a
  large store.
- Every daemon route now states who may call it: node counters, replication
  records and subscriptions answer the node operator, agents clear the publish
  jobs they enqueued, and marketplace answers name the node's wallets to its
  operator. A plugin lists the routes that agents may use in `routes`; without
  it, the plugin answers the operator only.
- Nodes on the embedded store stay usable with a million rows: large stores are
  saved graph by graph and answer questions meanwhile, and a save with nothing
  new is skipped. The log and `dkg status` say when a node uses this
  store.
- Shared-memory shares are recorded under the author that their signature or
  seal proves. Names without a proof are shown as not proven, and an author can
  continue an asset from any of their nodes.
- Core nodes with a slow store rarely download graphs again that they already
  hold: an unfinished check goes on where it stopped, and only missing or
  changed assets are fetched. Copying older assets to where proofs read them
  needs far less work from the store.

### Fixed

- A new asset reaches the nodes that follow its graph sooner, also when the
  other nodes don't have it yet at the first question. For its first ten
  minutes a node asks for it again after about 10, 20, 40, 80 and 160 seconds,
  on its own timer. It no longer waits for the graph's next event, or for the
  one-minute pause after a download that brought nothing. (#4559)
- A new member of a private context graph asks the owner's node for new assets
  from the start. Before, it could ask nodes that don't have them for up to
  40 seconds after joining.
- Publishing a new asset into a private context graph that is registered on
  chain no longer holds up the node. For each such publish the node read
  through its whole log of chain events; now it reads the events of that one
  graph. With a large log it could answer nothing for seconds. (#4553)
- A private context graph takes its number on chain from a registration that
  its owner made or that the owner's node names, and its members go on sharing
  meanwhile, also while that node is offline.
- The private part of a shared draft can be requested before the draft is
  published, also when the id of its context graph has a slash, as in
  `0x…/name`. Before, the node refused every such request, even from a peer on
  the allow list. `GET /api/access/open-private` also takes every `nextCursor`
  it has given as `cursor`; before, it refused some. (#4557)
- One damaged share no longer holds back the other shares of its author in
  public graphs: they are listed and reach other nodes, and the log names the
  share and what to do. Shares that together exceed 64 MiB in one graph wait
  their turn and are listed by themselves once there is room.
- Drafts and imported files are read by the agent that made them, and by the
  readers of a context graph once they are shared or published. The node
  operator reads all of them.
- A queued publish no longer ends as failed when another transaction of the
  same wallet, such as a storage proof, takes the number (nonce) that the TRAC
  approval before the publish was about to use. The node tries the same job
  again by itself. A job whose publish may have gone out stays held, as
  before. (#4555)
- The access settings of a share are the ones that its last call names, also
  after an interrupted share or an update in between. A finalized draft keeps
  its private part when the same asset is changed with `POST /api/update`:
  share it afterwards, and it becomes the version after the update. While a
  share job of that draft is unfinished, `POST /api/update` answers `503` and
  can be repeated.
- When another member's node, such as the curator's, publishes an asset that
  you shared, your node now marks it as published, also when it learns of it
  only from the chain. If you have reopened, discarded or shared the asset
  again meanwhile, your content stays, and your next version is numbered after
  the published one. Before, it could be numbered as the first version again.
  (#4560)
- A node answers sync, snapshot, artifact and remote query requests for a
  context graph with that graph's own content. When it keeps two context graphs
  whose ids share a prefix, each syncs and lists only its own, and the sync
  completes.
- In a registered context graph, nodes take over publishes only in the current
  format, and updates only in the graph that the chain has for the
  asset.
- The chat hooks of the MCP package also run when the path in an assistant's
  settings goes through a link, such as a linked checkout. (#4551)

## [10.2.7] - 2026-12-28

Fixes and improvements after 10.2.6. Nothing changes on chain, so a node updates
from 10.2.6 by restarting. If you use OpenClaw, restart it after the update.

### Added

- The answer to a publish that a conviction account paid for now says which
  wallet signed, which account paid and which node its allocation goes to.
  `dkg ka publish` prints the same. (#4262)
- The dashboard shows new shared data that arrives through an author's signed
  list without a reload. (#4135)

### Changed

- When an agent listed in `auth.operatorAgentAddresses` chats with OpenClaw
  through the node, OpenClaw uses that agent's own memory and chat history.
  Chat turns that any agent stores with its own token are kept in, and read
  from, that agent's memory; older turns stay in the default agent's. Chats
  with the node's own token work as before. (#4261)
- Apps can tell a refused subscribe and a missing catch-up job by a stable
  `code` instead of the wording. (#4342)
- A held publish job says when the wallet it needs is no longer among the
  node's publisher wallets, and recovery asks only endpoints that are on the
  job's chain. (#4340)
- The answer of a catch-up no longer counts a peer for work that this node
  skipped, and says when sync is switched off on the node or when a graph's
  catalog looks after its published data. (#4329)
- A member of a private context graph that isn't registered on chain no longer
  asks the other nodes for their asset lists every second while nothing
  changes. It asks until it has them all, and after that only every five
  minutes. (#4539)
- A node no longer rewrites the assets of an author's list that it already
  holds unchanged, and reads each asset in one query instead of sorted pages.
  Large lists hold up other lists and shares for much less time. (#4545)
- A node with shares waiting asks its store less often, and a damaged share
  record is reported and ends with its lease. (#4336)
- Checking whether a shared copy is already stored asks the store once instead
  of twice, so catching up on graphs with many held copies is lighter on the
  store. (#4280)
- A node without a local chain log reads new publishes once per poll instead
  of twice. (#4163)
- Slow handling of an asset update no longer makes the node read the same
  chain events again and again. (#4133)
- In the dashboard's Shared Working Memory graph, only the roots an agent
  shared have that agent's colour; things that are merely referred to stay
  neutral. (#4273)
- For a node on another computer, a workspace's `.dkg/config.yaml` uses only a
  token of its own: `node.token`, or a token file in the same `.dkg` folder. A
  link to a file elsewhere doesn't count. The MCP server and its hooks leave
  any other token file out, name it and say what to do: set `DKG_TOKEN` to that
  node's own token, or save the token in the folder and name that file in
  `node.tokenFile`. `dkg-mcp join` records only a file that the workspace can
  use, and otherwise one named after the node's address, such as
  `.dkg/http-node.example-9200.token` instead of `.dkg/remote-node.token`, so
  each node has its own. A node on this computer works as before. (#4521)

### Fixed

- New content of an asset can be shared while an earlier version is being
  published or updated: it gets the number after it, on every node, with its
  own private part. If the result takes longer than 20 seconds, the node says
  so, changes nothing, and the same call works a little later. (#4545)
- The next version of an asset can be published right after the one before it
  is confirmed. Before, publishing could fail with `storage_ack_insufficient`
  for a few minutes, because Cores did not have the version before yet; they
  now get it from the node that publishes. (#4545)
- An update sent with `POST /api/update` that is mined after the node stopped
  waiting for it is now recorded with its content, also after a restart.
  Sending the same update again returns the first transaction or its result
  instead of paying for a second one. (#4545)
- When the transaction that registers a context graph is lost, registering
  again, or the next publish, now sends the same transaction again. If another
  transaction has used its nonce, the node registers the graph anew once that
  block is final. If you register again with other policies than the first
  time, or the member list has changed since, the old transaction is not sent
  again, and the answer says how to go on. Until the graph is registered, its
  members can't be changed; the node says to register it again first. (#4538)
- A registration that is sent again no longer holds up the wallet's other
  transactions while an earlier one is missing, and the node accepts the
  answer 'AlreadyKnown' from an endpoint that already has a transaction.
  (#4538)
- A seller's node sends each extension of an offer's lifetime once and counts
  it in the earnings, also when the chain's answer is lost. Operate shows when
  an extension can't go out, and new prices and withdrawals don't wait for it.
  (#4534)
- A service you add to a plan during an epoch is paid for once by the plan,
  also when the chain's answer is lost or the node restarts. The node says
  while the outcome isn't known, and tries again after a payment that reverted
  or that the wallet had no gas for. (#4535)
- OpenClaw 2026.5.2 and newer: agents can use all 40 DKG tools. To leave one
  out, name it in `tools.deny` in OpenClaw's config. There is no more warning
  about the `dkg-ui` channel at every OpenClaw start. (#4540)
- OpenClaw agents get memories that fit the message you have just written,
  from the first message of a chat on. (#4545)
- OpenClaw chats from the dashboard are stored once, in the memory of the
  agent they belong to, also when OpenClaw gives the adapter access to
  conversations. (#4545)
- Subscribing to a public context graph that isn't registered on chain now
  finds and connects to the owner's node by itself. If that doesn't work, the
  answer says why and what to do, and OpenClaw and Hermes wait long enough to
  show it. (#4533)
- An author with more than 1,024 shares in a context graph no longer gets
  stuck: expired shares leave the full list, listed shares stay and still get
  their updates, and waiting shares follow in turn, the longest waiting first,
  as rows become free. The same goes for a list that is full by its size. In a
  private graph registered on chain a full list stays full; the log now says
  what to do. (#4541)
- When you move a graph from the shared-memory list back to the older way of
  sharing, your node keeps the copies it signed for a publish that is still
  under way. (#4532)
- A publish into a missing sub-graph answers 400 and changes to assets of the
  old kind 409, EPCIS capture says whether to send again, and create, share,
  memory search and type lookups no longer report a wrong state or leave out
  the reason. (#4536)
- After a chain read that ran out of time, a node goes on answering the
  requests of the core node it had asked for help. Before, requests that
  needed a chain read failed until that core connected anew. (#4545)
- A catch-up goes on when several peers don't answer: the next peer is asked
  as soon as one of the four places is free, and further passes wait for a
  free place instead of being skipped. The job can take longer then, but
  brings in what was missing. (#4325)
- Graphs a node has just been let into start to catch up after 6 seconds at
  the latest, and after a minute at the latest while more graphs keep
  arriving. (#4334)
- When a peer cannot serve the next page of a graph, the node keeps what it
  already received, leaves that peer alone for this graph for a while, and
  goes on from the same place later. (#4324)
- A node reads a graph's metadata from a peer in one session at a time, so a
  member list refresh, a sub-graph lookup and a running catch-up of the same
  graph no longer break off each other's transfer. (#4240)
- A catch-up that starts while a graph moves to the signed shared-memory list
  asks again which way applies before it uses the older one. (#4341)
- A published private asset that still has to go on its author's signed list
  is placed after a restart or a policy change without waiting for other
  activity, and stopping the node no longer cuts this off. (#4339)
- A Core that starts hosting a graph keeps its earlier subscription,
  membership and progress until the hosted graph is saved. (#4337)
- Relay nodes keep a reservation exactly as long as it is valid, from the
  first reservation after a start. (#4129)
- A node on its own chain or Hub, such as a local network, no longer asks the
  relays of a public network for an index they don't have. (#2800)
- A member who was removed from a private context graph and is invited again
  is a member on every node of the graph again, and stays one after a refresh
  or a restart. The curator's node now states when it removed a member and
  when it took one back, and the later of the two counts. If somebody who was
  invited again before this update is still left out on some nodes, update the
  curator's nodes, then remove and invite that member once more. (#4523)
- A member that a curator added by wallet address to a private context graph
  on the chain now receives the graph after subscribing, without a join
  request by hand. Its node finds the curator's node, which proves itself with
  a signature by the wallet in the graph's ID, and joins by itself. Before,
  the subscription succeeded and nothing arrived. Both nodes need this
  version. For a graph that changed owner, or whose ID names no wallet, use
  `request-join` as before. (#4508)
- A chat message that arrives while a node is still starting is now kept.
  Before, it showed up only in the log, and its sender counted it as
  delivered. (#4525)
- The notifications also tell of a join request, an approval or a refusal
  that waited for a node while it was off. It arrives while the node is still
  starting, and before, nothing was noted then. (#4525)
- A curator can add an agent to a private graph by wallet address when its node
  has never met that agent. An Edge has no list of all agents, so it refused
  such an address with `PRIVATE_RECIPIENT_NOT_READY`. Now it first looks the
  agent's profile up in a Core's list, which can take half a minute. It does the
  same before it approves a join request that came without the agent's key. The
  join requests of other agents don't wait for the look-up, and the OpenClaw and
  Hermes adapters wait long enough for it. (#4525)
- The first download of a graph with more than a few large assets goes on
  without breaks. Before, it could stand still for up to a minute at a time:
  when the graph's subscription changed while the node worked out its next
  request or waited for its turn, and before the last assets. (#4549)
- When the owner of a private context graph comes back online after a member,
  the member gets what was shared and published in the meantime sooner. A
  failed attempt to reach the owner no longer holds back the connection that
  the owner opens a few seconds later, and an owner whose node was still
  starting when the member asked is asked again as soon as it can answer.
  (#4545)
- An Edge that joins a private graph now reads what the graph's owner shared
  before it joined. Such a share comes only with a pull from the owner, and an
  Edge often skipped that pull. A node now pulls from the peer that approved
  its join request, for as long as that approval and its membership hold.
  Without such a peer, for example for a member who was on the list from the
  start, the node looks for the owner's node and connects to it, in the
  background at most once a minute per graph. A catch-up that somebody asked
  for looks at once and waits for that, up to a minute. The owner's node needs
  this version for the search; if it runs an older one, name its peer ID once
  in `POST /api/shared-memory/catchup`. When no peer could be asked for a
  private graph's shared memory, the answer of that call now gives the reason,
  in `swmError` of the peers or in `hint`. (#4525)
- A share into a private context graph that isn't registered on the chain also
  reaches members who were approved after the sharing node had joined. The
  node now asks the graph's owner for the member list before it shares, with a
  pause of at least three seconds between two requests, and a share waits at
  most 1.5 seconds for the answer. A new member whose encryption key the node
  doesn't have yet is added once the key is there. The pause grows to a minute
  while no answer is taken, to five minutes where the owner answers slowly and
  to half an hour where its answers take longer than five seconds, and a newly
  approved member can miss the shares of that time until its next sync.
  Before, such a member got these shares minutes later. (#4525)
- A node that asked for a new asset before the only peer it knows had it asks
  again after about a minute. In the first hour, the next pauses are three times
  as long each, up to twenty minutes. After that they grow with the time the
  asset has been missing, up to six hours. Before, the node waited ten minutes
  after every question as long as it did not know the graph's curator. (#4525)
- A peer that refuses the pull of one private graph is no longer paused for its
  other graphs. A refusal counted like a broken connection, which holds back
  every sync with that peer for 5 to 60 minutes. For clients that read the
  state of a catch-up job: when a peer refuses only the shared-memory pull of
  a private graph and no peer delivered anything usable, the job now ends as
  `denied`. Before, it ended as `failed`, `unreachable` or `deferred`. (#4525)
- The curator of a registered public context graph can publish an asset that a
  member shared into the root of the graph. The curator's node now also uses
  the author's seal that arrived with the signed catalog, after it has checked
  the signature and the content. Before, the publish answered
  `409 ASSERTION_AUTHOR_NOT_RESIDENT`. A newer version that the member shares
  while the publish waits for the chain stays in shared memory. (#1780)
- The new owner of an asset can update it with `POST /api/update`. Before, the
  node refused every signature but the first author's, also after the asset had
  changed hands. The UAL stays the same, and only the address that owns the
  asset on the chain can update it. The first update by a new owner doesn't take
  over the former owner's access settings. The route has no field for them, so
  the defaults apply: `ownerOnly` when the new version has a private part, else
  `public`, with the node's own peer as the publisher. The same goes for the
  next share of an author who got the asset back from another owner. Updating
  an asset of another author by its name or through the publish queue is still
  refused. The answers:
  - 403 `KA_UPDATE_AUTHOR_NOT_OWNER`, as before, when the signer doesn't own the
    asset;
  - 404 `KA_UPDATE_ASSET_NOT_FOUND`, new, when the asset isn't on the chain;
  - 422, as before, when the signature is missing or doesn't fit, now with the
    code `KA_UPDATE_ATTESTATION_INVALID`;
  - 200 with `status: "failed"` when the chain refuses the update, for example
    because the asset is transferred while the update is on its way. (#4525)
- On nodes that are configured to apply the catalogs of a private context graph,
  an author's catalog advances when the author also has published assets in a
  sub-graph, or when an asset in it has been updated by a new owner. Before,
  these nodes refused every later version of that catalog. They now need to hold
  the published version of those assets, which they get through sync. Catalogs
  of the sub-graphs themselves are still not supported in a private graph.
  (#4525)
- A Core that was off when an asset was published into a private context
  graph, or that joined the network later, can now prove that asset. Cores
  prove such a graph by its public catalog, which reached them only with the
  request to confirm the publish. A Core whose last proof lacked the catalog,
  or had one that does not match the chain, now asks other Cores for it,
  usually within a minute. It keeps an answer only if the root computed from
  it is the one on the chain. When nobody can answer, it waits longer before
  each new try, up to an hour. A Core also proves the assets of a private
  graph that was published under both its name and its number: it holds a
  catalog for each and now uses the one that matches. (#4505)
- A share that fails because the node lacks room on its disk now says so. The
  text beside `SHARE_ADMISSION_UNCERTAIN`, `PROMOTE_ADMISSION_UNAVAILABLE`,
  `PROMOTE_POST_COMMIT_FAILURE`, `PROMOTE_RETRYABLE_FAILURE` and
  `KA_PROMOTE_RECOVERY_REQUIRED` ends with the reason: the disk is full, or it
  has less free space than the node keeps in reserve. With the last three codes
  the answer also carries a `causeCode`, `DISK_FULL` or
  `SNAPSHOT_STORAGE_CAPACITY`, and so do `lastError` of the share job and the
  node's log. Before, only the fixed text of the code was there. Codes and
  statuses stay the same. (#4525)
- When the node can't save a new time limit for shared memory
  (`PUT /api/settings/shared-memory-ttl`), it now goes on with the old one.
  Before, it answered with an error but used the new limit until the next
  start. (#4525)
- When a contract address changes, a node with a single RPC endpoint no longer
  pauses its chain reads for a minute. It cancelled a read of its own then,
  took that for a failure of the endpoint, and answered with 503 meanwhile. The
  read now starts over with the new address. (#4525)
- `GET /api/diagnostics/rpc-usage` names four chain reads that it used to count
  as `other`: `chronos.startTime`, `chronos.epochLength`,
  `authorityProjection.absentNameHead` and
  `authorityProjection.absentNameAnchor`. The list of labels is version 8, with
  `kas.getMerkleRootAuthorByIndex` and
  `cgStorage.getContextGraph:cgAuth.listedJoin` as new ones. A client that
  checks the exact list needs the new one. (#4525)
- A page of 1,000 EPCIS events, the largest size, links to the next page.
  Before, the answer looked complete after the first 1,000 events. (#4525)
- A proof that starts right after the worker that calculates proofs has crashed
  no longer fails with it. Before, the late end of the old worker cancelled the
  new proof, and the new worker was never stopped. (#4525)
- A node that was off no longer shows an old version of an asset beside the
  published one after it comes back. The shares it missed can arrive after the
  published state. One that a later published version has overtaken is no longer
  stored. (#4525)
- An invited agent no longer has to wait for an approval by hand because the
  owner's node couldn't read the private context graph's member list from the
  chain when the join request arrived. The owner sees the request as pending at
  once and can reject it. The agent's node sends it again by itself for up to a
  day, and the first repeat that finds the list readable lets the agent in,
  unless the owner has rejected the request. Until then, open enrollment admits
  nobody and can't be turned on, and the join policy is shown without a member
  count. (#4525)
- A publish or an update that the chain refuses no longer holds up the author's
  later shares into the same context graph. The shared copy went on naming the
  refused publish instead of the share, the author's signed list could not be
  written any more, and no other node got what the author shared afterwards. A
  node that is stuck like this writes the list again once it runs this version,
  for a private context graph once the asset is shared again. (#4525)
- In a private context graph, an update of a published asset no longer holds up
  what its author shares afterwards. The author's signed list still named the
  version before the update. The author's node has no copy of that one any more
  and could not write the list again, and members refused the whole list. A
  member now takes it once it holds the update, which it gets from the chain.
  (#4525)
- An update through `POST /api/update` no longer leaves its content in shared
  memory. The copy stayed there beside the published asset until it expired, on
  the updating node and on every node that copied it from there. (#4525)
- When an asset was shared under its name and then updated through
  `POST /api/update` or published by another node, its name can be used again.
  The node took the share for unfinished and refused every change under the name
  with `KA_PROMOTE_RECOVERY_REQUIRED`. Creating the asset again now starts the
  next version, also where this has already happened. (#4525)
- A member takes an author's list again when an asset's shared copy expired
  before the member held the published version. (#4525)
- A share that expires no longer takes the shared copy away from an update of
  the same version, or from a Core that has confirmed it for a publish that is
  still under way. (#4525)
- When you register a public context graph on chain, your shares from before
  move to the graph's new list, also when one of them was edited, published or
  removed before that, or has expired. Before, this failed in such a case, and
  nodes that already followed the graph no longer got what you shared after the
  registration. If a share is only partly on your node, the log names it, and
  the node tries again at least every 10 minutes. (#4525)
- After you subscribe a node to a registered context graph, it now fetches the
  assets already published there as soon as its first catch-up is over. Before,
  they came only when the node's periodic round reached the graph: up to a
  minute later, or several on a node with many graphs. The same goes for the
  marketplace's catalog after you turn buying or selling on. (#4537)

## [10.2.6] - 2026-12-26

Fixes and smaller improvements after 10.2.5. Nothing changes on chain or in
the stored formats, so a node updates from 10.2.5 by restarting. If you use
the Hermes plugin, run `dkg hermes setup` once after the update.

### Added

- `localAgentIntegrations.hermes.responseTimeoutMs` sets how long the node
  waits for an answer from Hermes, in milliseconds and up to 24 hours, so long
  chats no longer have to be cut. The default stays 15 minutes. (#3891)
- When a publish isn't covered by your conviction account, the node's log now
  says so, and why if it can tell. (#1499)
- `dkg ka list-open-private` lists the Knowledge Assets on a node whose
  private part every node may read, so that their owner can check them. A node
  operator gets the same list in pages from `GET /api/access/open-private`.
  Both only read. (#4522)
- Two small additions to API answers: creating an asset that the node also
  seals answers with `sealed` and `publishReady` beside the status, and
  subscribing to a context graph has `includeSharedMemory` beside
  `includeWorkspace`, with the same value. (#4524)

### Changed

- Chat with the operator's own OpenClaw, Hermes and Prime Agent through the
  node now needs the node token, as chat with the built-in local model already
  does. An agent's own token gets a `403` that says so.
- Joining a project now sets up your workspace with the files that come with
  the installed package, and only the node's operator can start this setup
  through the node. The summary lists every command that is added and the
  Cursor hooks that are removed. It also works in folders with an apostrophe
  or a backslash in their name, and running it again keeps your own settings.
- Nodes look for new context graphs in their own index of the chain instead of
  asking the RPC endpoint for the chain head and the new events every 12
  seconds. A new graph now shows up after 10 to 12 seconds on average, at most
  about 25; before, it was 6, at most 12. A node whose index is more than 15
  seconds old, or whose Hub registers a `ContextGraphNameRegistry`, asks the
  endpoint as before. On a node's first start, the scans for new and changed
  assets no longer skip blocks when the index moves on meanwhile. (#4475)
- The sweep for missing assets takes a graph's asset count, the newest block
  and whether the node may still read the graph from the node's own index of
  the chain. Before, every pass asked the RPC endpoint, several times a minute
  for a graph with assets that no peer delivers. The endpoint is still asked
  when the index can't tell, and for the count at the graph's first pass after
  an hour. (#4466, #4473)
- When a sync checks the assets a node already holds against the chain, eight
  assets now share one request. For 64 assets that is 8 requests in a local
  test instead of 128 to 192. In the RPC usage log they count as
  `multicall3.aggregate3`. A chain without Multicall3 is read as before, and
  `DKG_DISABLE_RPC_READ_BATCHING=1` turns all request sharing off. (#4472)
- A node remembers the size of an asset it is missing until that asset is
  updated, for a day at most. Before, it kept asking the chain, day after day
  when no peer could deliver the asset. (#4445)
- Nodes that hold many Knowledge Assets send fewer requests to their store.
  The repair step for proofs looks only at assets of the older layout, so a
  graph with only newer assets costs one request per pass. (#4430)
- Nodes recognise published assets they already hold, also when their store
  spells a value in its own way. For assets that none of their peers has had
  for an hour, a node asks about four questions a minute in all, besides those
  to a peer that has just had one of them; before, it could be more than a
  thousand an hour. New assets go first. An author who comes back is soon
  asked for their own assets, and when a peer gets many of the missing ones,
  the others follow quickly. That leaves more room for new assets and queries.
  (#4494, #4500)
- A node now stores the statements of a Knowledge Asset it publishes once
  instead of twice, which saves space and a write per publish. After you
  update an asset, the `verifiable-memory` view on the node that published it
  shows only the new values, also when several assets describe the same
  subject. For assets that were updated before this release, the node clears
  the leftover copies in the background and keeps every statement that another
  asset's copy still needs. Copies it can't clear are named in the log, up to
  five per context graph. The second copy of an asset that was never updated
  stays. (#4431, #4491)
- While no wallet can pay, a queued publish waits for a top-up for as long as
  its shared content is there, 30 days by default, and uses up none of its
  tries. After a refusal it shows `failed` until `timestamps.nextRetryAt`,
  then `accepted` while no wallet can pay. Before, it was given up after ten
  tries and had to be submitted again. After a top-up all waiting jobs go out,
  old ones too, so drop those you no longer want: `dkg publisher cancel <id>`
  for an `accepted` job, `dkg publisher clear-job <id>` for a `failed` one. A
  job that is too expensive for every wallet still ends, once other jobs are
  being paid for. A refused job goes to the back of the queue, so a cheaper
  one gets the next attempt, and a wallet that the chain keeps refusing tries
  less and less often, up to every ten minutes. Jobs that an earlier version
  already gave up have to be submitted once more. (#4452)
- Each node now keeps its own record of who may read the private part of an
  asset version: the policy named in the SDK or for an EPCIS capture, else
  that of the version before if it had private content, else the default for
  private content, which is the owner only. Publishing a share keeps the
  policy of the share. Assets published with an earlier release keep their
  access, except a few whose settings that release did not store, for example
  when a queued publish was recorded after a restart. The private part of
  those, and of drafts shared with an earlier release, can be requested by
  others once the owner shares or publishes the asset again. Code that calls
  `DKGPublisher.update` itself names the owner (`publisherPeerId`) when an
  update adds the first private content. (#4512)
- Importing a file under the name of a finalized, shared or published
  Knowledge Asset now answers 409 and leaves the asset as it is. To import a
  new version, reopen the shared or published asset with `wm/pull-from` first;
  a finalized draft that was never shared can be discarded. Before, the import
  removed the asset's seal, the signature data that sharing and publishing
  need. A published asset that lost its seal this way takes imports again
  after `POST /api/knowledge-assets` with its name; for one that was only
  shared, import the file under another name. (#4524)
- The OpenClaw and Hermes adapters use a local node's token only for that
  node: at any address of this computer (`localhost`, `0.0.0.0` or one of its
  own IP addresses), or at the `apiHost` and port in the node's `config.json`.
  Any other host name counts as another computer, also one that leads back to
  this one from a container or from WSL2. For a node on another computer, save
  its token as `auth.token` in a folder of its own. In the OpenClaw adapter's
  config, set `daemonUrl` and, next to it, `dkgHome` to that folder; with
  `DKG_DAEMON_URL`, `dkgHome` is not used. Hermes needs `dkg hermes setup`
  once after the update; for a node on another computer, set `DKG_AUTH_TOKEN`,
  or, after the setup, `dkg_home` to that folder next to `daemon_url` in
  `$HERMES_HOME/dkg.json` (the setup rewrites that file). (#4438, #4467)
- A change of a private graph's member list no longer turns the graph's
  catalog off on nodes that hear of it from another member first: a node takes
  the list and its version together from the curator. Of each member, the
  newest 16 signed permissions for its nodes are read. Please update the nodes
  of all members, not only the curator's. (#4513)
- `/api/status`, `/api/info` and log telemetry report auto-update as the
  updater runs it. A node that updates by the network default is shown as on.
  A source checkout, and a node that only checks for new versions, are shown
  as off. (#4444)
- A full sync queue is reported as `saturated` even while the slots reserved
  for shared memory and metadata have room. `GET
  /api/diagnostics/backpressure` now lists each pool with its own counts and
  limits in `pools`, and four new `dkg.backpressure.pool_*` metrics export
  them. (#4448)
- A queued publish of a named asset no longer ends as `finalized` with its
  local records missing. The job stays `broadcast` or `included` until the
  node has repaired them, and no second transaction is sent. While it waits,
  publishing another version of that asset is refused with a 409. If the
  repair can never succeed, end the job with `dkg publisher clear-job <id>
  --allow-pending-transaction`; the daemon log gives the reason. Jobs that
  were already closed this way are not repaired. (#4457)
- Backups that the OpenClaw, Hermes and Prime Agent setup makes of the agent's
  config keep the owner, group and mode of the original. Older backups are not
  changed: run `chmod 600` on `openclaw.json.bak.*`, `config.yaml.bak.*` and
  `settings.json.bak.*` files that hold a token. (#4454)
- `dkg peer info <peer-id>` shows the peer you ask for. `GET /api/peer-info`
  now answers 400 with the code `INVALID_PEER_ID` when `peerId` is not a full
  peer ID; before, it answered 200 with an empty snapshot. (#4450)
- Discarding a name that has no draft answers `404 KA_NOT_FOUND`, and an asset
  of an older version `409 LEGACY_KA_READ_ONLY`. Before, both answered 500.
  (#4524)

### Fixed

- Queries with a `UNION` at the top level of `WHERE` now read every asset of
  the context graph. Before, such a query without a `view` read only the
  context graph's own graph and left out the other assets without saying so.
  With a `view`, `DISTINCT`, `ORDER BY`, `LIMIT`, `GROUP BY` and counts were
  refused; they now work over the whole answer. (#4480)
- Counts and groups over published and shared data together
  (`includeSharedMemory`) now cover both as one set, also with a `UNION`.
  (#4468, #4480)
- Registering a context graph now looks its name up on chain first. If the
  same owner registered it already, for example from another node, the node
  uses that registration, answers with `alreadyOnChain: true` and pays no
  second deposit. Two nodes that register it within the same few seconds can
  still both pay, and a name whose registrations are all retired is
  registered, and paid for, anew. If the chain gives no answer, nothing is
  sent and you can try again. A name that can't be used from this node is
  refused with the reason and what to do, and the graph stays as it was. `POST
  /api/context-graph/register` answers `503` in the first case and `403
  CONTEXT_GRAPH_NAME_TAKEN` in the second. (#4436)
- A context graph that only its list of agents, peers or participants makes
  private is now always registered as private, also when the node knew no
  curator for it. The node stores that, so the graph stays private there when
  the list becomes empty. (#4436)
- A first publish whose transaction is mined after the node stopped waiting
  for it is now recorded as published, also after a restart. Publishing again
  before that returns the original transaction once it is confirmed. While it
  is still pending, the answer is a `504` with its hash, and no second one is
  sent for up to 15 minutes. After a refusal for missing funds you can publish
  again right after a top-up. (#4453)
- When the node's primary wallet can't pay for registering a context graph,
  funded publisher wallets go on with other jobs. The waiting job says which
  wallet to top up. First publishes into a new context graph that arrive
  together, or while it is being registered, share one registration, and all
  of them go through. (#4481)
- A queued publish now waits for a top-up in three more cases: when only the
  TRAC for registering its context graph is missing (the message says so),
  when the node's primary wallet can't pay for that registration while other
  wallets keep paying for other jobs, and when a wallet is empty or nearly
  empty and the RPC endpoint refuses to estimate the gas, whatever words it
  uses. The error states the wallet's balance and the transaction's cost.
  (#4490)
- Shares into a sub-graph now reach a member behind a relay right away, also
  after a large sync over the same connection. Before, they could take a
  minute or more, and several minutes to reach the graph's owner. (#4489)
- Members of a public context graph can write into a sub-graph right after its
  owner created it, even before any other node holds it. The node finds the
  owner through the wallet in the graph's id, without holding up other writes
  into the graph. While the owner hasn't answered yet, the write is refused
  with `503 SUB_GRAPH_LOOKUP_UNAVAILABLE`, which asks you to send it again,
  not to create the sub-graph. (#4492, #4524)
- You can write into somebody else's new public context graph right after
  subscribing, also when its name has no owner's address in it. Before, the
  node refused the write until the creator had added something. (#4487)
- A write into a public context graph you have just subscribed to waits for
  the graph's definition or asks you to try again, instead of reporting an
  unknown graph. Graphs you subscribed to earlier get a missing definition
  when the node starts. (#4495)
- The first write of a member into a new, still empty private context graph
  waits up to 20 seconds for the node to confirm the graph, and starts that
  check itself. If it takes longer, the answer is `503` with `retryable:
  true`, instead of a `400` that asks to subscribe again. A write that waits
  for its graph and then for a sub-graph is answered within about 25 seconds
  in all. (#4507)
- Publishing a new version of an asset now waits up to 30 seconds while the
  node applies other changes to the same graph, and gives way to a newer share
  of the asset. If it can't go ahead, the answer says whether you can send it
  again: `503` with `retryable: true`, or `409 PUBLISH_INTENT_STALE` when
  sending the same `POST /api/update` again would replace that newer share.
  Before, it was a 500 at once. (#4501)
- Members of a private context graph receive assets that are published in
  quick succession sooner, also when they use a public RPC endpoint with a
  request limit. (#4516)
- A node that gets a "busy" answer for a missing asset now asks the next free
  Core right away, so new assets no longer wait behind one busy Core. When all
  Cores are busy at once, an asset can arrive a little later than before.
  (#4511)
- When a share expires, by default after 30 days, the name of its asset can be
  used again, with the same asset number. Before, every later create, write,
  discard and `wm/pull-from` of that name failed with `409
  KA_PROMOTE_RECOVERY_REQUIRED`, for good. Using the name again gives up the
  old share for good, also its private content on the author's node, which
  can't be shared again after that. If a version is published, the name goes
  back to it. A `wm/pull-from` that finds nothing to give back changes nothing
  and answers `409 PULL_FROM_EMPTY_SOURCE`. This also frees names that were
  taken before the update. A node also keeps its own records of its own assets
  when it syncs with another member; before, a member that still had the old
  record could hand it back. (#4510)
- An author's new shares now reach the other members of a context graph right
  away, also after one of the author's earlier shares there has expired
  without being published, or holds private content only. Two cases are left.
  An expired share keeps the later ones back while a publish of it hasn't
  ended. In a registered private graph, a published asset that holds private
  content only still keeps them back. (#4524)
- An asset can be queried right after you published it, also when the node's
  periodic look at the chain recorded it first. Before, every query for such
  an asset could fail with `ambiguous publisherPeerId metadata`. (#4509)
- A node that holds a published Knowledge Asset only as a share from an older
  version now stores the published copy from it, checks it against the chain
  and then removes the share. It can then serve and prove the asset. A share
  that says more than the published copy stays. (#4469)
- A Core whose RPC endpoint is a little behind no longer takes a good asset
  for damaged and skips it. It reads its new challenge again for a few
  seconds, and logs the warning `rs.tick.rpc-endpoint-behind` if the endpoint
  stays behind. (#4434)
- After a redeploy of the `KnowledgeAssetsLifecycle` contract, a Core signs
  storage acknowledgements for the new contract without a restart. (#4459)
- A node whose store is slow for a moment goes on starting. It asks again for
  up to 75 seconds, for each of two reads, instead of ending at the first
  timeout. A node also no longer writes its ownership tag to an external store
  when it couldn't read who owns that store. (#4455)
- After a start, a query to the shared memory of a saved public context graph
  that isn't active yet answers with a 503 instead of no rows. Its text says
  that shared memory is still loading, and that published data can be read
  meanwhile. (#4433)
- After a start, a node asks again within seconds when it had to put off the
  check of which context graph an asset belongs to, instead of waiting for the
  periodic sweep. (#4326)
- A node now finds and fetches a published asset even if its RPC endpoint left
  out the event that announced it. (#4483)
- Before a node counts an asset as settled, it now waits at least ten seconds
  (five blocks are one second on Base) and asks the chain once more which
  asset is at that position, so a short reorganisation of the chain no longer
  leaves an asset out. (#4493)
- With [read graphs](docs/use-dkg/read-graphs.md) on, a large build on the
  Oxigraph server that `dkg init` sets up goes on after a crash or a killed
  process instead of starting over. A graceful stop in the middle of a copy
  still starts it over. (#4293)
- A full disk or a crash while the node's `config.json` is being saved no
  longer leaves it empty or cut off: it is written to a new file that then
  replaces the old one. A `config.json` that can't be replaced, for example
  one that is mounted on its own into a container, is still written in place.
  (#4435)
- Listing context graphs no longer waits for a slow store to say whether your
  join approval is still being completed. The list answers in time, and the
  next one reads that state again. (#4432)
- In private graphs, a share that reaches a member a second time is now
  answered as done. The log no longer shows an error for it, and the sender
  stops sending it again. (#4456)
- When a node short of disk space deletes old public shared-memory snapshots,
  it now also deletes their page index rows from its SQLite database. Rows
  left by earlier versions are cleared in the background. (#4441)
- The `agents` graph no longer collects a new registration time for every
  profile heartbeat. A node keeps one time per agent, the earliest usable one
  it has seen, and removes the extra ones it stored. How current an agent is
  still comes from `dkg:lastSeen`. (#4449)
- A peer seen recently is no longer left out because another profile of the
  same wallet holds an older date for it. (#4461)
- The log event `async_promote_attempt_failed` now names the cause of a share
  that failed after it was committed to shared memory. Its field
  `swmCommitObserved` was always `false`; it is now `true`, `false` or, when
  that isn't known, `null`. (#4447)
- On a node set up from source, `dkg update` now says so first and lists the
  commands that bring it to the newest version. (#4428)
- Line breaks and escape sequences in names, messages and refusals from other
  nodes no longer add rows to what the `dkg` commands print, or lines to
  `daemon.log`. `dkg context-graph join-requests` now shows the name and the
  time of each request. `--json` output and API answers are unchanged. (#4451)
- The dashboard's Share dialog says that a context graph is open to anyone
  only when it is public. It shows when its lists are loading or why they
  didn't load, and why an agent can't be removed or a join request can't be
  answered. (#4446)
- The dashboard's live updates now send the API token in the `Authorization`
  header instead of in the address. (#4464)
- When a question no longer fits the local model's context, the model can ask
  you for an identifier it lost. The `catalogSlug` filter of saved queries
  accepts the slug as a read returns it. (#3239)
- The MCP server and the OpenClaw adapter now ask again when the node says it
  is briefly busy, and otherwise report the node's reason. Writes are never
  repeated on their own; the error says when to try again. (#4458)
- Memory searches through the MCP server, OpenClaw and Hermes now name the
  parts of memory they couldn't read, so missing hits aren't taken for an
  empty memory. While shared memory is still loading after a start, the MCP
  tools for entities, activity and agents show the published data and say so.
  (#4458, #4467)
- While shared memory is still loading, a memory search doesn't wait for it
  and answers with the rest at once. An empty entity lookup through the MCP
  server says which part of memory was read. Hermes says it is offline only
  when the node doesn't answer at all. (#4497, #4498)
- Chat capture now shares a turn only once it knows that the session isn't
  private. It also reads your own drafts for that, so a private flag in any of
  them keeps the session private. A turn waits when either read fails and is
  shared after a later turn. A session that is private by default stays
  private. `autoShare: false` stops sharing both at the top level and under
  `capture`, whatever the other place says. (#4496)
- Hermes agents now see why the node refused a read or a file import: the
  node's message, its code, the HTTP status and when to try again.
  `dkg_status` no longer says `connected` when the node has stopped
  (`offline`) or refuses the request (`refused`). (#4443)
- Sellers can update and renew a published marketplace offer under the same
  name, also when the node's own copy of it no longer matches its seal. A node
  that stops while it publishes or renews an offer renews it on the same asset
  the next time. A first offer whose transaction is mined late is recorded as
  published, and its next renewal updates it. (#4460, #4478, #4482)
- A node that buys on the marketplace remembers which accounts it may pay
  from, so after a restart the funding page is complete within seconds instead
  of about half a minute on Base. (#4380)
- Events in an EPCIS query answer now carry their `eventID`, so you can ask
  for one again with the `eventID` filter. An event that was stored without an
  ID of its own is listed without one. (#4462)
- Publishing into a context graph whose name has several registrations on
  chain uses the one that is still active, if it is yours. Otherwise the error
  says why and what to do. When an endpoint does not return every
  registration, the node sends nothing and asks you to try again, so the
  deposit isn't paid twice. (#4524)
- An update of a published asset with `vm/publish`, or a renewal of a
  marketplace offer, that the chain confirms late is now recorded by the node
  itself, also when the published copy came from another node. While the first
  transaction is open, a repeat sends no second one for up to 15 minutes.
  `POST /api/update` does neither: look its transaction up on chain before you
  send the update again. An asset is no longer recorded with the private part
  of another update, and a publish that a newer version has replaced no longer
  holds back the next one. (#4482, #4517)
- Two `vm/publish` requests for the same asset at the same time now send one
  transaction, and both get its result, also for a new version of the asset. A
  second request with other options, such as another number of epochs, is
  asked to try again after the first. A queued publish and a direct publish of
  the same asset wait for each other: a direct one answers `503
  KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS` or `503 LIFT_JOB_PENDING_CHAIN_PROOF`
  while the other is under way, and a queued one waits up to about half an
  hour. If the second code stays, or comes with `retryable: false`, look the
  job's transaction up on chain; if it was dropped, end the job with `dkg
  publisher clear-job <id> --allow-pending-transaction`. (#4524)
- A queued publish is tried again by itself, with its usual ten tries, while
  the registration of its context graph has no result yet. When a job ends
  because its share has expired, it now says so and what to do next. A newer
  share of an asset can be queued once an older publish job has spent its
  tries. (#4524)
- Updating an asset no longer fails with `409 PUBLISH_INTENT_STALE` when,
  while the update waited, the node had only removed the earlier version's
  shared copy. (#4524)
- On Oxigraph, a page of EPCIS events now loads in a fraction of the time in
  context graphs with thousands of assets, and removing expired shares no
  longer takes longer the more shares a context graph holds. (#4524)
- Nodes that take shares from the authors' signed lists, which is the default,
  now keep a copy they confirmed until the published asset is in place, so a
  public asset stays available when its author goes offline right after
  publishing. Updates sent right after a publish are confirmed in seconds as
  well. (#4520)
- When a load-balanced RPC endpoint is a moment behind, the node now waits up
  to about 10 seconds for it before it prepares the next write from the same
  wallet, so publishing several times in a row works more often. Two publishes
  at the same time no longer count on the same TRAC allowance, which could
  make the second one revert. A transaction whose answer was lost is looked up
  before its outcome is reported. (#4519)
- When the name of an expired share has been used again, the new share stays,
  also when another node still offers the old one. A member that still holds
  the old one takes the new one with a later sync. An author's node learns
  when the graph's curator has published the asset it shared, and a node that
  gets its records back after losing its store completes them, even when the
  first sync was cut short. (#4524)
- A join request that was refused at once or could not be sent no longer keeps
  a public context graph from getting its definition. (#4524)
- A `DESCRIBE` query gives every statement once, also when several assets hold
  it or several branches of a `UNION` match it. So does a `CONSTRUCT` in the
  embedded store for statements with a blank node. (#4524)
- A curator sees which approved members haven't received their approval yet:
  `GET /api/context-graphs/pending-redeliveries` lists them, and `POST
  /api/context-graph/{id}/redeliver-approval` sends one again. Before, the
  list was always empty. (#4524)
- When the dashboard can't read a memory layer, it says so and offers to read
  it again. Before, the layer looked empty. A join request you have answered
  disappears from every place at once, and the discount shown belongs to the
  last publish. (#4502)
- The dashboard now also lists the first publish of an asset that went through
  the node's publish queue, with its transaction. New versions published that
  way are not listed yet. The panel at the bottom says when it can't load
  instead of looking empty. (#4524)
- Sharing several assets at once from the dashboard no longer stops at the
  first one that is refused. It says what was shared, what is still running
  and what failed. (#4524)
- The MCP server, the OpenClaw and Hermes adapters, the `dkg ka` commands and
  the dashboard say what has been done when an operation completes only in
  part: an asset whose share is still running is reported as created, and a
  publish whose catalog entry is pending as published. OpenClaw and Hermes
  stop a publish when the context graph's name belongs to somebody else.
  (#4524)
- Discarding an imported draft also removes the record of its file, and a file
  that is stored without extraction replaces the draft before it. Before,
  parts of the old draft stayed. (#4524)
- `GET /api/messages?peer=` with a name the node doesn't know returns no
  messages. Before, it returned those of all peers. (#4524)
- A starter ontology can be installed in a context graph again after it was
  shared. When the shared one can't be reopened, the dashboard says why.
  (#4524)
- On a full disk, a node no longer gives out an asset number it couldn't save.
  Before, it could give out the same number again later, and creating that
  asset was refused with `409 KA_SLOT_ALREADY_CLAIMED`. (#4524)
- The node logs which shares it takes from an author's signed list, and
  bounded queries that end without a result. It no longer warns that a peer
  missed a share when that peer takes the share from that list, and it removes
  temporary config files that an interrupted save left behind. (#4524)

### Documentation

- The guides say how long shared memory is kept and how to change that.
  (#4439)

## [10.2.5] - 2026-12-25

Fixes and smaller improvements after 10.2.4. Nothing changes on chain or in
the stored formats, so a node updates from 10.2.4 by restarting.

### Added

- A write, discard or `wm/pull-from` that is refused with
  `409 KA_PROMOTE_RECOVERY_REQUIRED` now says which check refused it. The
  error, the log event and the response carry `recoveryReason`, one of twelve
  fixed values. What is refused, the code and the retry fields stay the same.
  (#4386)
- The MCP server `@origintrail-official/dkg-mcp` can be listed in the official
  MCP Registry as `io.github.OriginTrail/dkg`. A workflow checks the listing
  and publishes it after a release. (#4344)

### Changed

- A peer counts as a member of a private context graph when it holds the
  member's signature or is on the curator's member list. Nodes that kept a
  member list from before their start ask the curator for it once. If you
  curate a private context graph that isn't registered on chain, check its
  member list once after the update.
- `GET /api/epcis/events` reads the fields of only the events on the
  requested page. Before, every matching event in the context graph was read,
  sorted and then cut. A page of 100 from 20,000 events took 4.5 seconds in a
  local test and now takes 0.4. Rows, order and page tokens stay the same.
  (#4404)
- Listing the publish jobs of one context graph no longer reads the jobs of
  all others. With 20,000 jobs in 50 graphs a listing went from 3.7 seconds
  to 0.07 in a local test. (#4395)
- Text with many line breaks or quotes takes up to seven times less memory
  while a node holds it, for example during a sync. (#4400)
- The MCP server sends a token that is kept in a file (`auth.token`,
  `node.token` or `node.tokenFile`) only to this computer or to the address
  named with it. For a node on another computer, set `DKG_API` and that node's
  own `DKG_TOKEN`. The startup line and the hint after a 401 name a token file
  that was left out. (#4422)

### Fixed

- Removing shares that are past the shared-memory time limit, 30 days by
  default, no longer keeps the store busy. A node now asks the store where the
  data of an expired share is and deletes only there. Before, it tried every
  entity of the share in every shared-memory graph of the context graph, up to
  millions of requests for one share, and a large node never got through them.
  One run, every 15 minutes, removes up to 1,000 expired shares, and the log
  says when more are waiting. A node that was behind works its old shares off
  after the update, about half a day for 50,000 of them. What a newer share
  also holds stays. So does a share made with 10.0.6 or earlier that lies in
  the graph of its asset, because nothing on the node tells whether that asset
  was published. (#4420, #4429)
- A node whose store has no fast listing of its named graphs, such as
  Blazegraph, no longer reads that whole list several times in a row while
  it writes. The node keeps the list itself and checks it against the store
  from time to time, but any write that finished during a check made it
  start over. It now adds the graphs such writes created to the list it has
  just read, removes those they emptied, and starts over only after a write
  whose graphs it does not know or whose effect it could not read. Writes to
  one graph at the same time no longer make the node read the whole list
  either, unless they keep emptying that graph. (#4405)
- A published asset whose next version is sealed and staged, but not
  published yet, no longer keeps the VM reconcile of its context graph from
  finishing. The node compared only the staged version with the chain, took
  the asset for missing and kept asking its peers for it. After each
  restart it also checked all later assets of the graph again. Now the
  confirmed copy settles the asset if the node holds exactly the version that
  the chain records, and the lookup that queries use resolves to it. The size
  limits of a query do not matter here. A copy with access settings that the
  node has no matching record of still waits until sync has written it again.
  The staged version stays as it is. (#4382)
- A Core collects the proof of an older asset in a large context graph in a
  fraction of a second. It now reads the asset by name. Before, the store
  went through the whole graph, which could take longer than its limit of 30
  seconds and cost the node that proof. (#4419)
- On Blazegraph, a write to a member graph of a read graph no longer reads
  a whole graph that many assets share only to see whether it is empty: a
  root graph, a shared-memory bucket, the data graph of an on-chain
  context graph ID or a verified graph. The check ran before and after
  each such write and read every triple, while every other write waited:
  more than 20 seconds in total for a graph of ten million triples in a
  local test. It now stops at the first triple, for up to 16 such graphs of
  each read graph that the write changes. A write to several member graphs
  still reads those of a single asset whole for this check, and a delete by
  subject prefix still takes longer the larger its graph is. (#4383)
- `dkg stop` now also stops a node that is still starting. Before, it failed
  with "Cannot read API port" and the node came up a moment later. On
  Windows a stopped node no longer comes back by itself. When a node doesn't
  stop in time, the command says so and exits with 1. `dkg update` and
  `dkg rollback` stop the node the same way. (#4397)
- A member of a private context graph that missed more than 64 direct shares
  of one sender, for example while it was offline, opens the next ones again.
  Before, it refused every later share of that sender until the graph's keys
  changed, and got the data only later, through sync. The receiving node now
  moves forward by up to 10,000 messages, after checking the sender's
  signature. Only the receiving node needs the update. (#4388)
- When a Core takes a share only on a second try, the sharing node now counts
  that and goes on sending it new shares of the graph. Before, a node with
  one connected Core could log `reached no peer` for up to ten minutes, and
  readers of that Core saw the new shares only after that. (#4390)
- On a node with the `blazegraph` backend, two more kinds of query return the
  right rows: an `EXISTS` inside an `EXISTS` that uses a variable from the
  outermost level, and a `BIND` inside an `EXISTS` that reads an outer
  variable. Before, rows were missing or too many, without an error. A query
  that needs more than the node can declare safely runs as it was written.
  (#4401, #4411)
- A query that names no context graph now says why it returned nothing. If
  the caller may not read one of the graphs on the node, the empty result
  carries `denied` with the code `UNSCOPED_QUERY_DENIED`. If a graph can't be
  checked right now, the answer is a 503 that can be retried. On a store that
  can't serve such a query it is a 400. Each message says what to do: name a
  context graph. The command line and the agent tools show it. (#4393, #4410)
- When a curator's node refuses a join request, the error now gives the
  reason, for example that it doesn't know the graph. Before, it said that no
  curator could be reached. (#4396)
- After a restart, a node goes on waiting for an OpenClaw that was still
  connecting, and the panel then shows it as ready or gives the reason.
  Before, the panel stayed at "connecting" for good. (#4408)
- A Core keeps the addresses of a connected peer for as long as the peer is
  connected. Before, it forgot them after an hour and could no longer tell
  other nodes where to find that peer. (#4398)
- On a busy node, a healthy RPC endpoint is no longer counted as failing when
  the request only waited too long in the node's own queue. (#4402)
- With `randomSampling.walPath` set, a Core goes on sending proofs when that
  file can't be written, for example on a full disk. Before, it paid for the
  challenge of every proof period and then sent no proof. The node logs the
  failed write once per period. (#4303)
- A shared-memory download from another node stops as soon as it holds more
  rows than that node declared. Before, the node went on collecting until the
  round ran out of time, and then threw it all away. (#4394)
- A node that is shutting down starts no new sync with a peer, so it stops
  cleanly instead of being ended after a timeout. (#4387)
- The Programs page shows Programs as off until they are switched on. Before,
  a node where nobody had switched them on listed every tool and refused only
  at the approval. (#4385)
- The provenance trail of an entity shows when it was created and promoted,
  and by which agent, from the node's own records. Before, these steps had no
  time and could name the wrong agent. (#4389)
- Two error messages no longer point the wrong way. A refused shared-memory
  catch-up gives the other node's own reason instead of
  `cgId mismatch in host response`. A publish with a seal for a contract that
  has been replaced says how to replace the seal. (#4391)
- Cores no longer log two warnings about a dropped share each time the node of
  a graph's owner introduces itself. (#4392)
- `dkg index` applies an exclusion to a linked contract folder in either
  spelling, the link's path or the real one, and warns about contracts that
  are left out behind a linked folder. (#4399)
- `GET /api/epcis/events` and `dkg epcis query` also list events that were
  captured with 10.0.7 or later, with the address of their asset. Before, they
  found only older ones. Captures without a public part are not listed yet.
  (#4413)
- After a restart, a shared-memory query of a public context graph answers
  with a 503 that can be retried until the node has loaded the graph again.
  Before, every node but the creator's answered with an empty result, which
  looked like no data. On the creator's node, the list of sub-graphs keeps its
  verified counts in that time instead of showing zero. (#4415)
- The first publish into a new context graph goes through while an RPC
  endpoint is down, as long as more than half of the configured endpoints
  answer. Before, all of them had to. With fewer answers it is a 503 with the
  code `RPC_ENDPOINT_MAJORITY_UNAVAILABLE`, and a publish job tries again
  later. (#4414)

### Documentation

- The install guides say what to do when `dkg` isn't found after the install.
  (#4406)
- The README and the guides are shorter and match this release. New pages
  show how to check the marketplace on your node without paying and how to
  run a first Graph Computer Program. (#4299)
- The demos now live in `examples/demo/` and the reports of earlier test
  runs in `docs/reports/runs/`. Run the demos from their new folder. (#4300)

## [10.2.4] - 2026-12-24

10.2.4 improves publishing and catching up, most of all on Base, where a
new block now comes every 0.2 seconds. A first publish into a new context
graph goes through without a registration before it. A node that was
offline gets to the latest versions several times faster, and on Base it
can also catch up after more than a month. A publish that is confirmed on
chain stays confirmed when the store is busy right after it. The
marketplace keeps better track of a budget, and members of a private
context graph reconnect to its curator after a restart. The node UI opens
context graphs at once, shows the answers of more OpenClaw agents, and
says what to do when OpenClaw or a document import does not work.

### Fixed

- On chains with more than 64 registered context graphs, such as Base since
  early December, the first publish into a new graph failed: to look up the
  graph's name, the node searched more old event logs than it allows itself.
  It now reads all names in one request per RPC endpoint, for up to 10,000
  graphs. (#4374)
- A node on Base that was off for more than about a month could not catch
  up, and a new node never finished its local chain index, because the
  default RPC endpoints do not serve logs that old. The defaults now have
  `https://base.gateway.tenderly.co` in place of `https://base.drpc.org`.
  Nodes that had saved the old default list use the new one automatically; a
  list of your own stays as it is. If your endpoints do not go back far
  enough, the log says which setting to change. (#4375)
- Two limits now fit Base's short block times: a scan no longer fails
  because an endpoint is a block behind, and an edge node asks for a new
  authority snapshot after 10,000 blocks instead of 2,000. (#4375)
- A node that was off for a while catches up with the chain about five
  times faster. It paused after every page of blocks it read, and since
  Base makes a block every 0.2 seconds, each day off took it 20 minutes or
  more. The log now says how far behind the node is and when it has caught
  up; until then, updated assets can show their old version. A single failed
  request no longer slows it to half that pace for the rest of the way: it
  asks for fewer blocks at once only after two failures in a row.
  (#4363, #4378)
- A synchronous VM publish that is confirmed on chain stays confirmed when
  the node then fails to clear shared memory, for example because the
  store is busy. That covers the asset's own copy and, if the request asks
  for it with `clearAfter`, the rest of shared memory. Before, the caller
  got an error, peers could miss the finalization message, and a retry
  could fail with `KaIdAlreadyMinted`. Now the node logs a warning, and if
  the clear that `clearAfter` asks for fails, the answer says so in a new
  field, `sharedMemoryClearError`. (#4361)
- After a synchronous VM publish is confirmed, the node now tries for up
  to 15 seconds to mark the asset as published if the store is busy.
  Before, one refusal left the asset's record at `promoted` for good, and
  the node refused every later change to that asset. Other changes to the
  same asset wait until the record is written. (#4362)
- Marketplace calls are no longer refused while their budget has room for
  them. For each call the node adds up what the budget has used on chain
  and what the node's own calls may still cost. A call whose receipt had
  landed left the second number only when the node looked again, every five
  minutes, and until then it counted twice. So right after a seller landed
  its receipts, a buyer could get HTTP 402 `soft_ceiling`, with the advice
  to top up, while half of the budget was left. The node now looks which
  calls landed before it refuses one, and the refusal says what is really
  left. If the chain does not answer at that moment, the node sends nothing
  and replies with HTTP 503 `gateway_busy` and a `Retry-After` header. (#4358)
- The marketplace's funding page no longer fails when the node can't read
  which accounts pay for it. It shows the wallets' balances and the accounts
  it knows, and says that the list isn't complete. (#4381)
- After a restart, an approved member of a private context graph connects
  to the graph's curator again. The node kept the curator's address from
  the approval but did not dial it, so a member with no other path to the
  curator silently stopped getting the graph's shared memory. The node now
  dials its curators in the background while it starts, and tries every
  address its graphs have saved for them. A curator without a saved
  address is looked up by its peer id. A curator that is down just then,
  for example because both nodes update at the same time, is tried again
  after 1, 2, 5, 10 and 20 minutes, and every 20 minutes from then on,
  until the two are connected. (#4228)
- While a snapshot of one graph runs, a due retry of a failed refresh in
  another graph no longer waits for a busy refresh worker to finish. The
  paused graph was counted as if it used the free worker. (#4365)
- When a later check of an applied catalog fails, for example because its
  provider can't be reached for a moment, its status stays `applied`, with
  the head and counts of the last check that worked, and `lastError` says
  why. It used to change to `failed` and lose them until the next check
  that worked. For private catalogs, each `rfc64Catalog.privateRecovery`
  entry in `/api/status` now has `failingTargetCount`, the number of
  catalogs whose last check ended with an error. (#4366)
- On a node with the `blazegraph` backend, a filter inside `EXISTS` or
  `NOT EXISTS` can now compare with a variable from outside it when a query
  spans several assets. Blazegraph ignored that comparison: a query for the
  messages that belong to only one session, for example, also returned
  those that belong to several, and gave no error. The node now declares
  the compared variables in the query it sends. Queries to other stores are
  unchanged. A Blazegraph configured as `sparql-http` does not get the fix,
  because the node cannot tell which store answers there. Four rarer kinds
  of query stay wrong on Blazegraph; #4369 has a way around each. (#3958)
- The node UI opens a context graph that is in the sidebar's list at once.
  Before, the page could stay on "Loading context graph…" until the node had
  answered with the whole list again, which takes long on a busy node. The
  page now uses the sidebar's list and refreshes it in the background. A
  graph without a project profile opens too, with a line that points to its
  memory layers. (#4286)
- The chat in the node UI now shows the answers of OpenClaw agents that
  run on OpenClaw's default runtime for OpenAI models. Since version
  2026.5.2, OpenClaw keeps an agent's final text private on that runtime
  unless the channel asks for it, and the DKG channel did not ask. So the
  chat could say "OpenClaw did not return a text reply" although the agent
  had answered. If you have set `messages.visibleReplies` in OpenClaw, the
  chat follows that setting, as before. (#4359)
- When OpenClaw does not answer after you connect it, the chat panel in the
  node UI now says why and what to do. The node waits up to 150 seconds and
  then records the reason, but the panel kept saying that OpenClaw was
  finishing setup and that the chat would go live by itself. It now shows
  OpenClaw as offline, with the reason. A Refresh that comes before
  OpenClaw is up no longer removes the chat tab. (#4368)
- When someone imports a PDF, Word, PowerPoint or Excel file on a node
  without a document converter, the API and the node UI now say so. The
  node stores such a file but takes no text from it. Before, the API
  suggested sending the file as `text/markdown`, and the import dialog said
  that support was coming soon. Both now say how to add a converter:
  install `markitdown` with its pdf, docx, pptx and xlsx extras on the
  node's PATH, restart the node and import the file again. The CLI README,
  the node skill and the MCP README no longer promise these imports on
  every node. (#4367)
- `dkg index` again indexes a folder whose own `package.json` holds more
  than `type` and `sideEffects`, such as `imports`, or `private` next to
  `type`. 10.2.3 left such a folder out without saying so, even when it was
  a package's whole `src/`. A nested `package.json` now makes its folder a
  project of its own only if it has a `name`; without one, the folder
  belongs to the package around it. It still stays out if the file says
  nothing but `"private": true`, or if `pnpm-workspace.yaml` excludes the
  folder, which now also counts when the file holds only `type` or
  `sideEffects`. Neither applies to a package's own `src/` or `contracts/`.
  The command also names the folders with source files that it leaves out
  because of their `package.json`, unless a selector excludes them. (#4356)

## [10.2.3] - 2026-12-23

10.2.3 keeps read graphs on Blazegraph in service while the store is
busy. A node no longer rebuilds correct read graphs when it cannot read
a context graph's list of sub-graphs and child context graphs: it pauses
them and puts them back within seconds. Builds go on when a request
expires in the store's queue, keep what they copied through store
failures, keep their read of a large member graph while slow writes hold
up its copy, and no longer copy such a graph again because the count
that ends its copy timed out. Full checks retry an interrupted probe on
its own. An asynchronous VM publish no longer waits without a limit
behind a slow publisher operation. A node that could not fetch an
updated asset tries again after a minute, also when it follows many
graphs. The node UI serves its scripts and styles without slowing down
on an unusual `Accept-Encoding` header, `dkg index` handles a repository
without a pnpm workspace, and the standalone MCP server starts when
`npx` or a global install launches it.

### Added

- `server.json`, `glama.json` and a manual workflow,
  `publish-mcp-registry.yml`, that list the DKG MCP server
  (`@origintrail-official/dkg-mcp`) in the MCP Registry and in MCP
  server directories that read it. The workflow publishes a released
  version once it is on npm. (#4344)

### Changed

- `dkg index` now indexes a repository without `pnpm-workspace.yaml` as
  one package, named by its root `package.json`. It reads that source tree
  once per language and skips dependency and generated folders. Root and
  document IDs now sit under a namespace for the checkout:
  `--repository-id <id>` sets one that stays the same across checkouts,
  and `--legacy-root-ids` keeps the IDs earlier versions published.
  `dkg context-graph create` and `add-agent` accept both `--agent` and
  `--allowed-agent`, and a share that cannot reach a member of a curated
  graph now suggests checking that the allowlist names DKG agent addresses,
  not wallet addresses. (#4282)
- Installing an MCP integration from the registry now suggests config
  files only for the clients an integration lists, if it lists any. For
  an integration that lists only `dkg-node`, the CLI explains that the
  node does not run the server itself, says how to add it to Cursor or
  Claude Desktop by hand, and leaves the node's auth token out of the
  example. (#4259)

### Fixed

- A busy store no longer makes the node rebuild read graphs that are
  correct. After a write that may change which sub-graphs and child context
  graphs a context graph has, as a publish may, the node reads that list
  again. When the read failed, for example because it waited too long in
  the store's queue, the node marked all the context graph's read graphs
  dirty and rebuilt them from empty, a build in progress included, and it
  reported the write as failed although the write had run. Now those read
  graphs only pause. The node keeps them up to date, reads the list again
  within seconds, and puts them back in service as they are; it rebuilds
  only those whose member graphs did change. They pause too after such a
  write that the store did not answer, until it can no longer change the
  list: before, they could be served without a sub-graph that the store
  registered late. The daemon log says which read graphs paused, came back
  or were marked dirty, and why, on lines that start with `[read-graph]`. (#4308)
- On Blazegraph, a read-graph build no longer copies a large member graph
  again because the count that ends its copy timed out. The build records
  that the count is due before it counts, and a later build starts with
  the count; it copies the graph again only if the count falls short. The
  count gets 280 seconds or the configured store timeout, whichever
  is longer. HTTP timeouts still apply. Writes can continue during
  the count. A node that goes back to an earlier version while a count
  is due starts that build over. (#4307)
- On Blazegraph, a read-graph build no longer loses its read of a large
  member graph while slow writes make its copy wait. Each lost read
  started the graph's copy over, so under steady writes a graph of a few
  million triples could fail to copy. The read now takes another 1,000
  rows every second while the copy waits, so Blazegraph no longer closes
  it after 30 idle seconds. It reads at most 180,000 rows ahead of the
  copy, and stops once they take 128 MiB, or the 1,000-row batch that
  reaches it: about three minutes of waiting for typical rows, less for
  wide literals. That room comes back only as the copy takes rows, so a
  copy that stays slower than the read over many windows still runs out
  of it, after about five minutes with a window taken every two minutes.
  Blazegraph then closes the read. The copy still copies the whole
  windows it had read, then reads the graph again as before, leaving out
  what it already copied. (#4347)
- A read-graph build now sends a copy or drop batch again when the batch
  waited too long in the node's store queue and was never sent. Before, one
  such wait ended the build, and the next one read a large member graph
  again from its start. Its other steps are taken again the same way, and
  writes to its member graphs go on between two tries. (#4309)
- A read-graph build can now retry its check for remaining triples when
  the store queue times out before sending the query. A brief queue delay
  previously sent the whole build into backoff. (#4309)
- A read-graph build no longer loses what it copied when the store fails
  as the build publishes the read graph, or as a later build takes over its
  progress. Before, two such failures in a row made the next build empty
  the read graph and start over. (#4309)
- Full read-graph checks retry an interrupted member probe separately
  and recheck any earlier probes invalidated by a write before comparing
  totals. When a write invalidates the final count, the checker stops
  issuing queries for that attempt and starts the count over within
  the existing retry budget. (#4312)
- A read-graph build or removal sizes each batch by the time its own work
  takes, no longer counting its wait for the read graph while writes to
  the read graph's member graphs go first. On a node with steady writes,
  that wait alone kept its batches small. (#4296)
- On nodes with a dedicated publisher storage queue, an asynchronous VM
  publish request no longer waits without a limit for the publisher's
  lock. While a slow operation held the lock, requests could wait past
  the caller's own timeout and still create jobs afterwards. A request
  now waits for the lock at most as long as the store queue's wait
  limit, 10 seconds by default. If it does not get the lock in that
  time, the node creates no job for it and replies with HTTP 503,
  `jobCreated: false` and `Retry-After: 1`, so the caller can send it
  again. A request that has acquired the lock continues normally. (#4348)
- A node that could not fetch an updated asset tries again when its log
  says it will, after 60 seconds at first. The retry used to wait for the
  node's next turn on that context graph, which takes minutes on a node
  that follows many graphs. A refresh held back for 30 seconds, because the
  new version is already staged, starts on time as well. (#4354)
- Serving the node UI's scripts and styles no longer slows down on an
  `Accept-Encoding` header with a long run of spaces inside an item: the
  node now reads each item's weight from the text after its first
  semicolon. It picks the same encoding as before. (#4301)
- The standalone `dkg-mcp` server now starts when npm launches it
  through its bin link, as `npx` and global installs do on Linux and
  macOS. Before, it exited at once without starting. `dkg mcp serve`
  was not affected. (#4344)

## [10.2.2] - 2026-12-18

> **Corrections since the release.** Read the [marketplace contract checks](docs/release-notes/v10-2-2.md)
> before changing contracts. The guides now also say
> [how much a crash of the embedded store can lose](docs/use-dkg/storage-sparql-http.md#embedded-snapshot-timing) (#3960),
> [which `stream` values a chat call takes](docs/use-dkg/marketplace-buying.md#streaming-chat-clients),
> [what `syncGraphHolds` lists](docs/references/api.md#peer-diagnostics) and
> [what a sampled read-graph check covers](docs/use-dkg/read-graphs.md#2-wait-for-ready-then-run-the-full-check).

10.2.2 opens the marketplace to every node UI user and makes read graphs
on Blazegraph faster and steadier. Sellers can list a new service from
the running epoch and serve OpenAI models through the Responses API, chat
calls can ask for a streamed answer, and marketplace answers name each
seller's node. Read-graph builds copy about 13 times faster on
Blazegraph, copy large graphs in bounded pieces and go on where they
stopped, and Blazegraph containers get a bounded heap: new ones from
`dkg init`, older ones through `dkg store blazegraph-heap`. A newly
subscribed public context graph becomes writable sooner when a peer
stalls, and a node that serves syncing peers uses less CPU. A node now
follows `enableRelayServer` on either role and keeps its default agent's
token and keys after a store reset.

### Added

- Marketplace sellers can set `backend.api` to `responses` for an OpenAI
  service and choose `reasoningEffortWithTools` for tool calls. Buyers
  keep the same API. Reported output usage includes reasoning tokens.
  Existing services continue to use Chat Completions. A Responses service
  needs at least 16 output tokens per call and refuses smaller requests
  before they reach the backend. (#4248, #4256)
- Marketplace chat calls (`POST /api/marketplace/v1/chat/completions` and
  `POST /api/marketplace/agent/chat`) now accept `"stream": true`, which
  they refused with 400 before. The node waits for the paid answer, then
  sends it as server-sent events: a `chat.completion.chunk` with the whole
  text or the tool calls (each with `index`), one with `finish_reason`,
  one with `usage` and `marketplace`, then `[DONE]`. Charges are
  unchanged, refusals keep their status and JSON body, and a `stream` that
  is not a boolean is refused with 400. (#4227)
- Marketplace answers now carry a seller's node name beside its numeric
  id: `sellerName` on offers in the catalog, service and seller answers,
  on `activity` calls and on `reconciliation` rows, and `name` on seller
  storefronts and on `GET /api/marketplace/seller`. The name comes from
  the seller's on-chain profile, without control characters and cut to
  100 characters, or is `null`. It is display text only: two sellers can
  share a name, and routing and accounting keep using the id. RPC usage
  diagnostics now list `profileStorage.getName` (version 7). (#4274)
- `GET /api/status` now shows a node admin the node's pending Verifiable
  Memory refreshes in `vmRefreshPressure`: for up to 32 context graphs,
  `graphHash` (the first 16 hex digits of the SHA-256 of the graph id),
  `held`, `retrying`, `oldestAgeMs` and `nextRetry` with `at`, `failures`
  and `reason` (`timeout`, `failed`, `chain-behind`, `version-unavailable`
  or `no-current-copy`), and `omittedGraphs` for the rest. Other callers
  do not get it. (#4239)
- `GET /api/peer-info?peerId=...` now shows a node admin, in
  `syncGraphHolds`, the context graphs the node holds back from that peer
  after it could not serve a whole-graph sync: `total`, and up to 64
  `entries`, soonest release first, each with `contextGraphId`, `scope`,
  `reason` (`store-deadline` or `too-large`), `refusals` and `heldUntil`
  (epoch milliseconds). Other callers do not get it. (#4241)
- A context graph now accepts any number of Program approvals made through
  the API. Before, the 257th was refused with
  `PROGRAM_CONFIGURATION_LIMIT`, and running a Program checked the same
  cap. Routes, approvals in `config.json` and single runs keep their
  limits. With `page=true`, `GET /api/programs/bindings` and the
  graph-computer SDK's `programs.listApprovalsPage` return enabled
  approvals a page at a time as `{ items, nextCursor }`: 50 by default, up
  to 256 with `limit`, with optional `cursor`, `search` and
  `excludeProgramPrefix`. (#4051)
- `GET /api/sub-graph/list` on the node's chat context graph now gives a
  node operator a `rootMemory` link to the node's chat sessions. Chat
  turns are kept outside sub-graphs, so an empty `subGraphs` list could
  look like lost chat history. The API reference shows how to list chat
  sessions and read one. The link holds no session ids or content.
  (#4276)

### Changed

- The node UI shows its Marketplace section to every user. Opening the UI
  once with `?marketplace` in its address is no longer needed. (#4245)
- The node UI opens every marketplace page in one NS Marketplace tab. The
  address decides the page, so links to a page, Back and Forward work, and
  the tab reopens on its page after a reload; a workspace saved with the
  old per-page tabs moves to the one tab once. Headings use the full name,
  NeuroSymbolic Marketplace, the text says what each action does and why,
  Operate's Landing view is now called Settlement, and the node UI no
  longer separates values with middle dots. (#4147)
- The node UI's Marketplace section now calls its key page and keys "API
  keys" instead of "Access" and "access keys", and its top-up
  confirmations are reworded. The page keeps its address. (#4278)
- Base mainnet nodes use `mainnet-base-marketplace` as their Marketplace
  Context Graph, as testnet nodes use `testnet-marketplace`. A node that
  turns the marketplace on needs no `contextGraphId` in its settings; a
  node that names its own graph keeps it. (#4245)
- `dkg marketplace add-service` and
  `POST /api/marketplace/seller/offerings` now list a new service from the
  running epoch when no `fromEpoch` is given, and accept the running epoch
  or a later one. Before, only a later epoch was accepted, so a new
  service could wait up to a whole epoch (about 30 days on mainnet) before
  anyone could buy it. The node still starts serving a service after a
  restart, and a price change of a listed service still takes effect from
  the next epoch. (#4253)
- `ServiceSubscriptions` 1.6.0 first checks whether consent to a buyer
  grant was signed with the party's own key, and only then asks an address
  with code for an ERC-1271 answer. An account that delegates to code
  under EIP-7702 has code, so 1.5.0 accepted its consent only through that
  code; 1.6.0 also accepts its own signature. A contract wallet consents
  through ERC-1271 as before. The ABI is unchanged, and like 1.5.0 it
  needs `PublishingConviction` 10.5.0 or later. It takes effect on a
  network once it is deployed there. (#4267)
- A node that serves context graph snapshots to syncing peers now uses
  less CPU for it and answers its other queries sooner. On the embedded
  Oxigraph store, a snapshot read takes 16 graphs a batch instead of 32,
  and answers from the Oxigraph server that `dkg init` sets up decode
  faster. In a local test with 1,000 public graphs on the embedded store,
  a node served 27% more rows a second, each snapshot took 27% less CPU,
  and the 99th percentile of short queries run at the same time fell from
  43 ms to 7 ms. (#4264, #4265, #4266)
- A catch-up job's `result.diagnostics.sharedMemory` now has the same
  counters whether or not the job ran a shared-memory round. A job
  without one now also lists `localYieldFailedPhases`, `insertedTriples`,
  `backoffWorthyFailures`, `metadataContinuationYields`,
  `resolvedSnapshotPlaneIncomplete`, `resolvedMetadataContinuationYields`,
  `alreadyHeldAssets`, `catalogDeferredAssets` and
  `supersededUnprovenAssets`, all 0. Job statuses and verdicts are
  unchanged. (#4111)
- An app that runs several agents in one process must now give the same
  sync admission limits to all agents that run at the same time. If an
  agent's limits differ, its `start()` fails with
  `Incompatible process-wide sync admission policy`; stop the other agents
  and let their sync work finish first. Before, the agents shared one
  queue that reported the limits resolved last, while each request was
  checked against its own. A node started with `dkg start` runs one agent
  at a time and is not affected. (#4224)
- `POST /api/knowledge-assets/{name}/vm/publish-async` and
  `dkg ka publish-async` now refuse an update whose author none of the
  node's publisher wallets can sign for with 409
  `PUBLISH_AUTHOR_NOT_CUSTODIAL`, before a job is created. Before, the
  node answered 202 and the job then failed with `authority_forbidden`.
  If a wallet may be able to sign, or the check cannot tell, the update is
  accepted as before, and its job can still fail that way. (#4218)
- `dkg ka publish`, `dkg ka publish-async` and
  `dkg publisher publish-async` now print a warning on stderr whenever
  `--publish-epochs` is given. A Publishing Conviction Account pays for an
  initial publish only when its lifetime equals the account's lock
  exactly; a shorter or longer lifetime is charged to the signing wallet
  at the full, undiscounted price. The request and the output are
  unchanged. The option's help and the PCA guide now explain this. (#4277)
- When a publish from shared memory is confirmed, the node now clears the
  published root entities from shared memory in batches of up to 64 roots
  per graph, where it made several store requests for each root. Clearing
  1,000 roots takes 32 store updates. The publish still answers only once
  the cleanup is done. (#4202)
- When a share reads back its claim on an asset and finds something other
  than its own claim, the error now says what it found:
  `Promote claim readback conflicting`, `corrupt` or `inconclusive`, with
  what it read for the operation id and intent, and the node logs that
  line. Before, the error said that a different promote operation had
  already claimed the assertion, also when the readback found no claim at
  all. Error codes are unchanged. (#4226)
- A node on the default embedded store (`oxigraph-worker`) saves its store
  file less often under steady writes. A background save now waits four
  times as long as the last save took, 50 ms to 5 s, instead of 50 ms; in
  a local test with 100,000 quads and 50 write bursts it saved once
  instead of six times, with 394 ms of CPU instead of 1,780 ms. A normal
  stop still saves everything, but a crash or power loss can now lose
  writes not yet saved, such as Working Memory edits, from up to about 5 s
  plus one save, where it was about 50 ms. `store.options.flushDelayMs`
  still sets a fixed delay instead. (#3960)
- A read-graph build that fails now says where, at the end of its
  warning: the step, the batch (its member graphs, the triples counted
  for it, which window of a large member graph, which send of the
  batch), how long the failed request ran and waited in the node's store
  queue, and the failures the build went on from before it. On
  Blazegraph it also names the update's `queryId` and whether its cancel
  was answered. Only the warning changes; builds do not. (#4290)
- On Blazegraph, a query that the node runs across several graphs, and in
  which it counts a match held by more than one graph once, now applies
  the query's FILTERs before removing those duplicates when they use only
  deterministic SPARQL functions. Before, Blazegraph kept every match for
  that step, even the ones a selective FILTER then dropped. Answers are
  unchanged. Oxigraph, and FILTERs with `RAND`, `NOW`, `UUID`, `BNODE`,
  casts or other functions, keep the earlier order. (#4118)
- The node UI now sends its scripts and styles gzip-compressed to browsers
  that accept it, so they download faster. The Network and Operations
  views keep the data they last showed for up to a minute; when a user
  comes back to a view, it shows that data at once and marks it as
  refreshing while it loads it again. The kept data stays in the browser
  tab, and is dropped when the UI's token changes or the node refuses a
  read. (#4255)
- The `node-ui.db` cleanup now finds expired operation phases and finished
  chat persistence jobs through two new indexes, instead of reading those
  tables 1,000 rows at a time. The first start after the update builds the
  indexes before the daemon serves: on a 2.2 GB test database with a
  million rows in each table that took about 5 seconds. Each new row in
  those tables costs one more index write. (#4223)
- A node now follows `enableRelayServer` in `config.json` on either role:
  `false` runs a Core without a relay server, and `true` lets an Edge
  serve relay. Until now the daemon ignored the setting and decided by
  role. Without the setting, or with `null`, a Core serves and an Edge
  does not; any other value that is not a boolean logs a warning and keeps
  that default. `false` with `relayCapable: true` stops the node at start.
  A Core with relay off uses the Edge connection limit and holds relay
  reservations through other nodes. `GET /api/relay/stats` and the relay
  figures in `/api/status` follow the setting, and `relay.isCore` still
  gives the role. (#4268, #4294)
- A node now refuses to start when `agent-keystore.json` cannot be read,
  is empty, is not valid JSON or has an entry it does not recognise, and
  names the file and what to do. Before, it read such a file as empty and
  could overwrite it. Except on Windows, the file must be a regular file
  owned by the user the node runs as, and the node sets its mode to 0600.
  With an empty store, the node also refuses to start when the keystore
  has agents but none for its first operational wallet. (#3991)
- A node writes far fewer log lines for queries and for peers it cannot
  identify. A query no longer logs a line when it starts, completed
  queries are logged at most once a minute with the time taken and how
  many were left out, and query log lines no longer include SPARQL text.
  A peer whose network identity probe keeps failing the same way gets one
  warning a minute, and at most 120 such warnings are logged a minute; in
  a ten-minute local test one such peer logged 20 warnings instead of
  1,200. (#4203)

### Fixed

- A running node now follows a replacement of the marketplace contracts in
  the Hub without a restart. Before, its seller, router and gateway kept
  signing for the contract they read at start: restarted nodes and nodes
  still running then refused each other's offers and requests, and a
  seller that had not restarted could not land its receipts
  (`BadSignature`). A seller now signs and publishes its offers again at
  its next periodic check, and logs how many receipts it holds for the
  old contract and their value, since they may no longer settle. (#4254)
- A marketplace seller now reads a buyer's subscription again when
  settlement disagrees with it: after a fault in a settlement receipt or
  group, or a reverted settlement batch, it drops the session key, budgets
  and pending read it kept for that subscription. Before, it kept a
  subscription it had read for the whole epoch, so when a chain
  reorganization funded the same subscription again with another session
  key or budget, it went on with the old ones. Calls caught in the change
  are refused as `Unavailable` and can be retried. (#4230)
- A newly subscribed public context graph becomes writable sooner when a
  peer stalls. Once the answers so far prove the graph's shared memory,
  the catch-up job no longer waits for a stalled peer: one that is not the
  graph's authority, has sent no rows and has left a request unanswered
  for 10 s. That peer finishes in the background. Before, writes could
  answer `503 CONTEXT_GRAPH_NOT_WRITABLE` for up to 120 s while the job
  waited. `DKG_CATCHUP_STRAGGLER_GRACE_MS` sets the grace; `off` waits for
  every peer as before. (#4234)
- A member node no longer loses a private shared-memory write that it
  could not apply at once, for example while its store was busy. It used
  up the message's Sender Key position before applying the write, so a
  later delivery of the same message was refused as a replay. It now
  keeps that key for a retry, among the 64 keys it already keeps, until
  the write is applied or refused for good. A message that fails
  authentication no longer changes the node's key state, and a sender's
  messages are applied one at a time. (#3993)
- On a context graph with older shared-memory assets still waiting to be
  retired, a node now treats an announced catalog version that it has
  already applied as done, so work waiting for the graph's catalog goes
  on. Before, it kept fetching that version again and replaying it, up to
  12 times over about 15 minutes, and each new announcement of it, on
  every connect, replayed it again. A replay that succeeded is now not
  repeated for a minute unless the assets waiting to be retired change.
  (#4138)
- A node that serves sync requests while other sync sessions hold most of
  its snapshot memory budget now bounds a new snapshot by the room that is
  left before it reads it. Before, it read, mapped and sorted the whole
  snapshot and only then refused it, and did that work again on each
  immediate retry. Shared-memory snapshots filtered by expiry are also
  read more cheaply: in a local Oxigraph test, a cold read that took over
  21 seconds now completes, with the rest of its test, in 2.7 seconds.
  (#4212)
- A node now sweeps a context graph less often while its Verifiable Memory
  reconcile pass makes no progress there. When a timed pass checks the
  graph's whole gap, resolves nothing, and finds the same chain head and
  watermark as the pass before, the next timed sweeps skip the graph for
  2 minutes, then 4, then at most 5. Before, every sweep, once a minute by
  default, checked it again and spent store time on it. A pass started by
  a chain event or by an operator, a new binding or any progress brings
  the graph back at once. (#4229)
- A Verifiable Memory refresh, which brings a held copy up to date after
  an update, now gives each of its chain reads (the asset's latest root
  and the version it pins) at most 20 seconds and cancels a read that runs
  over. Before, only the 10-minute limit on the whole attempt applied, so
  a chain read that never answered held a refresh slot for 10 minutes. A
  refresh whose read times out gives its slot back and is retried as
  usual. (#4235)
- A node keeps the context graph authority it has indexed from the chain
  when the Hub changes a contract address. Before, the change cleared the
  node's cached contract deployment blocks, and the search that followed
  could restart the authority index from a later block and drop earlier
  history. On development chains the nodes then logged that each
  registered context graph `has no finalized indexed authority` until they
  restarted, and shares into those graphs were not recorded in the
  author's catalog. (#3959)
- Refreshing a context graph's curator settings now replaces the access
  definition and its agent delegations in one store update. Before, the
  node wrote new delegations first and the definition last, so a refresh
  whose new definition it then refused left the new delegations in place
  under the old definition. A refresh also rewrote the agent revocations
  recorded on the node, and could undo one recorded meanwhile; they now
  stay in place. (#3966)
- A node that bootstraps a public context graph from a Core's checkpoint
  no longer fails a valid checkpoint because other compression work holds
  the node's shared compression budget at that moment. Verification now
  waits for room, checking every 25 ms, until the job is cancelled,
  another verification lane fails or the job's deadline passes. Other
  compression errors still fail the checkpoint. (#3651)
- A share into a private context graph no longer fails for good when the
  writer's own node cannot read the graph's agent gate in time, for
  example while a chain read times out. Setting up the share's Sender Key
  epoch then failed with a fatal error on the first attempt. The share now
  fails as retryable (`PROMOTE_RETRYABLE_FAILURE`) and the share queue
  tries again with a new epoch, as it already did when a member's node
  gave that answer. A publication in the same case is now reported as
  retryable (`authority_unavailable`). (#4211)
- An async share (`share-async`) or other share made outside the
  synchronous share route now gets its catalog inventory entry even if the
  node restarts right after it. A restart could lose the note that the
  share's signed inventory row was still owed. A node with a data
  directory now keeps a marker from before such a share commits, and
  refuses the share with `KA_SHARE_INVENTORY_SIGNER_UNAVAILABLE` if it
  cannot sign as the author. Earlier versions cannot finish these markers:
  let this version finish them before you downgrade. (#3957)
- A node now keeps a public share whose only recipients are connected
  Cores, and sends it again for up to 30 minutes, when none of them
  confirms it: the send failed, timed out or was still queued, or a Core
  refused it for now. It logs that the share was `not confirmed by any
  connected Core it went to`. Before, it kept such a share only when every
  Core refused it, and otherwise relied on the share's delivery tracking,
  which stops after five minutes. (#4029)
- A share whose catalog handoff has to wait no longer holds up its request
  or the node's shutdown for long. The check the request runs to reopen
  the graph's catalog lane now runs at background priority and gives up
  after 5 seconds, leaving the share's recovery job to retry as before.
  The node's catalog responsibility work also stops as soon as shutdown
  begins, before the node drains its HTTP requests. (#4157)
- A one-shot create (`POST /api/knowledge-assets` with `alsoShareSwm`)
  whose share step fails now says in its 207 answer whether the share can
  be retried. The `swm-share` entry in `errors` carries the failure's
  `code` and `retryable`, for example `PROMOTE_RETRYABLE_FAILURE` and
  `retryable: true` when a share prerequisite was briefly unavailable;
  before, it carried only the message. Retry such a share with the same
  asset name. (#4125)
- `vm/publish` with `clearAfter`, which clears the remaining shared memory
  after a confirmed publish, now marks the asset as published before it
  clears. Before, the clear ran first, and if it failed after the
  transaction was confirmed, the asset's record was left without its
  published state and Verifiable Memory pointer. The clear's error is
  still returned. (#4137)
- A Knowledge Asset update that the node acknowledges itself now builds
  that acknowledgement from the token amount, context graph, contract
  address and root count it resolved for the transaction. Before, it read
  them again, so a change between the two reads could make the
  acknowledgement disagree with the transaction. When the Hub's contracts
  change while an update is prepared, checked again just before signing,
  the update now stops with `Hub bindings changed while preparing the
  update. Resolve the update again.` (#4244)
- A node no longer reuses a cached check of a publisher snapshot file that
  was changed in place without changing its size. On some file systems,
  WSL among them, such a write can leave the file's identity and
  timestamps unchanged, so the node could accept changed bytes on the
  strength of an earlier check, or keep refusing a file after it was
  repaired. It now compares a hash of the file's bytes before it reuses a
  result; in a local test a cached check of a 2.5 MB file took about
  2 ms. (#4214)
- The publish pick-up figures now end a publisher wallet's busy time when
  its lease expires. A job could become ready after a wallet's lease ran
  out but before the node next read or swept that wallet's lock. Such a
  job was counted as waiting for a busy wallet: it was left out of
  `lift_pickup_free_*` in the async usage log line, and the
  `dkg.async_lift.pickup_ms` metric could label it `worker_free=false`.
  How wallets are claimed is unchanged. (#3961)
- A Blazegraph container that `dkg init` creates now has a bounded heap
  and restarts when Blazegraph runs out of it. Before, an out-of-memory
  error could leave Blazegraph running without answering, and Docker never
  restarted it. The heap is 40% of the memory Docker reports, kept within
  2–8 GiB; `DKG_BLAZEGRAPH_HEAP_MB` sets it in MiB instead, and a value
  that is not a whole number stops `dkg init`. Containers created before
  this change keep the settings they were created with. (#4209)
- `dkg store blazegraph-heap` moves a Blazegraph container that `dkg init`
  created before this release onto the bounded heap. Without `--apply` it
  only shows what it would do. With `--apply`, and the node stopped, it
  creates the container again on its journal volume with the same
  settings and networks plus the heap options, checks the new Java options
  and that the store holds as many statements as before, and puts the old
  container back if a check fails. The old container's Docker logs go with
  it, so save them first. It does not change a container that keeps its
  journal inside itself (created before 10.0.13), and says how to back
  that journal up. (#4213)
- A read-graph build now copies at most 50,000 triples per store update.
  A batch of member graphs is halved until it fits, and a larger member
  graph is copied in parts; on Blazegraph the parts come from one streamed
  read of the graph. Before, one large member graph went to Blazegraph in
  one update that it held whole in its heap: in a local test a
  1,000,000-triple graph failed to build on a 256 MB heap, and now builds
  in about a minute. On a SPARQL HTTP store, the Oxigraph server
  `dkg init` sets up among them, a large graph still goes whole. (#4210)
- A read-graph build on Blazegraph or the embedded Oxigraph store now
  fails, and is retried with backoff, when a member graph holds more than
  50,000 triples with a blank-node subject and the same predicate, or with
  a blank-node object under the same subject and predicate: those cannot
  be copied in parts. Merged queries of that scope then answer not ready;
  per-asset queries are not affected. Only working-memory assertions
  written as they are keep blank nodes. (#4210)
- On Blazegraph, a SPARQL update that the node gives up on, at its
  deadline or when its job stops, is now cancelled at the store. The node
  waits up to 5 s for the cancel before it sends its next request. Before,
  Blazegraph went on with the update and committed it, and later updates,
  a retry of the same copy among them, queued behind it. A cancelled
  update's outcome stays unknown, since the cancel can arrive after the
  commit. (#4210)
- A read-graph build or removal on Blazegraph sizes its batches to take
  up to about one second each instead of 200 ms. At 200 ms its copies
  shrank to one member graph and its drops to 500 triples, and stayed
  there: a batch grows only when it takes under a quarter of its target,
  and one member graph's count and copy take Blazegraph longer than that.
  In a local test with 1,500 member graphs, a build now copies about
  570,000 triples a minute instead of 44,000 and empties about 138,000
  instead of 79,000. Blazegraph runs one update at a time, so while the
  job runs any write to the store, not only one to a member graph, can
  wait for about one batch. (#4289)
- A read-graph build or rebuild that fails now goes on where it stopped.
  It keeps the member graphs it had copied and copies only the rest,
  instead of emptying the read graph and copying them all again. Until the
  build is complete the read graph is not served, and it ends equal to its
  member graphs, with the writes and removals made while the build was
  stopped. The build records how far it got at most every 10 seconds. A
  large member graph, copied in parts, counts once all of it is copied: a
  build that stops inside one copies that graph again. A build that a
  restart of the node interrupts goes on too, on Blazegraph and on the
  embedded Oxigraph store, when the node starts again with the same data
  directory. On the Oxigraph server that `dkg init` sets up, and on other
  SPARQL-over-HTTP stores, it still starts over after a restart. A copy or
  drop batch that times out at the store is sent again, with fewer graphs
  or triples, and a part of a large member graph, or the count that ends
  its copy, as it was, up to four times in all before the job fails. On a
  SPARQL endpoint that may still apply a request after its deadline, only
  a batch it never received is sent again, and a build whose copy it may
  still apply starts over. So does a build the node marked out of date
  while the store refused the mark, after a restart too. (#4196)
- On Blazegraph, `dkg store read-graphs check` and the sampled check the
  node runs in the background now count joins, which Blazegraph streams,
  instead of anti-joins that held a whole member graph in its heap. With a
  1,000,000-triple member graph, the full check ran a 256 MB heap out of
  memory and now takes about 9 s; on a 1 GB heap it takes 7.9 s instead
  of 26.7 s, and the sampled check 2.2 s instead of 17.2 s. The sampled
  check now probes at most 50,000 triples of a subject; the full check
  still counts all. Verdicts, logs and alerts are unchanged. (#4220)
- A node short of disk space no longer deletes shared-memory snapshots
  that its metadata still refers to. The pressure cleanup removed old
  snapshot files by age alone, so a later read could find one gone and had
  to fetch it from a peer, or failed when no peer held a copy. The cleanup
  now checks a file's references before it removes it, at most 32 files
  per pass, and keeps referenced ones. When they keep it from freeing
  enough space, new snapshot writes are refused with
  `SNAPSHOT_STORAGE_CAPACITY` instead. (#3982)
- The node UI no longer treats a public context graph as one of the user's
  projects only because the node once synced it. A graph the user has
  unsubscribed from, or one a Core only hosts, now shows as a
  Browse/Subscribe row, and opening it no longer makes it the target of
  chat and attachments. (#4271)
- A node that starts with an empty store, for example after a store reset,
  now restores its default agent from `agent-keystore.json` with the token
  and encryption keys saved there. Before, it registered the default agent
  again with a new token and new keys, replacing the saved ones.
  Registering an agent, and rotating or revoking its credentials, now
  saves the keystore first and fails if that save fails; changes that
  reached the keystore but not the store are written to the store at the
  next start. (#3991)
- A node with a relay list no longer walks the DHT for a relay while one
  of its relay slots is free. Such a walk could not find a usable relay,
  since the node reconnects its listed relays itself, but it ran for as
  long as the slot stayed free, for example while the node's only
  configured relay was away. The node still dials its listed relays at
  start and through its reconnect watchdog, and its other DHT use is
  unchanged. After a long outage the watchdog, whose interval grows to
  five minutes, may be the first to reach a relay. (#4237)
- `dkg_query` in the MCP server and the OpenClaw and Hermes adapters now
  takes a sub-graph with any memory view (`subGraphName` in MCP,
  `sub_graph_name` in OpenClaw and Hermes); Hermes refused it with a view
  before. It also takes an exact assertion or verified graph. Memory
  search can be limited to a sub-graph of a project and answers an error
  when every layer fails, instead of an empty result. A node query for one
  verified graph of a sub-graph now reads that sub-graph's graph, not the
  root graph's. (#4158)
- Building the node from source no longer fails on a slow machine where
  the catch-up worker takes more than 10 seconds to load; automatic
  updates of a git-based install run the same build. The build checks the
  packaged worker: it now allows 30 seconds for loading the worker and
  keeps 10 seconds each for starting it and for its first request. When
  the check fails, it names the step that ran out of time. (#4225)
- The import manifest helper that the `dkg-importer` skill describes
  (`scripts/lib/manifest.mjs`) works with current nodes again. It shared
  the manifest with a list of root entities, which nodes refuse with
  `400 KA_ATOMIC_SHARE_REQUIRED`, so every `createImportManifest` and
  `markPartitionStatus` call failed. The manifest is now a few small
  Knowledge Assets, each shared once, and each status change is a new
  asset; `markPartitionStatuses` records a batch in one. Manifests written
  by the old helper are not read. (#3611)

### Tests and tooling

- The Base Sepolia deployment record lists the marketplace contracts
  deployed on testnet. (#4205, #4232)
- The marketplace deploy reads past base spends from
  `BaseServiceSpendRecorded` events, and its rehearsal on a local fork of
  Base or Gnosis mainnet now lands with its checks. (#4267)
- An advisory six-node devnet runs every night. (#4221)
- The devnet marketplace suite follows the running-epoch listing rule.
  (#4295)
- The disabled-test gate also checks Playwright suppressions and brace
  exclusions. (#4000)
- The RDF term helpers of the TypeScript packages and the Hermes plugin
  are generated from one policy file and checked for freshness. (#4169)
- The memory-layer lifecycle tests run as 11 focused suites. (#4217)
- The Node 26 CI lane runs the full http-utils refusal suite. (#4061)

## [10.2.1] - 2026-12-14

10.2.1 keeps a node that serves large context graphs responsive and gets
the marketplace contracts ready for Conviction Accounts on mainnet. A node
now serves a syncing peer the metadata of a large context graph page by
page, from a plan it builds once per sync session, and waits before it runs
again a request it could not serve in time. A request for one asset of a
large context graph is answered quickly again, a catch-up job no longer
waits through a long extra pass of a peer whose streams keep resetting, and
a node keeps answering while it cleans up a large `node-ui.db`. Read graphs
stay consistent when another process writes to the same store, and a large
snapshot import rebuilds them once instead of after every asset.
`"autoUpdate": false` in `config.json` now turns automatic updates off. A
Conviction Account that `PublishingConviction` 10.0.8 or 10.1.0 scheduled
in full can pay for marketplace services from its base once the new
contracts are deployed.

### Changed

- A Conviction Account that `PublishingConviction` 10.0.8 or 10.1.0
  scheduled in full can opt in and pay for marketplace services from its
  current window's base, up to a cap per window, and then from its top-up
  buffer, once `PublishingConviction` 10.4.0, `ServiceSubscriptions` 1.4.0,
  `StakingV10` 10.2.0, `StakingKPI` 10.2.0 and the new
  `ServiceSpendingStorage` 1.0.0 are deployed. The Hub owner sets the
  cap (`setBaseServiceCapPerWindow`); it is 0 when the storage deploys, and
  while it is 0 the buffer alone pays. The 10.0.8 schedule already booked the
  base to the staker pool, so the storage records each base spend epoch by
  epoch along the curve that schedule booked the window on, and `StakingV10`
  and `StakingKPI` read each epoch's publishing pool net of it: the spend is
  paid once, from the query/inference pool. The deploy refuses
  `PublishingConviction` 10.4.0 without the other four, and once the Hub
  names the storage it never leaves a `StakingV10` or `StakingKPI` older than
  10.2.0 beside it.
- An owner who opts such an account in lets a granted buyer spend its base
  up to the cap each window, which leaves that much less of the window for
  publishing, and the buffer that publishing overflow uses; a publish above
  what is left then falls through to a direct spend at full price.
- This release changes the read-graph builder version. On a node that keeps
  read graphs, which are off by default, each existing read graph is rebuilt
  once after the upgrade before it serves merged queries again. Until it is
  `ready`, merged requests answer `503 VIEW_NOT_READY` with `Retry-After`;
  per-asset requests are not affected. `dkg store read-graphs status` shows
  where each one is.

### Fixed

- A node now serves the Verifiable Memory metadata of a large context
  graph to a syncing peer from a plan it builds once per sync session.
  Each page looks up only the subjects it covers, so the work for a page
  follows the page and not the graph. A plan covers up to 2,000,000
  metadata rows and 250,000 subjects; the node refuses a larger walk as
  too large to page.
- A node that could not serve a sync request within its store deadline or
  its paging bounds now waits before it runs the same kind of request for
  that context graph again: 10 minutes at first, doubling up to an hour
  while the request keeps failing. Meanwhile it answers such requests as
  a busy responder and logs `Sync responder will not run … requests for
  "<context graph>"` with the period. One served request clears it. Other
  context graphs and other kinds of request are served as usual.
- When a peer answers that it cannot serve a whole-graph sync of a context
  graph, a node now holds that fetch for that peer, for 10 minutes at
  first and doubling up to an hour, and logs once that the graph `is not
  syncable from peer … right now` and when it will ask again. The peer's
  other context graphs and the graph's other peers sync as usual, and the
  held graph is not reported as synced.
- A node answers a peer's request for one asset of a large context graph
  quickly again. When such a request falls back to the older sync
  transport, the node reads the asset's manifest in two passes, and both
  now pick the requested assets before they join the assets' descriptors.
  On a context graph with about 10,000 assets a one-asset read took 20 to
  30 seconds or more, and on a managed store that ran past its 30 s query
  deadline the node stopped its store server and started it again, several
  times an hour while such requests kept coming.
- A catch-up job no longer waits through a long extra pass of a peer whose
  streams keep resetting once another peer has given it the context graph's
  shared memory. Such a peer's next pass is now a retry of at most 20
  seconds, and a retry that adds nothing ends its walk. In one testnet run a
  job ran 3 min 42 s although the publisher had given all 20 snapshots in
  its first 26 s, because it waited for a second 97 s pass of a relay-only
  peer that kept resetting its streams. A peer that holds snapshots no other
  peer gave still gets its full retries, and the job's statuses and fields
  are unchanged.
- A node that imports many shared-memory snapshots at once, for example
  while it catches up, no longer updates the context graph's shared memory
  read graphs after every asset. After the first 16 writes of a sync round
  it marks those read graphs out of date in the same store request as each
  write, and rebuilds each one once the import's writes have settled.
  Meanwhile merged queries on them answer `view_not_ready`, and per-asset
  queries keep working. A process stopped during an import leaves the read
  graphs marked, and its next start rebuilds them. In a local Blazegraph
  measurement, importing 1,000 graphs took 68 s including the rebuild,
  instead of 115 s.
- A merged query over a read graph no longer returns data that its `GRAPH`
  parts cannot see when another process has added a member graph to the
  same store. Merged reads now check the store's membership record before
  they look up the member graphs and after the query runs, look the member
  graphs up again when the record has changed, and retry once before they
  answer `view_not_ready`. Every process that writes to a store with read
  graphs must use this release's read-graph maintenance; writing to such a
  store directly is not supported.
- A sampled read-graph check now also finds a subject that is still in the
  read graph but gone from every member graph. It samples a bounded number
  of the read graph's own rows without sorting or paging through it, so the
  check stays cheap; the full check remains the complete one.
- A node with a large `node-ui.db` no longer stops for about a minute every
  six hours. The routine cleanup rewrote the whole database with a SQLite
  `VACUUM` whenever about 4 MB of it was free, and the daemon could do
  nothing else until the rewrite ended, so store requests made meanwhile
  timed out. On Blazegraph, a read-graph rebuild then failed and started
  again from the beginning. The cleanup now rewrites the database only when
  at least a quarter of it is free; SQLite reuses the rest for new rows.
- A node with a large `node-ui.db` keeps answering while it cleans the
  database up. The cleanup now works in short steps with pauses in between:
  old rows go a hundred at a time, and free space goes back to the disk a
  few hundred pages at a time. On a 2 GB database the six-hourly cleanup
  held the daemon for about 5 seconds, and a shorter retention period for
  over a minute; now a step takes a few milliseconds. Changing the
  retention period answers at once, and the old rows go in the background.
  A new database returns free space as it goes. An existing one switches
  over the next time the node starts with at least a quarter of it free;
  that start rewrites it once, about a minute per 2 GB.
- `"autoUpdate": false` in `config.json` now turns automatic updates off,
  like `"autoUpdate": { "enabled": false }`, and `"autoUpdate": true` turns
  them on. The daemon read the setting only as an object, so a plain
  `false` was ignored: an npm install kept updating itself on mainnet and
  testnet, where the network turns automatic updates on. `dkg doctor` now
  reads a plain `true` or `false` the same way.

### Tests and tooling

- The marketplace contracts' deploy steps and the Base and Gnosis mainnet
  records are ready for the mainnet deploy. The records name the
  `PublishingConviction` 10.0.8 that runs there, and the deploy can
  activate the query/inference pool in the current epoch.

## [10.2.0] - 2026-12-13

10.2.0 makes private context graphs more dependable and tightens who can
change a node through its API. A member's write to the root of a private
graph now reaches the graph's creator even when the creator could not
confirm the member for a while. An approved member that restarts at the
wrong moment can write again without another sync, and recovery of private
Verifiable Memory asks the graph's curator again after an interrupted
transfer. The daemon refuses requests that change state from web pages on
origins it doesn't allow. With API authentication off, it answers only
requests sent to a loopback address. Automatic updates no longer stop for
good on an empty lock file. On testnet, the marketplace now runs end to end
from the node UI and the CLI. Sellers can test, add and manage model
services, set prices that stay until changed, and see their earnings.
Buyers can save plans from a later epoch and let the node top up busy
budgets. They can also pay from a Conviction Account whose owner added the
buyer wallet from their own browser wallet.

### Added

- On testnet, the marketplace can do more:
  - A buyer can save a plan that starts in a later epoch, so the running
    epoch is paid for only when the change says so.
    `POST /api/marketplace/plan/changes` takes the plan and its first epoch
    (`fromEpoch`). It can also add services to the running epoch at once
    (`addNow`). Such an addition needs an `idempotencyKey` and is paid at
    most once for it, also when it is retried after a `PlanNotSaved`
    answer. `GET /plan/schedule` lists every payment the renewal job will
    make. `GET /status` shows the running epoch, the chain, whether buying
    and selling run, the node's role and identity, and the Marketplace
    Context Graph. The commands are `dkg marketplace plan set` (from the
    next epoch by default, with `--from`, `--add-now` and `--key`),
    `dkg marketplace plan schedule` and `dkg marketplace status`. After
    `dkg rollback` to an earlier release, a plan saved from a later epoch
    is paid for the running epoch at the next renewal, since that release
    reads no first epoch.
  - The operator can change the marketplace settings from the node UI or
    the CLI. `PUT /settings` turns buying and selling on or off and sets
    the buyer wallet and the TRAC price in USD that the catalog uses.
    `PUT /seller/offerings/{serviceId}` changes a model service's backend
    address, tool calls, capacity and time limit.
    `PUT /seller/landing/settings` changes how often receipts land and when
    new calls stop before an epoch ends. The commands are
    `dkg marketplace settings`, `dkg marketplace seller service-settings`
    and `dkg marketplace seller landing-settings`, and the writes need the
    node-admin token. Each change is checked as the node checks its config
    at start, saved to the node config and applied at the next restart.
    Until then, `GET /status`, `GET /seller/offerings` and
    `GET /seller/landing` show the saved values as `pendingSettings`, with
    `restartNeeded`.
  - The operator can test a model service and add it.
    `POST /seller/offerings/test` makes one call to the model's backend,
    with a pasted backend key for that call alone. Nothing is charged,
    listed or saved. On a Core Node, `POST /seller/offerings` saves the
    service to the node config, listed from an epoch after the running one.
    It keeps a pasted key in a file that only the node's user can read, and
    the config names that file, never the key. The node serves the service
    and publishes its offer after its next restart, and the first service it
    sells turns selling on. The commands are
    `dkg marketplace seller test-service` and
    `dkg marketplace seller add-service`, which read the key from an
    environment variable (`--backend-key-env`). Both need the node-admin
    token. Only model services can be added this way for now.
  - A seller can pause, resume, withdraw, publish and check each model
    service, with `POST /seller/offerings/{serviceId}/pause`, `/resume`,
    `/withdraw`, `/publish` and `/check`, or
    `dkg marketplace seller <action> <serviceId>`. A paused service refuses
    new calls, and its offer stays listed. Withdrawing also publishes the
    offer as withdrawn, and the service stays withdrawn after a restart.
    `publish` runs the offer job for the service now, and `check` asks its
    backend whether it answers, spending no tokens. A withdrawn offer whose
    asset has expired can't be resumed (`OfferExpired`). The actions need
    the node-admin token and selling on. `GET /seller/offerings` now shows
    why a backend's last call or check failed (`backend.problem`), to the
    node-admin token only, and `paused` is true for a withdrawn service
    too.
  - `GET /seller/earnings` shows how the node is paid as a seller, as the
    chain computes it. For the running epoch it estimates what was served,
    landed and counted, the pool, the node's share, the reward, and the
    operator fee and its split. It also lists up to six ended epochs, and
    what selling cost in landing gas and offer extensions. Extensions paid
    before 10.2.0 are not counted. The route needs the node-admin token,
    and `dkg marketplace seller earnings` prints it.
  - A seller can follow the calls it served, receipt by receipt.
    `GET /seller/activity` lists up to 200 of an epoch's receipts, newest
    first: when each call was served, its service, subscription and
    budget, the buyer's wallet (`buyer`), its units and value, and its
    state (`served`, `sent`, `landed`, `refused` or `missed`). A landed
    receipt shows its transaction (`tx`) and what the chain counted
    (`counted`), and a refused one why (`fault`). The route reads the
    running epoch, or the one that `epoch` names. For an ended epoch whose
    receipts the node has pruned, it answers `pruned: true` with no calls.
    Receipts recorded before 10.2.0 show `buyer: null`. The route shows no
    request contents or signatures, and it needs the node-admin token and
    selling on.
  - The owner of a Conviction Account can add the node's buyer wallet to
    the account from their own browser wallet.
    `POST /accounts/{accountId}/wallet-grant` prepares the transactions for
    the owner's wallet to send, with the buyer wallet's signed consent. The
    node sends nothing. `GET /accounts/of/{owner}` reads the accounts a
    wallet owns, so the page can see the grant land. `GET /accounts` now
    shows what each grant used this epoch (`usedThisEpoch`) and the
    consents the buyer wallet signed, with their state. The commands are
    `dkg marketplace wallet-grant` and `dkg marketplace owner-accounts`.

### Changed

- The daemon refuses a request that can change state (any method but `GET`,
  `HEAD` and `OPTIONS`) whose `Origin` header names an origin it doesn't
  allow, with `403` and `code: "ORIGIN_NOT_ALLOWED"`. Clients that send no
  `Origin` header, such as the CLI, the SDKs, the MCP server and the agent
  adapters, are not affected. A web page on another origin that changes
  state through the API needs that origin in `corsOrigins`. So does the
  node UI behind a proxy that rewrites `Host`, in a browser that doesn't
  send `Sec-Fetch-Site`. `Origin: null` is refused. The daemon allows:
  - an origin in `corsOrigins`;
  - every origin, with `corsOrigins: "*"` and API authentication on, as
    before;
  - the host the request was sent to, such as the node UI it serves on any
    address;
  - a page the browser marks `Sec-Fetch-Site: same-origin`, such as the
    node UI behind a reverse proxy that rewrites `Host`;
  - with API authentication on or with `corsOrigins: "*"`, a loopback page
    calling a loopback address, such as a development server on another
    local port.
- `corsOrigins` now decides which pages may change state through the API, as
  well as which may read its answers. A `"null"` entry no longer allows
  requests that change state. A browser extension that changes state through
  the API needs its extension origin in `corsOrigins`.
- With API authentication off, the daemon answers only requests whose `Host`
  header names a loopback address (`localhost`, an address in 127.0.0.0/8 or
  `[::1]`, with any port), whatever their method, and refuses any other with
  `403` and `code: "HOST_NOT_LOOPBACK"`. A client that reaches such a node
  under another name, such as `host.docker.internal` from a container or a
  proxy that forwards its public `Host`, needs API authentication on.
- With `corsOrigins: "*"` and API authentication off, the daemon logs a
  `WARNING` at start-up: any web page may read the API's answers, and
  requests that change state are accepted only as above.
- On a node set up from `config.yaml`, the node makes a `config.json` when it
  first saves a setting, such as the shared-memory TTL. That file now gets
  `config.yaml`'s owner, group and permissions, and its owner can write it.
  Before, it got the process's default permissions and group. A
  `config.json` that already exists is still written in place. Saves of the
  node config now take turns, so two saves at the same time keep both
  changes.
- The background pull that catches shared memory a node may have missed
  checks up to four of the node's graph memberships at a time instead of
  one. It connects to each graph's owner directly instead of using the share
  path, so it no longer waits for the share protocol or registers the node
  as a follower. A change notice that a newer one replaces stops its retries
  for the followers the newer one covers, so nodes send fewer repeat
  notices.
- `GET /api/diagnostics/rpc-usage` reports `consumerVocabularyVersion` 5:
  its consumer labels add the contract reads behind
  `GET /api/marketplace/seller/earnings` (an epoch's operator fee, and the
  split a claim made of the node's reward) and the `EpochStorageV8` Hub
  lookup (#4077). A tool that pins those labels should accept version 5.
- `GET /api/diagnostics/rpc-usage` reports `consumerVocabularyVersion` 6,
  which adds the consumer labels `publishingConviction.version` and
  `serviceSubscriptions.version`. Tools that pin its consumer labels should
  accept version 6.
- On testnet, in the marketplace:
  - A price that a seller sets for a service now stays for every later
    epoch until the seller changes it. Before, it held for the next epoch
    alone, and the service then went back to the price in the node config.
    To set a price for the next epoch alone, send `standing: false` to
    `PUT /seller/offerings/{serviceId}/price`; after that epoch the service
    goes back to its standing price, the last one set or the configured
    one. `dkg marketplace seller price` and the node UI's default, "From
    epoch N on", set a standing price. `GET /seller` and the route's answer
    show whether the next price stands (`standing`) and whether it was set
    or comes from the node config (`nextPriceSource`: `set` or `config`).
    In `GET /seller/offerings`, `standing` now means the same, no longer
    that the next price is the configured one. A new price for the service
    in the node config, once a restart applies it, replaces a set one from
    the next epoch. After `dkg rollback` to an earlier release, later epochs
    go back to the configured price, since that release reads no standing
    prices.
  - The marketplace is ready for a Conviction Account that
    `PublishingConviction` 10.0.8 or 10.1.0 scheduled in full. Once
    `ServiceSubscriptions` 1.4.0 and `PublishingConviction` 10.4.0 are
    deployed, such an account can pay for services from its current
    window's base, up to a cap per window that the Hub owner sets. The node
    reads the `ServiceSubscriptions` version, then the
    `PublishingConviction` version. It refuses such an account as before
    (`EmissionAlreadyScheduled`) while either is older, the Hub names no
    such contract, or its `version()` call reverts. Versions 1.3.0 and
    10.3.0 were never released. Any other error reading a version, such as
    a rate limit a provider answers as a JSON-RPC error, is an error, not a
    refusal. The accounts view then shows `capabilityUnknown` for the
    account until a later read answers. Such an account whose lock has
    ended no longer counts as scheduled in full, and no version is read for
    it. The node refuses it as the contracts do, as expired
    (`AccountExpired`) once its opt-in and grant checks pass, no longer
    `EmissionAlreadyScheduled`.
  - With those contracts, a service funding that costs more than the cap
    leaves of the base, with the buffer, is refused with
    `InsufficientAllowance`, with `baseCapped` as its last argument. The
    node and the node UI then say how much the account has left this
    window, and that its base is capped per window. The accounts view marks
    its window `baseCapped`, and its `baseRemaining` is what the cap leaves.
  - The plan view's next renewal carries its refusal's arguments
    (`refusalArgs`) beside its code.
  - The accounts view shows whether the account's owner has turned service
    spending on (`serviceSpending`). An opt-in set by a former owner counts
    as off. The node UI offers to turn spending off whenever it is on, and
    to turn it on only when spending being off is why the account is
    refused.
  - The marketplace buyer tops up the running epoch's budgets automatically
    before they run out, so a service that spends faster than its monthly
    amount keeps answering to the end of the epoch. The plan still pays each
    service's amount up front, and the next epoch is still paid ahead.
    - A budget is topped up when what is left would last less than a
      thirtieth of the epoch at its rate (at least 15 minutes), or would not
      fit its largest call.
    - The top-up covers the rest of the epoch and that margin. It is never
      less than a tenth of the service's own amount, unless the rest of the
      epoch would not use that much at its rate. Budgets close to running out
      join one transaction. Each keeps its budget's price cap for the epoch.
    - A subscription paid from a Conviction Account is topped up only for
      the time left until its grant ends, as sellers stop its calls then.
  - The plan has a new optional `topUpLimit`: the most automatic top-ups add
    to each service in an epoch, as a multiple of what the budget held before
    them, with at most four decimals. It is 1 by default; `0` turns top-ups
    off, and the most is 10. It applies at once, for the running epoch too,
    while the plan renews.
    **Existing plans get automatic top-ups by default.** To keep paying the
    plan amount alone, save `topUpLimit: 0`. A release before this one
    ignores `topUpLimit` and does not top up.
  - A top-up that is refused, or whose outcome is unknown, raises an alert, and
    the node sends no other that epoch until a top-up by hand changes the
    budgets, even once the cause is fixed. The service's calls go on until its
    budget is used up, then are refused (402 `soft_ceiling`) until a top-up by
    hand or the next epoch's payment.
  - `GET /api/marketplace/plan` shows the limit and, for the running epoch,
    each budget's own amount, top-ups and limit, and when it is expected to
    run out and be topped up. See
    [Paying for Marketplace Services](docs/use-dkg/marketplace-buying.md).
  - The node UI sets the limit beside the plan's renewal (0 turns top-ups
    off) and says that a budget keeps its price cap until its epoch ends.
    Its confirmation says which source pays for top-ups and the most an
    epoch can then cost, at an account's discount where one pays. It also
    says that a saved limit applies to the running epoch at once, and the
    most that epoch's top-ups can then cost, from its own budgets. The
    Plans page says top-ups are on and what they may add to each scheduled
    epoch. It shows each budget's top-ups this epoch against its limit,
    when the next is expected and when a budget gets no more. It says what
    to do when the last one was refused or its outcome is not known yet.
  - The node UI's marketplace pages now send their changes to the node. On
    10.1.4 they said "This change needs a newer node" and sent nothing.
    They can now turn buying and selling on or off, and test, add, edit,
    pause, resume and withdraw a service. They can save landing settings and
    plan changes, add the buyer wallet to a Conviction Account, and make a
    key for an agent or one that renews with the plan. A plan change that
    also pays into the running epoch sends one idempotency key on every
    try, and its confirmation names the source that pays for that addition
    and what it costs. The test call in the add-service steps sends the
    pasted backend key, and changing the key asks for a new test. A few
    views still say they need a newer node.
  - `dkg marketplace plan set` now saves the plan from the next epoch
    through `POST /plan/changes`, so it no longer pays for the running
    epoch. To add services to the running epoch, give `--add-now` with
    `--key`. `PUT /plan` keeps its meaning: the plan it saves is in force
    at once.
  - A seller that the plan pins takes the service's calls from the next
    call on, also when the node was staying with another seller. That
    includes a seller the node moved to while the pinned one was left out,
    for example for ten minutes after it did not answer, or for the rest of
    an epoch after its receipt failed the checks: the pinned seller takes
    the calls back once that time is over. Before, the calls stayed with
    the other seller until it failed or the node restarted. Removing a pin
    moves the calls back to the order of price and latency.
  - `GET /accounts` and `GET /funding` list the accounts that any of the
    node's wallets owns, not only the primary wallet's. The node keeps the
    latest consent it signed for each account in `consents.json`, beside
    the plan.
  - Each budget in `GET /subscriptions` now shows how much of `held` only
    reserves room for calls with no checked receipt, at the most each
    request allows (`heldReserved`). The rest of `held` is what checked
    receipts will cost once they land. Each of the buyer's calls in
    `GET /activity` says what came of it (`outcome`): `answered`, `sent`
    (no answer yet, or the node stopped while it waited), `unanswered`,
    `seller_refused` or `bad_receipt`.
- Third-party dependencies are updated to current releases, among them
  undici, ws, axios, hono, protobufjs and js-yaml, and the node UI moves
  to zod 4. The Kafka plugin now validates extension schemas with Zod 4:
  an extension must build its schema with Zod 4.6.6 or later, and one
  built with Zod 3 needs a rebuild before the plugin is upgraded.
- For code that embeds the packages: `DKGAgent` in
  `@origintrail-official/dkg-agent` has `beginShutdown()`, which ends the
  agent's admission waits before the host drains its own work. `stop()`
  calls it, and `endLegacySwmShareAdmissionWaits()` stays as a deprecated
  alias. In `@origintrail-official/dkg-marketplace`, `RouterDeps.pinned` is
  asked for the sellers pinned in the call's epoch and may answer with the
  plan's pins. An array of sellers, its earlier answer, still works.

### Fixed

- A catch-up job for a public context graph now asks the connected peers
  for the graph's declaration once more after its sync when its first
  request found none, for instance because the peer that holds it was
  reconnecting. Before, the job could report the graph synced while the
  node refused every local write to it as an unknown graph, until another
  catch-up ran.
- Automatic updates no longer stop for good when the update lock file is
  left empty. A node that could not write its lock, for example on a full
  disk, left an empty `releases/.update.lock` behind, and every later
  attempt skipped with "could not acquire lock (EEXIST)" until someone
  removed the file. The node now removes a lock it could not finish
  writing, and clears an empty or malformed lock once the file is more than
  15 minutes old, with one log line. A newer one still blocks updates, since
  another update may still be writing it. A node that is already stuck this
  way still needs the empty file removed by hand once, since it cannot take
  this update on its own.
- Async publishing no longer stays off until a restart when the chain's RPC
  endpoints can't be reached or time out as the daemon starts its async
  publisher. The daemon tries again after 15 seconds, then
  waits twice as long after each failed attempt, at most 5 minutes, until
  the publisher starts or the node stops. It logs each failed attempt with
  its error and the next wait. Meanwhile `asyncPublisher` in
  `GET /api/status` gives the reason `publisher_starting`, and async
  publish requests answer `503` with that reason and `retryable: true`.
  Before, one failed attempt kept async publishing off, as
  `publisher_startup_failed`, even once the chain answered again. Other
  start-up failures still show `publisher_startup_failed`.
- A node on Blazegraph now limits each read on the store to the node's own
  read deadline plus 5 seconds, instead of four times that deadline (120
  seconds by default). Before, when the store slowed down, reads the node had
  already given up on kept running for about 90 more seconds next to the
  retries that replaced them, which could keep the store saturated after the
  load had passed. The node's read deadline (30 seconds by default,
  `DKG_BLAZEGRAPH_OPERATION_TIMEOUT_MS`) is unchanged.
- A member's write to the root of a private context graph now reaches the
  graph's creator after the creator could not confirm the member for a
  while, for example while its chain reads were failing. Before, the
  creator declined such a write for good, and nothing sent it again. Now
  it declines the write for now, and the member offers it again every 30
  seconds for up to 30 minutes, until the creator takes it or declines it
  for good. The member keeps these writes in memory, up to 64 writes and
  32 MiB, so a restart drops them. Both nodes need 10.2.0.
- An approved member of a private context graph that restarted after the
  graph's metadata was confirmed, but before it had proven that the
  graph's Verifiable Memory was empty, can write to the graph again.
  Before, it could not write until another subscribe or catch-up. The node
  now finishes that check in the background after start, one graph at a
  time.
- A member of a private context graph that is not registered on chain can
  now read the graph while shared-memory recovery or a catch-up runs on
  the node, for example right after the member joins. Before, each time
  that work replaced an operation's metadata, even a copy the node already
  held, the check that lets the member read had to start over, and after
  three runs the read answered the retryable
  `503 CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE`.
- When a node recovers private Verifiable Memory and the curator's
  transfer stops partway, the node asks the curator again at once instead
  of moving on to Core nodes, which never hold a private graph's data.
  Before, the asset waited for every Core and then a backoff, so a
  recovery that takes seconds could take minutes. The node keeps the
  curator's turn once in a row, so a curator that keeps failing can't hold
  up recovery, and it logs each such retry.
- When several first shares into a private context graph run at once, the
  node now sets up one Sender Key epoch for them and sends it to the
  members once, instead of once per share.
- When two refreshes of a context graph's metadata from the same peer
  overlap, an update to the member list is no longer lost behind a refresh
  of the graph's definition alone. On some stores, a full metadata refresh
  also no longer removes unchanged parts of the graph's definition.
- When a node learns of a sub-graph from a peer or through shared-memory
  sync, it now creates the sub-graph's graphs before it records the
  sub-graph as registered. Before, if creating them failed, later attempts
  found the registration and never created them.
- When shared-memory sync registers several new sub-graphs and a later one
  fails, the node now lists and logs the ones it registered before the
  failure at once.
- A node that serves sync no longer answers a peer's new sync session with
  a plan it was still building for that peer's earlier session. Before,
  the new session could miss content added in between.
- The chain-event index saves each event family's scan progress as soon as
  that family's scan finishes. Before, it waited for the other families,
  and a slow scan could make the node lose that progress and scan the same
  blocks again.
- Activating a context graph after start migrates only that graph's
  readiness record, instead of reading every subscription's again, and
  writes nothing once the node has begun to stop.
- A catch-up job whose shared-memory sync could ask no peer, because the
  graph's shared-memory policy was not active yet, now always runs again
  later as intended. Before, an overlapping catch-up of the same graph
  could make it skip that, or make another job run again needlessly.
- When a synchronous Verifiable Memory publish fails because the node can't
  read the graph's authority in time, the node now always answers the
  retryable `503`, which the `dkg` CLI retries. This holds even when the
  failure's details are incomplete. Before, such a failure could get a
  different answer.
- The share queue no longer treats a job whose saved format is malformed,
  such as a version stored as text or a fraction, as a format it knows.
  Such jobs, and jobs in a format this release doesn't know, are kept for
  inspection. The node doesn't run or recover them automatically, and an
  explicit recovery refuses them before it changes anything.
- A contract lookup can finish after the Hub has moved the contract to a
  new address, after the node has reset its chain connection, or after it
  has begun to stop. Such a lookup no longer puts the old contract back in
  use. This covers the identity, staking and epoch-clock contracts.
- A node whose `query.readGraphs` default is `build` or `serve`, but that
  turns read graphs `off` for every memory layer, no longer refuses to
  start with `READ_GRAPHS_UNSUPPORTED` on a store without read graphs. When
  the start-up check does refuse, the node closes its store connection
  first, and a failure to close no longer hides the error.
- With read graphs on, the node no longer keeps bookkeeping for every read
  graph it has locked, so its memory no longer grows with each new one.
- On the embedded and worker Oxigraph stores, a `SELECT` with a variable
  named `__proto__` now returns that column, as the server store does, and
  the response size limit counts it.
- When the node defers durable recovery because sync is busy, it logs that
  once. Before, the line could be missing when the refusal carried
  diagnostics, or appear twice.
- Registry writes with very long literals no longer hold up the node: it
  now checks a literal's datatype in time proportional to the literal's
  length. Before, some long literals took seconds to check.
- On testnet, in the marketplace:
  - The node UI no longer says that a paused offer costs nothing more. The
    node keeps a paused offer listed and pays TRAC to extend it when it
    nears its end. Only withdrawing stops that.

### Security

- The Node.js release that `dkg start`, daemon start, auto-update slot
  activation and the `node-security` check of `dkg doctor` expect is now the
  [2026-12-09 Node.js security release](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases):
  22.24.0, 24.24.0 or 26.15.0 (was 22.23.5, 24.22.3 or 26.13.1). Older
  releases log a `WARNING` and the node still starts. Upgrade Node.js on every
  host that runs a node and restart the node. The README, the quickstart and
  [Updates and rollback](docs/use-dkg/updates-and-rollback.md#nodejs-security-releases)
  name the new releases.

### Tests and tooling

- A new devnet suite, `devnet/marketplace-flows`, runs the marketplace end
  to end on a local six-node devnet. A seller Core Node adds services. Two
  buyer Edge Nodes pay from a wallet and from a Conviction Account and call
  the services. The suite checks receipts, statements and earnings across
  restarts and the end of an epoch. Run it with
  `pnpm test:devnet:marketplace-flows`.
- The devnet private share inventory growth suite waits until the node has
  written every share's owed inventory row before it counts inventories.
- Devnet nodes on the managed `oxigraph-server` store share one kept copy
  of its binary, so a clean start no longer downloads it once per node. An
  empty `DEVNET_OXIGRAPH_CACHE_DIR` turns this off.
- Release tooling can stage every package on npm, so that one approval
  publishes a release (`--staged`, see `RELEASE_PROCESS.md`).
- The testnet share recovery checks compare RDF terms by meaning, so a
  value that a store writes in another, equivalent form no longer counts as
  a change.
- New tests cover wallet RPC settings at daemon start, two real agents
  starting at the same time, and how chain discovery picks its scanner.
  The live wallet-ownership test now fails instead of skipping without its
  Blazegraph store, and two agent tests and one devnet script test no
  longer depend on timing.
- The CLI test job gets 20 minutes per shard, the node skill's line cap is
  1,050, and eight lapsed test exceptions are renewed.

## [10.1.4] - 2026-12-09

10.1.4 lets private context graphs keep growing and makes syncing and
restarts smoother. Shares no longer fail once an author's share inventory
in a graph passes 8 MiB: a registered private graph moves the inventory to
signed pages that hold up to 1,000,000 assets per author, and a new route
shows how full each inventory is. Once a node has written such an
inventory, `dkg rollback` to an earlier release refuses. A public snapshot
sync fetches from more peers with fewer RPC calls, a node can write to a
new public context graph even when some peers don't answer, and after a
restart saved context graphs come back sooner and shared-memory reads ask
their caller to retry instead of answering empty. On testnet, the
marketplace sells saved queries and Graph Computer operations per call,
agents can find, buy and call its services, and its node UI section is
redesigned.

### Added

- Apps can now see how full each author's signed share inventory in a
  context graph is, before a share fails with `SWM_INVENTORY_TOO_LARGE`.
  `GET /api/knowledge-assets/swm/share-inventory?contextGraphId=<id>`
  lists each inventory's rows against its row limit, whether it is `flat`
  or `paged`, its current signed head and how far a move to pages has
  got, and `limits` gives the node's limits. The node answers from the
  signed heads alone. `authorAddress` and `subGraphName` narrow the list.
  An agent token reads only its own inventories; the node operator reads
  every author's. The SDK method is
  `ApiClient.knowledgeAssetShareInventory()`. See
  [How full is a share inventory?](docs/build/async-jobs.md#how-full-is-a-share-inventory).
- Apps can retry the node's retryable authority answers the way the `dkg`
  CLI does: `@origintrail-official/dkg-core/daemon-request-deadlines`
  exports the policy, with `isRetryableDaemonAuthorityAnswer`,
  `daemonAuthorityRetryDelayMs` and the codes it retries,
  `DAEMON_RETRYABLE_AUTHORITY_CODES`.
- On testnet, the marketplace can do more:
  - Besides models, a seller can sell a saved query from a context
    graph's query catalog, or an approved Graph Computer operation, at one
    price per call. It lists them in `marketplace.seller.calls`. The buyer
    sends only parameter values or inputs, so no SPARQL crosses the wire.
    A saved query runs on the Verifiable Memory of a public graph, or of a
    private graph that the node's own identity curates. An operation runs
    as one of the node's own identities (`invokeAs`), and is sold only
    while it and every operation it calls are approved to run that way
    and read only through saved queries on Verifiable Memory. On the
    buyer's side, `GET /api/marketplace/v1/calls` lists the call services
    and `POST /api/marketplace/v1/calls/run` calls one, paid from a query
    budget. `dkg marketplace seller` lists them beside the models, and
    `dkg marketplace seller price` sets their next price.
  - Agents can find, buy and call marketplace services with four tools,
    `dkg_marketplace_services`, `dkg_marketplace_buy`,
    `dkg_marketplace_call` and `dkg_marketplace_budget`, in the MCP
    server, the OpenClaw adapter and the Hermes plugin. The node holds
    their requests to `marketplace.agents`, read at start: buying stays
    off until the operator turns `buying` on, within `maxSpendPerEpoch`.
    A purchase is quoted first and bought only with the quote's id, for
    the next epoch unless the user asked for the running one. Calls are
    charged to the access key that `callKey` names, so no agent holds a
    key, and agent purchases never change the standing plan. The routes
    are under `/api/marketplace/agent`, and `dkg marketplace agents` shows
    what agents may do. Where the marketplace is off, as on mainnet, the
    tools say so.
  - New reads under `/api/marketplace`, each with a `dkg marketplace`
    command: `GET /seller/readiness` (the node's role, stake, sharding
    table membership, admission to the Marketplace Context Graph, wallet
    funds and what an offer costs), `GET /seller/offerings` (each
    service's listing, backend, limits, prices and this epoch's demand)
    and `GET /wallets` (every wallet with its roles and funds) answer even
    while buying and selling are off. With selling on,
    `GET /seller/landing` gives this epoch's receipts by state and the
    batches, reverted ones included. `GET /statements` gives a statement
    for each epoch the node funded. The landing, wallet and statement
    reads need the node-admin token.
  - An access key can be made for one of the node's local agents
    (`agentId` on `POST /api/marketplace/keys`, `--agent` on
    `dkg marketplace keys make`), and its budget can renew with the plan
    (`renewsWithPlan`, `--renews-with-plan`), so that it holds for each
    epoch instead of the key's whole life.
    `PUT /api/marketplace/keys/{keyId}` and
    `dkg marketplace keys renew <keyId> on|off` turn the renewal on or
    off.

### Changed

- 10.1.4 moves the share inventory database,
  `rfc64-sync/inventory-v1.sqlite3`, to schema v7, which adds the tables
  for paged inventories. Before it migrates, the node keeps a copy of the
  database as it was. That needs free space for the copy, twice the
  write-ahead log and 64 MiB more; with less, the node stops at start-up
  and says how much it needs. `dkg rollback` takes the database back to
  the schema of the release it returns to. It refuses, and changes
  nothing, while the node holds an inventory that only 10.1.4 reads: a
  paged one, or a flat one above 8 MiB. An inventory still moving to
  pages doesn't stop a rollback: the earlier release keeps using the flat
  inventory, and the unfinished pages are dropped. See
  [Private share inventories](docs/use-dkg/run-node.md#private-share-inventories)
  and [Updates and rollback](docs/use-dkg/updates-and-rollback.md).
- A public snapshot sync job fetches from up to four peers at once
  instead of two, within the node's sync admission limits. Each lane
  takes the next ten-asset batch when it is ready, so faster peers do
  more of the work, and each peer still serves one stream at a time.
  While the job runs, the node finishes the background recovery passes
  already running for that graph and holds later ones until the job ends;
  other graphs carry on. See
  [Public Context Graph snapshot recovery](docs/sync/public-core-snapshot-recovery.md).
- Concurrent checks of the same block in a context graph's authority
  index share one RPC read instead of each sending their own, and no
  answer is kept for later checks. When a shared read fails, every check
  waiting on it moves straight on to the next RPC endpoint.
- The `dkg` CLI retries a request that the node answers with a retryable
  `503` because it could not read a context graph's authority in time:
  reads and subscribes on `CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE` or
  `CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE`, and a synchronous publish only on
  the latter, which its own check answers before anything is sent. It
  tries up to four more times, after 1, 2, 4 and 8 s or the longer
  `Retry-After` (at most 15 s), within the request's original deadline.
  See [Troubleshooting](docs/use-dkg/troubleshooting.md).
- The background scan for updates to published Knowledge Assets runs
  every 60 s instead of every 12 s, which saves RPC calls. It still runs
  at start, and publish confirmations and live discovery keep their
  faster pace. An update that only this scan picks up can now wait up to
  a minute.
- The experimental native public checkpoint bootstrap verifies assets
  while it downloads them, within the same 32-asset, 16 MiB staging
  allowance and verification worker pool, and the serving Core prepares
  the next export while it sends the current one. Every asset passes the
  same checks, and a Core still serves checkpoints only with
  `DKG_PUBLIC_SNAPSHOT_BULK=1`.
- The sweep that clears shared-memory inventory rows of finalized assets
  checks up to eight assets at a time instead of one, within the store's
  limits, so it finishes sooner on long histories. Removals still run one
  at a time, in order, and each asset is checked again just before its
  removal.
- The chain-event index tracks history coverage for each event family on
  its own. When a release adds a family or changes one family's filter,
  only that family is backfilled, and the others keep using their indexed
  history instead of falling back to live scans. Updating keeps the
  coverage a node already has; a node rolled back to an earlier release
  may backfill every family again.
- The node UI reads more plainly. A notice about memory that is only
  partly loaded says so in everyday words, with a Load more button, and
  other messages drop terms such as "per-layer" and "graph data". Faint
  text in the agent profile and the Memory stack now has at least 4.5:1
  contrast in both themes, Retry buttons look the same everywhere, and
  one-off buttons use the shared button styles.
- In the node UI sidebar, a context graph list that fails to load shows
  one line with Retry under My context graphs, below any graphs still
  listed, and New and Join stay available. Dashboard cards keep to one
  short line, with an info button that opens the longer explanation, and
  a partial agent count reads `N+`. The context graph page, the Create
  and Join dialogs and the Publisher Conviction settings are tidier.
- On testnet, in the marketplace:
  - The node UI's marketplace section, which a browser shows once the
    node UI has been opened there with `?marketplace`, is rebuilt around
    the epoch pool, with an overview and four pages: Browse, Plans,
    Access and Operate. Every change names its epoch, nothing pays for
    the running epoch unless the user picks it, and destructive actions
    say what they will do. Anything the pages can't do on this release
    says it needs a newer node: among other things, saving the standing
    plan, calling a call service from the Playground, and making a key
    for an agent or with a renewing budget. The pages no longer use
    `PUT /plan`; `dkg marketplace plan set` still saves a plan, and the
    node's API does the rest.
  - The buyer keeps its access keys, nonce counters and calls in one
    ledger, `marketplace/buyer-ledger.jsonl`, in place of three journals.
    At its first start, 10.1.4 reads the old journals once and leaves them
    as they are. An accepted call's receipt and its charge to the access
    key are saved as one record, and making an epoch final charges its
    calls once, even if the node stops part-way.
  - `dkg rollback` to a release before 10.1.4 writes the buyer ledger
    back to the three journals: each key with what it has spent and
    whether it is revoked, the last nonce of each counter, and the calls
    whose epoch is not final yet. A key whose budget renews with the plan
    becomes a lifetime key there, with everything it spent counted. The
    rollback keeps the ledger as
    `marketplace/buyer-ledger.before-rollback.jsonl`, and the next update
    reads the journals again. If an earlier release wrote the journals
    after 10.1.4 read them, the rollback refuses, names the files and
    changes nothing, and `dkg rollback --stores-for` refuses while the
    node is running. Nodes without marketplace data roll back as before.
    See [Updates and rollback](docs/use-dkg/updates-and-rollback.md).
- For code that embeds the packages: `ChainAdapter` in
  `@origintrail-official/dkg-chain` exposes the marketplace through one
  accessor, `marketplaceChain()`, whose `MarketplaceChainAdapter`
  requires every method it lists, `getRequiredPublishTokenAmount` among
  them. In `@origintrail-official/dkg-marketplace`, `CompletionCall`
  names its tool options `tool_choice` and `parallel_tool_calls`, as on
  the wire, `AccessKeys` takes the buyer's directory or a `BuyerLedger`
  and an optional source of randomness, and `GatewayDeps` no longer has
  `dir`.

### Fixed

- Shares no longer fail once an author's signed share inventory in a
  context graph passes 8 MiB. Above 8 MiB the node signs a local head
  over the rows, up to 100,000 rows and 64 MiB; peers still receive the
  existing bounded formats. In a registered private context graph, where
  shared assets stay in the inventory, the node instead moves the
  inventory once to signed pages. From then on a share reads and writes
  only the pages on its own path, so its cost grows only slowly with the
  inventory. The share that moves it takes longer, a few seconds at
  8 MiB, and a paged inventory holds up to 1,000,000 assets per author. A
  share past these limits fails with `SWM_INVENTORY_TOO_LARGE`: the
  synchronous share answers `500` with it, or `503` with
  `retryable: true` while the job's outcome is not known yet, and the
  share job keeps it as its `diagnosticCode`.
  `DKG_RFC64_PAGED_INVENTORY_FROM_BYTES` lowers the size at which a
  private inventory moves to pages, for tests (default and maximum
  8 MiB). See
  [Private share inventories](docs/use-dkg/run-node.md#private-share-inventories).
- Share reconciliation now proves an original share when the node keeps
  more than 1,000 share jobs. Before,
  `GET /api/knowledge-assets/swm/share-jobs/reconcile` answered `unproven`
  with `reason: incomplete_inventory` as soon as the queue held 1,001
  jobs, so apps that reconcile before publishing could not go on. Larger
  histories are now checked in batches against one snapshot, and
  `inventory.limit` gives the batch size. A job that changes during the
  read still gives a cautious `unproven`, which the app can retry.
  Reconciliation never allows a second share.
- A catch-up job for a registered public context graph whose Verifiable
  Memory comes from the graph's catalog now ends `done` once it has
  proven the graph's shared memory. Before, it ended `unreachable` even
  with nothing missing, and each retry walked every peer again. The job's
  `result` in `GET /api/sync/catchup-status` names
  `planesNotAttempted: { durable: 'catalog-owned' }`, and
  `dkg context-graph catchup-status` adds a `VM Plane` line saying the
  graph's catalog syncs it. `durablePlane` stays `required`, and the
  Verifiable Memory is not reported as verified.
- A node can write to a new, still-empty public context graph once the
  peers that answer report it empty, even when another peer fails its
  shared-memory sync before sending anything. A peer that sent data and
  then failed still keeps the graph from counting as synced.
- After a restart, an authorized local agent's shared-memory query or
  statistics request on a graph created on this node answers the
  retryable `503 CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE` with
  `Retry-After: 3` while the node is still loading the graph's catalog
  authority, instead of an empty result. The same request returns the
  data once it has loaded, and the `dkg` CLI retries it by itself.
  Working Memory and Verifiable Memory queries are unchanged, and so are
  the answers to other callers.
- After a restart, a node asks again within seconds for a saved context
  graph whose name it could not look up on chain at start, and activates
  the graph as soon as the lookup answers. Before, such a graph stayed
  inactive until background recovery reached it, which could take
  minutes; meanwhile the node had no gossip subscription for it, so
  writes that members sent by gossip reached the node only at its next
  sync of the graph. The log now says when such a graph is activated,
  also after background recovery.
- The node no longer mixes up a context graph whose name is all digits,
  such as `42`, with the on-chain context graph of that number: such a
  graph always gets the access and publish policy of the on-chain graph
  it is registered as. When a Core has no cached policy for it, a
  StorageACK check reads the policy from the chain once and caches it.
- When a context graph's catalog changes while a peer is copying it, the
  node tells the peer the copy is incomplete, and the peer tries again
  over the same connection. Before, the node reset the stream and the
  peer dialed again, which fails for peers that are reachable only
  through a relay.
- On all three Oxigraph stores (embedded, worker and server), a scoped
  query whose `GRAPH` block has no triple pattern of its own, such as one
  holding a `VALUES` with a nested `OPTIONAL`, returns the same rows as a
  store holding only the graphs in scope, with the graph variable left
  unbound as Oxigraph leaves it.
- A delete or scoped update that checks whether its graphs still exist
  no longer repeats that check, or falls back to rebuilding the whole
  graph catalog, when a different graph is written at the same time. A
  write to the same graphs, or one whose graphs are unknown, still makes
  it check again. This mostly helps shares that run while the publisher
  cleans up published data.
- A node no longer runs another Verifiable Memory reconcile pass for a
  context graph it unsubscribed from while the pass was waiting for RPC
  capacity or read authority, and an authority answer that arrives after
  the unsubscribe no longer turns the graph's gossip back on. Subscribing
  again works as before.
- Once a node starts shutting down, it stops checking gossip authority,
  and a check already in progress can no longer turn a graph's gossip on
  during shutdown. Restarting works as before.
- A cancelled request that was waiting on another request's lookup of a
  contract address stops waiting right away. The lookup still finishes
  for the requests that need it, and its result stays cached. A request
  cancelled before it starts makes no lookup.
- When a graph owner's node shares several assets into its public graph
  at once, it sends each connected Core one owner tie offer per interval
  instead of one per share.
- When a peer and an encryption key are looked up for the same wallet at
  the same time, both lookups are now completed; before, one could
  overwrite the other. A missing key no longer stops a later lookup of
  the peer.
- A daemon that fails during startup writes `[startup] Failed: <reason>`
  to `daemon.log` before it closes the log, so a node started in the
  background keeps the cause.
- A git-based update whose build fails now logs the last 30 lines of
  stdout and stderr, so an error reported by pnpm identifies the failed
  package. Output excerpts are bounded and terminal control sequences are
  stripped.
- `dkg hermes setup --gateway-url` with a loopback `http://host:port`
  address other than Hermes' default now also writes `API_SERVER_HOST`
  and `API_SERVER_PORT` to the Hermes profile `.env`, so Hermes listens
  where the node calls it. Before, the node called the given port while
  Hermes stayed on 8642, and the node UI chat could not reach Hermes.
  Setup never changes a host or port the `.env` already sets. When one
  differs from the URL, setup adds neither and prints a warning instead.
- When a publish job's failure reason is too long for its record, the
  node logs the longer text, with the job's id, once the failure is
  recorded. Before, it logged that text before the write, so the same
  failure could be logged twice, and a failure that was never recorded
  still left a line.
- The query scope metrics count only the graphs a scoped query is routed
  to. Before, the slice size in `dkg.query.scope_slice_graphs`, and the
  store time and limit counts that depend on it, included every graph the
  caller may read, absent ones too, and queries over a merged view
  recorded none. Query answers are unchanged.
- In the node UI, the close button of the Create and Join dialogs sits
  in the dialog's header row, the first-context-graph tip appears only
  once the list has loaded and is empty, a failure message shows whenever
  Retry does, including when the first load fails, and missing data no
  longer shows as "—" in the Publisher Conviction identity line and
  badges.
- On testnet, in the marketplace:
  - A seller's check of its backend's tools names the function in its
    second call, as intended. A backend that takes tool calls only with
    the function named now passes it, and its service keeps offering
    tool calls.
  - The node UI no longer says that a seller's model weights are
    verified, which the node can't check: the label reads "Published
    weights", without a check mark, and its tip says the node can't
    check the seller's word.

### Tests and tooling

- The devnet comprehensive suite adds a private share inventory growth
  check, and its member-sharing check follows a share's job when the node
  answers that it could not confirm the share in time, instead of counting
  the write as missing.
- The devnet RS soak follows each share answer's recovery fields: it waits
  for an admitted share's job, and shares again only after a retryable
  answer that names no job.
- Package certification installs the semantic-runtime tools before it
  packs, and Windows CI installs again when a prebuilt binary download
  fails.

## [10.1.3] - 2026-11-27

10.1.3 fixes problems found since 10.1.2. Publications confirmed on chain
no longer stay pending over a different spelling of the same text, shares
on the default store finish sooner, and Hermes and OpenClaw chat streams
stay open behind proxies. A node's supervisor no longer gives up for good
after crashes spread over weeks. Operators can retire an obsolete failed
share, clients can seal a draft only if it is still the one they read, and
the context-graph list takes opt-in filters.

### Added

- Node operators can retire one obsolete failed share job without running
  it again. `GET /api/knowledge-assets/swm/share-jobs/{jobId}/retire` shows
  the job's graph, asset, agent, seal and operation, and a `POST` to the
  same path with the job's digest and an acknowledgment of unknown effects
  retires it. The node checks the job again, keeps a durable retirement
  receipt and takes the job out of the share queue. Other callers get
  `403`, a changed job `409`, and a store without atomic conditional
  updates `501`. See "When a failed share is obsolete" in the async queue
  operations guide.
- `POST /api/knowledge-assets/{name}/wm/finalize-guarded` seals a
  working-memory draft only if it is still the draft the caller read. The
  caller names the author, graph, predecessor, and the digest and counts of
  the public and private draft. A stale request answers `409`, and the same
  request again recovers the original seal. The existing finalize route is
  unchanged.
- `GET /api/context-graph/list` takes three opt-in query parameters:
  `named=true` lists only the graphs the node knows by name, `system=false`
  leaves out the system graphs, and `onChain=false` leaves the `onChain`
  field out of each row. A request without them gets the same answer as
  before, and any other value answers `400` with
  `CONTEXT_GRAPH_LIST_FILTER_INVALID`.

### Changed

- On the default embedded store (`oxigraph-worker`), a share waits for two
  whole-store snapshot writes instead of three, and an async share for four
  instead of five. On a store of 310,000 quads, sharing a small asset took
  a median of 2.3 s instead of 3.2 s. Blazegraph and `oxigraph-server`
  persist each write anyway, so nothing changes there.
- The node UI uses React Router 7.18.6, which includes the upstream
  security fixes for links, navigation and redirects.

### Fixed

- A publication confirmed on chain no longer stays pending when the store
  returns a literal spelled differently from the original, such as decoded
  Unicode in place of an N-Triples escape. Recovery checks the original
  operation snapshot against the recorded counts, the sealed Merkle root
  and every triple, and finishes the publication with its original asset,
  version and transaction. It sends no new transaction.
- Durable recovery on a Core keeps a graph-scoped copy the node already
  holds, and logs `outcome=unchanged`, instead of writing every asset
  again. This takes most of the store work off busy Cores, so they answer
  StorageACKs sooner.
- A VERIFY proposer counts an approval only from an approver that
  submission accepts: one signed in the current format by the address it
  names, with an identity in the sharding table other than the proposer's
  own. Approvals that submission would drop no longer end collection early,
  so a batch reaches quorum when enough eligible approvals arrive in time.
- An owed public share is kept when the node can't read its graph's access
  policy, and goes out on a later pass. Before, a passing store error
  deleted it. It still expires after 30 minutes, and a share for a private
  graph is still dropped.
- The daemon supervisor forgives earlier crashes once a worker has run for
  10 minutes, so crashes spread over weeks no longer leave a node down for
  good. Five crashes with no 10-minute run between them still stop it, and
  the supervisor then exits with a non-zero code instead of 0, so a service
  manager sees the failure.
- Hermes and OpenClaw chat streams stay connected behind reverse proxies
  and CDNs while the agent works with tools before it writes. The daemon
  sends the response head at once, with `Cache-Control: no-cache,
  no-transform` and `X-Accel-Buffering: no`, and a keepalive comment every
  15 s.
- The MCP share tool (`dkg_knowledge_asset_share`) names a pending catalog
  handoff in its reply, with its reason and the recovery job that completes
  it, as `dkg ka share` does.

### Tests and tooling

- Package certification allows 180 s for each Docker cleanup step, and
  `DKG_PACKAGE_CERTIFICATION_CLEANUP_TIMEOUT_MS` sets another limit.
- The devnet SWM soak counts a write as accepted once its retryable share
  job has succeeded.

## [10.1.2] - 2026-11-23

10.1.2 is the first 10.1 release for mainnet: nodes moving from 10.0.27
also get everything in 10.1.0 below. 10.1.1 was prepared but not
published, so its changes are listed here. It fixes problems found while
10.1.0 ran on testnet, in the Marketplace, the MCP server and the public
catalog.
It gives the node UI a new design system and makes a scoped query cost what
the context graph it reads costs. It also adds merged view queries and a
developer preview of Graph Computer Programs, both off until a node turns
them on. On mainnet the marketplace stays off, as the mainnet chains have
no marketplace contracts yet.

### Node UI

- The node UI has one design system, in dark and light themes: colour,
  type, spacing and corner sizes all come from shared tokens. Each colour
  means one thing: the memory layers are slate (Working Memory), cyan
  (Shared Working Memory) and purple (Verifiable Memory); green, amber and
  red mean done, needs your action and failed; and blue marks roles and
  access.
- Tabs behave like browser tabs, and pages share one header, breadcrumbs
  and navigation.
- The header says only what the node reports: Connecting, Connected with
  its peer count, No peers, or Unavailable after three failed status checks
  in a row.
- The app works on small screens: below 860 px the side panels open one at
  a time, the header fits down to 320 px, and tables scroll inside their
  cards.
- Every view reads a Verifiable Memory receipt's on-chain evidence through
  one shared model, so they all show the same receipt.
- The wording is plainer: it says what the node does for its user rather
  than how it is built.
- Publisher Conviction Accounts are easier to follow on the Dashboard,
  Settings and PCA screens, and a "What is a PCA?" dialog explains them in
  the app.
- A reply in the agent panel finishes even when the panel is closed while
  it streams.
- The Marketplace section follows the light and dark themes like the rest
  of the app.

### Added

- A developer preview of Graph Computer Programs: S-expression and
  TypeScript Programs stored in a context graph, which a node runs once its
  user approves their effects and records with RDF receipts. The node runs
  them only when `semanticRuntime.enabled` is `true` in its config, and it
  is off by default. Two new packages carry it:
  `@origintrail-official/dkg-semantic-runtime`, the runtime, and
  `@origintrail-official/dkg-graph-computer`, a TypeScript client that
  uploads, approves and invokes Programs. The node UI adds a TypeScript
  Program editor to each project.
- Building the semantic runtime's Wasm takes a pinned Rust toolchain (see
  `rust/README.md`). A node built from source without it skips the Wasm with
  a warning and can't run the semantic runtime; set
  `DKG_SEMANTIC_RUNTIME_WASM=required` to make that build fail instead. CI
  and release packing require the Wasm, so the published package includes
  it.
- Merged view queries, opt-in. A view query can ask for
  `semantics: "merged"` and match its patterns across all of a layer's
  assets at once, from a read graph the node keeps. Requests without
  `semantics` keep per-asset answers, and the response's `semantics` field
  says which answered. `query.readGraphs` turns read graphs on per node,
  layer or context graph (`off`, the default, `build` or `serve`), and
  `query.viewSemantics` sets the default per context graph.
  `dkg store read-graphs status | check | rebuild | drop` manages them, and
  `dkg view-semantics report` shows how merged answers would differ. A node
  keeps read graphs off while the release `dkg rollback` would activate
  doesn't recognize them, so a node updating from 10.1.0 or 10.0.27 keeps
  them off. See [Read graphs](docs/use-dkg/read-graphs.md).
- A limit on the node's graph catalog, its in-memory list of the store's
  graphs: `store.graphCatalog.maxBytes`, 256 MiB by default
  (`DKG_STORE_GRAPH_CATALOG_MAX_BYTES` wins when set). The node warns at
  50 % and 80 % of it, the alert set has a rule on the 80 % warning, and a
  query that needs the catalog past its limit gets a retryable
  `503 STORE_INTERNAL_LIMIT` rather than an answer cut short. See
  [Graph catalog limit](docs/use-dkg/graph-catalog-limit.md).

### Changed

- Nodes no longer serve the legacy publish protocol `/dkg/10.0.0/publish`,
  which nothing has sent on since publishing moved to the V10 lifecycle and
  StorageACK. Tentative publishes that an earlier version journaled are
  still restored at start, and confirmed or expired as before.
- VERIFY approvals (`dkg verify`, `POST /api/verify`) use a new signing
  format. Approvers and proposers on earlier versions do not count each
  other's approvals, so until every approver runs this release, a batch
  reaches quorum only among upgraded nodes and is otherwise stamped
  partially verified or self-attested, as when approvals are missing.
- The daemon does not start when API authentication is off
  (`auth.enabled: false`) and `apiHost` is not a loopback address, such as
  `0.0.0.0`, `::`, a LAN address or a host name other than `localhost`.
  `daemon.log` says why the node stopped: turn authentication back on, or
  set `apiHost` to `127.0.0.1`.
- Blazegraph setup no longer reuses or restarts an existing DKG Blazegraph
  container that publishes its port beyond this host's loopback interface
  (`0.0.0.0`, `::`, another address, or the host's network), as containers
  created before 7 Aug 2026 do. Setup stops and says how to recreate the
  container on `127.0.0.1`: with `docker rm -f <container>` and setup again
  when the journal is in the container's named volume, and after a backup
  otherwise. To check a running node, `docker port <container>` should list
  only `127.0.0.1`.
- The daemon logs a `WARNING` at start-up when `apiHost` is not a loopback
  address, and a second one when CORS allows every origin there:
  `apiHost: "0.0.0.0"` with `corsOrigins` unset, or `corsOrigins: "*"`.
  Keep the API on `127.0.0.1`, reach the node from elsewhere through a
  reverse proxy that terminates TLS, and set `corsOrigins` to the origins
  that need the API.
- Gossip runs on gossipsub 17.2.1 (was 16.1.1), which limits the topic
  subscriptions it records for each peer. The node records up to 2 MiB of
  topics per peer on the mainnets, about 1,500 to 1,850 DKG topics, and
  8 MiB elsewhere, about 6,000 to 7,400. gossipsub's 1 MiB default holds
  fewer than a testnet Core node subscribes to. The node leaves a peer out
  of its publishes on topics beyond the limit. Nodes on 16.1.1 and 17.2.1
  share one gossip mesh.
- A scoped query costs what the context graph it reads costs: it finds its
  graphs in the node's graph catalog instead of listing the whole store. A
  caller's byte budget covers only the reads made for its own query.
- Core nodes send fewer RPC requests for Knowledge Assets that wait to reach
  Verifiable Memory. The VM reconcile pass and the StorageACK promotion lanes
  read an asset's latest Merkle root and then its publisher, a request each,
  and an asset that stays pending is read again on every sweep. The two
  reads now go out together, so the node's read batching sends them as one
  request. On the mainnet Core nodes measured, that is up to about 14,000
  fewer requests a day on Gnosis and 24,000 on Base, depending on how many
  assets are pending.
- The node UI build fits its 896 MB heap ceiling, which suits a 1.5 GiB
  node service, with the Program editor bundled: icon and lodash imports
  load only the modules they use, the Graph Computer SDK loads only the
  parts of ethers it uses, and the build no longer gzips every chunk just to
  report its size.
- A request signed with an agent key (`Authorization: DKG-Agent …`) needs
  an agent registered on the node (custodial, or self-sovereign by its
  public key through `POST /api/agent/register`) or an address in
  `auth.operatorAgentAddresses`; any other key gets
  `401 AGENT_HTTP_AGENT_UNKNOWN`. The recipient of an encryption enrollment
  the operator prepared may still sign its own activation. Register a
  backend's agent, such as a Graph Computer SDK client's, on each node it
  calls; its key stays with the backend. A Program invocation forwarded by
  another node carries its own signed delegation and needs no registration
  on the runner, but a caller's direct requests to the runner do.
- The node sends its operator token to the OpenClaw bridge only at a
  bridge URL on this host (localhost, 127.0.0.0/8 or ::1), as for Hermes
  and Prime Agent. Run the OpenClaw bridge on the node host.
- The dashboard asks for the node's token once per browser tab
  (`dkg auth show` prints it) instead of signing in automatically. On a
  node with no proxy in front of the API,
  `"auth": { "dashboardAutoSignIn": true }` restores automatic sign-in for
  a browser on the node host.

### Fixed

- Graph Computer Programs stay off until the node's operator turns them on
  with `semanticRuntime.enabled: true`, as 10.1.0 described. Managing
  Program bindings on a node that left it unset no longer starts the
  runtime; the request answers `409 SEMANTIC_RUNTIME_DISABLED`. A node that
  already stored Program configuration keeps the runtime on; set
  `semanticRuntime.enabled: false` to turn it off.
- A seller can serve tool calls on an OpenAI reasoning model that takes
  function tools on chat completions only with no reasoning. Set
  `marketplace.seller.services[].backend.reasoningEffortWithTools` to
  `none` for that service. Calls with tools then carry
  `reasoning_effort: "none"`, and calls without tools keep the model's own
  reasoning. A model that refuses `none` as well takes function tools only on
  the Responses API, so it can't serve tool calls: set `tools: false` for its
  service, and buyers then get `tools_unsupported` instead of refused calls.
- An error from one service's backend no longer takes a seller's other
  services away from buyers. When the backend refuses a call as made (400,
  404, 413, 415 or 422), the seller refuses it with a code buyers don't
  retry. Buyers then try other sellers first for ten minutes and still route
  the seller's other services, where before they left the seller out of
  every service for ten minutes. No answer, timeouts, and 401, 403, 408,
  409, 429 and 5xx answers are handled as before. When a service's backend
  refuses a call with tools, the seller checks with minimal calls with tools
  of its own: one where the model chooses, and one that names the function.
  If the backend refuses both, the service stops offering tools until the
  node restarts, so buyers answer such calls with `tools_unsupported`
  instead of sending them.
- A node that turns the marketplace on where its chain has none of the
  marketplace's contracts, as on the mainnets for now, keeps buying and
  selling off with one log line. Before, the buyer's job started anyway,
  failed on every tick and posted a "Marketplace renewal failed"
  notification each time. The node asks its chain for the contracts once at
  start-up, and only when the marketplace is on. A failed RPC call says
  nothing about the contracts, so the node then starts the marketplace as
  before.
- A node with an endpoint in `chain.rpcUrls` that never answers no longer
  piles up RPC requests while its node UI is open. Each
  `GET /api/wallets/balances`, which the UI's Settings page sends every
  60 seconds, left behind a connection that asked that endpoint for its
  chain id once a second until the node restarted, through the same request
  budget as the node's own chain work. On a mainnet Core node this filled
  the budget within a day and stopped its proofs. The route now uses the
  configured chain's network, so it asks no endpoint for it, and closes its
  connections once it answers.
- A Core node no longer spends a large share of its RPC on context graphs
  that peers announced but nobody registered on chain. A Core node subscribes
  to every graph it hears of over gossip. For one that was never registered,
  every reconcile attempt paid for a live chain scan and then failed with
  "has no resolved on-chain id", and the node asked about such graphs every
  minute, up to eight a minute, for as long as it ran. On a Base mainnet Core
  node that came to about 80,000 requests a day. The node now waits before
  asking again about a graph whose name the chain holds no id for: a minute
  at first, doubling up to an hour. A graph that does get registered is
  picked up as soon as the node sees it on chain, as before.
- An MCP server registered by hand, with no `DKG_HOME` or workspace config
  selected, now loads the default node home's credentials, so its
  authenticated tools no longer answer `401`. An explicit home or workspace
  config still comes first.
- The MCP server's default `mine` listing shows only graphs the user takes
  part in, by the node UI's membership rule, instead of every graph the node
  has discovered.
- A node refuses a public catalog head it cannot apply before it writes
  anything to shared memory, so shared memory and Verifiable Memory stay
  untouched.
- An agent built on a pre-built chain adapter verifies finalized public
  catalog heads over the RPC endpoints its adapter names, as a node does.
- Query routes answer a context graph the node holds nothing of the same
  way as one the caller may not read.
- Every store write path checks its terms and protocol metadata before they
  reach the store.

### Security

- The Node.js release that `dkg start`, daemon start, auto-update slot
  activation and the `node-security` check of `dkg doctor` expect is now the
  [2026-11-11 Node.js security release](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases):
  22.23.5, 24.22.3 or 26.13.1 (was 22.23.4, 24.22.1 or 26.12.1). Older
  releases log a `WARNING` and the node still starts. Upgrade Node.js on every
  host that runs a node and restart the node. The README, the quickstart and
  [Updates and rollback](docs/use-dkg/updates-and-rollback.md#nodejs-security-releases)
  name the new releases.

### Documentation

- The MCP guide explains how to configure a client by hand when setup does
  not detect it, with the supported client locations and formats, and how
  to recover when authenticated tools answer `401`.

## [10.1.0] - 2026-11-10 (testnet only)

10.1.0 opens the NeuroSymbolic Marketplace on testnet, where nodes that opt
in buy and sell inference. It also keeps publishing and recovery steady
under load and gives the node UI a new look. It was published for testnet
only; mainnet moves from 10.0.27 straight to 10.1.1.

### Highlights

- **The NeuroSymbolic Marketplace on testnet.** Nodes that opt in buy
  inference through an OpenAI-compatible gateway, and Core Nodes sell it
  from an inference backend they configure, with their offers in the
  Verifiable Memory of the testnet Marketplace Context Graph.
  Subscriptions and receipts settle on the marketplace contracts on Base
  Sepolia. On mainnet the marketplace stays inactive until its contracts
  are deployed there (#3645, #3720, #3721, #3738, #3742, #3747, #3756).
- **A new look for the node UI.** A fresh theme and type across the app
  (#3721).
- **Correct catalog content after draft edits.** The catalog follows an
  asset's latest draft when it is shared, edited and shared again before
  its first publication (#3667).
- **Less repeated work.** Catalog backlog scans yield, parked placement
  passes reuse validated state, inventory validation encodes each value
  once, and a graph's presence check asks the store directly (#3599,
  #3631, #3640, #3600, #3694, #3708, #3712, #3722, #3754).
- **Publishing that keeps going.** Settled ACK rounds retire unused
  requests, funded wallets get work fairly, retry budgets and job cleanup
  keep their safety bounds, seal checks at admission use the publisher's
  control lane when it is on, and a funding read that fails before
  anything is sent retries on its own (#3647, #3613, #3614, #3612, #3594,
  #3595, #3699, #3728).
- **Lower transaction fees on Gnosis.** Transactions pay the priority fee
  the RPC suggests instead of at least 1 gwei, and the maximum fee keeps
  its 2 gwei floor and its headroom for base-fee spikes (#3731).
- **Private members can recover.** Approvals repair missing metadata for
  existing participants, and an empty private graph keeps proving
  membership until synchronization completes (#3689, #3630).
- **No more event-loop stalls from gossip mesh tags.** Gossipsub no longer
  tags each mesh peer with every topic it shares in the peer store. On
  nodes with many subscriptions, those tags made each reconnect block the
  event loop for seconds (#3755).
- **Useful operational evidence.** Operators can record a running node's
  CPU profile, inspect rolling prover health, see why a daemon worker
  exited, and correlate queue admission with store waits (#3606, #2627,
  #3653, #3698).

### Before you upgrade

- Nothing to set. A node that does not opt in to the marketplace needs no
  new setting, store migration or schema change, and its `config.json`
  works as it is.
- The NeuroSymbolic Marketplace is available on testnet, and nodes opt in:
  `marketplace.enabled` turns on buying, and `marketplace.seller.enabled`
  turns on selling, which also needs a Core Node, a configured inference
  backend and TRAC to publish its offers. Testnet nodes use the testnet
  Marketplace Context Graph, `testnet-marketplace`, by default. On mainnet
  the marketplace stays inactive until its contracts are deployed there.
- Tools that read `GET /api/diagnostics/rpc-usage` and pin its consumer
  labels should accept `consumerVocabularyVersion` 4.
- A seller with an `openai` backend now takes tool calls for its services
  by default. Set `marketplace.seller.services[].tools` to `false` for a
  backend that does not support tools.
- `dkg rollback` returns a node to 10.0.27. "Updating from 10.0.27" in
  `docs/use-dkg/updates-and-rollback.md` has the details.

The details follow.

### Fixed

- Daemon workers run steadily on every supported Node.js line, with or
  without optional native addons (#3650, #3658).
- Keep store settings when initialization rewrites the configuration, and
  open the store read-only for offline publisher reads (#3608, #3588).
- Rotate contended chain requests fairly, prefer recent agent peers, retry
  unfinished catalog replay on connected peers, and respect identity-probe
  backoff and open relay circuits (#3200, #3632, #3633, #3590, #3587).
- End durable recovery rounds on local backpressure, give graphs turns at
  the sync slot, and represent recovery outcomes explicitly (#3596, #3637).
- Repeat retryable publication recipient reads, treat a busy store as no
  membership verdict, and close finalization inbox entries whose content
  is already verified (#3617, #3616, #3607).
- Check read access on context graph membership reads (#3586).
- Report the fields of failed async jobs, keep failure messages to a
  bounded length, and log busy background poll reads as warnings (#3610,
  #3609, #3615).
- Answer supported filtered single-triple queries and parse RDF literals
  with less work (#3659, #3593).
- Return EPCIS events without document containers or unrelated resources,
  while recognizing the supported EPCIS namespaces (#2490).
- Close native checkpoint resources on startup failure and preserve
  shutdown ownership during daemon startup (#3589).
- Verify a native checkpoint's assets two at a time, so starting from a
  checkpoint of three or more assets stays within the compression memory
  budget (#3734).
- Check one graph's presence with the store's exact query while the graph
  catalog waits for its refresh (#3722).
- Stop a share request's admission when its client disconnects before the
  job is stored (#3727).
- Retry a queued publication on its normal bounded lane when its funding
  read fails and the publisher has proved that nothing was sent (#3728).
- Set the query dataset on graph-list reads (#3684).
- Resolve context-graph metadata from the graph's own `_meta` (#3730).
- Skip local-content discovery in a daemon write check when fresh
  metadata, the caller's authorization and an active synced subscription
  already show that the target is writable (#3744).
- Add `jobCreated: false` and `retryable: true` to the 503 answers of
  `POST /api/knowledge-assets/:name/vm/publish-async` when its context
  graph checks cannot run, so a client knows that no job was created and
  can try again (#3745).
- Cancel a Knowledge Asset descriptor read's storage queries when its
  caller times out or disconnects (#3746).
- Answer the buyer's funding and accounts views within a few seconds: the
  node keeps each buyer's account list and reads only the blocks it has not
  seen, instead of scanning the event log on every request (#3750).
- On Windows, accept a healthy managed Oxigraph server whose socket is
  reported as established rather than listening, so the node API starts
  (#3701).
- Wait up to 120 seconds in `dkg start` for a live worker and a successful
  status answer, with `--timeout` for longer, so a slow store recovery no
  longer looks like a failed start (#3707).
- Keep every older daemon log when a rotation cannot list or move the log
  files completely (#3705).
- Answer `GET /api/context-graph/list` with 503, `retryable: true` and
  `Retry-After` instead of 500 when a listing runs out of its time budget
  (#3702).
- Find Claude Desktop's relocated Windows configuration in `dkg mcp setup`
  and `dkg mcp uninstall`, natively and through WSL (#3704).

### Added

- **NeuroSymbolic Marketplace contracts (OT-RFC-27).** Buyers fund a
  subscription per epoch from a wallet or from a Conviction Account's
  allowance; sellers land buyer-signed receipts in batches that count as
  they land, up to the budget left; and `StakingV10` claims pay each
  node's share of the query/inference pool. New contracts:
  `ServiceSubscriptionsStorage`, `ServiceSubscriptions`,
  `ServiceSubscriptionsWallet`, `QueryInferenceStorage`,
  `QueryInferenceSettlement`, `StakingV10Ledger` and
  `ConvictionWithdrawalStorage`; updated: `PublishingConviction` 10.2.0,
  `StakingV10` 10.1.0 and `StakingKPI` 10.1.0. Deployed on testnet (Base
  Sepolia); the deploy steps skip mainnet networks (#3645, #3717).
- **The marketplace on the node, available on testnet (OT-RFC-27).** Nodes
  opt in. The code ships in the new `@origintrail-official/dkg-marketplace`
  package (#3720, #3738, #3742).
  - Buying, with `marketplace.enabled`: the node buys inference through an
    OpenAI-compatible gateway, `GET /api/marketplace/v1/models` and
    `POST /api/marketplace/v1/chat/completions`, which takes `dkgmk_`
    access keys only, and a renewal job funds its standing plan ahead of
    each epoch. The gateway routes calls from the offers in the graph's
    Verifiable Memory, checks each seller's quote and answer before using
    them, and refuses a receipt completed outside its request's time
    window.
  - Selling, with `marketplace.seller.enabled`, on a Core Node with an
    inference backend configured for each service it sells: the node sells
    over the DKG peer protocol and lands its receipts in batches through
    the epoch. It recovers each batch after a restart, including one it
    recorded but did not broadcast, which it sends again as signed.
  - Each seller publishes one signed offer per service to the Verifiable
    Memory of the Marketplace Context Graph, which costs TRAC. A price
    change updates the same Knowledge Asset, and an offer with two epochs
    or fewer left is extended. Until an offer is listed, its offering's
    `listing` in `GET /api/marketplace/seller` says why.
  - On testnet, buyers and sellers use the testnet Marketplace Context
    Graph, `testnet-marketplace`, by default; a node that sets
    `marketplace.contextGraphId` keeps its own value (#3747).
  - A busy gateway answers with `Retry-After`: 429 `budget_busy` when too
    many calls wait on one service, or 503 `gateway_busy` when the gateway
    holds as many calls as it takes.
  - Subscription top-ups are idempotent per key: a top-up that carries an
    `idempotencyKey` is sent at most once for that key, and a repeat gets
    the first answer, also after a restart.
  - If buying or selling fails to start, that part stays off, and the node
    keeps running.
  - The `/api/marketplace` routes cover the catalog, plans and funding,
    access keys and the seller's operations; every write needs the node
    admin token. `dkg marketplace` drives them from the CLI.
- **A Marketplace section in the node UI, hidden by default.** Services and
  seller storefronts with a playground, plans with a dry run before each
  funding, access keys, and a seller's operations. Opening the node UI once
  with `?marketplace` in its address shows the section in that browser
  (#3721).
- **Authors held on the node, with a remote signer.** A node whose remote
  signer holds payer accounts only can set `chain.signer.nodeHeldAuthor` to
  `true`: the node's own agent key then authors and owns its Knowledge
  Assets and signs its graph traffic, and the remote signer signs payer
  transactions only. It is off by default and cannot be combined with
  `chain.signer.author` (#3729).
- JSON-LD document ingestion with inline contexts, named graphs, blank nodes,
  lists, language tags and datatypes. Remote contexts and imports are
  rejected without network access. Default-finalizing asset creation rejects
  named-graph documents with guidance to use `--no-finalize` (#2506).
- Experimental native public snapshot bootstrap for an explicitly configured
  fresh Edge, with a pinned Java runtime, complete journal verification and
  authenticated catch-up. Automatic/default activation remains disabled;
  existing data directories are not migrated (#3566).
- **Tool calls through the marketplace gateway.** Calls carry `tools`,
  `tool_choice` and the tool results, and answers carry the model's tool
  calls. A seller says in its quote whether a service takes tool calls, the
  router sends such calls only to sellers that do, and the gateway answers
  400 `tools_unsupported` before anything is reserved or sent when none
  does. Answers report prompt and completion tokens separately when the
  seller provides the split. New access keys get 64-bit ids, and existing
  keys keep working (#3756).
- `dkg publisher clear-job <job-id>` and `dkg ka clear-share-job <job-id>`
  remove one finished job from a running node's queue (#3709).

### Changed

- The node UI has a new look: a new theme and type scale across the app
  frame, the panels, the agent composer, the views, and the Publisher
  Conviction and wallet pages (#3721).
- `GET /api/diagnostics/rpc-usage` reports `consumerVocabularyVersion` 4:
  its consumer labels include the marketplace's contract lookups and views
  (#3720).

### Validation and tooling

- Pin browser CI to Ubuntu 24.04, stabilize live-store timing fixtures and
  offline-read startup synchronization, and add RDF ingestion floor
  benchmarks (#3687, #3649, #3626, #3138).
- Remove internal working plans from the published source tree and document
  sustained monitoring after mainnet rollout (#3665, #3620).
- Rehearse the marketplace contract deployment on a local fork of the
  testnet chain, add a testnet smoke test, give the Solidity coverage job
  60 minutes, and extend three dated test exceptions (#3691, #3693, #3719,
  #3725).
- Share one registered-signer fallback between rotated sends, and move the
  RPC-usage consumer vocabulary into a module of its own, with no change in
  behaviour (#3739, #3740).

### Before promotion

- There are no smart-contract source or deployment registry changes in this
  candidate relative to `main` at `689dd4b540`, which already holds the
  marketplace contracts (#3645); #3720 vendors their ABIs into
  `packages/chain`. They are deployed on testnet only; mainnet needs its own
  deployment before the marketplace can run there.
- Keep native snapshot bootstrap opt-in. Its default rollout still needs a
  mainnet cold/warm/restart comparison, including rule sampling and RPC use.
- Catalog cache measurements establish CPU savings, not faster end-to-end
  publication or resolution of every storage queue timeout. Validate the
  combined candidate under representative load.
- Smoke-test buying and selling on testnet nodes that use the testnet
  Marketplace Context Graph by default, with the sellers' offers listed in
  its Verifiable Memory, before mainnet promotion.
- Qualify the final candidate commit and package bytes through the release
  procedure, including the new `@origintrail-official/dkg-marketplace`
  package, a runtime dependency of the CLI that is published with it.
  Earlier canary CI and per-PR tests do not certify this release commit.
  Verify upgrade/rollback from 10.0.27, private graph recovery, publication
  settlement and testnet smoke before mainnet promotion.
- After promotion, verify the running build through `/api/status` and monitor
  catch-up and resource use through the rollout observation period in
  `RELEASE_PROCESS.md`.

## [10.0.27] - 2026-10-29

10.0.27 makes nodes steadier and faster under load. Core nodes settle
quickly after a restart, queries and syncs do less work for the same
answers, and the queues that share and publish knowledge get store
capacity of their own, with a clear view of where their time goes.

### Highlights

- **Steady after a restart.** A node catches up each context graph once
  and then settles: it keeps verified shared memory as it is, ends a
  context graph's readiness checks when they stop finding anything new,
  and resumes an interrupted recovery where it stopped (#3401, #3413,
  #3510, #3526, #3558).
- **Faster queries.** Limited selects stop early inside the store,
  single-pattern reads over many verified context graphs skip a per-match
  duplicate check, and query authorization leaves room for other queries
  (#3144, #3415, #3550, #3552, #3553).
- **Publishing that keeps up.** The share and publish queues get store
  slots of their own, their admission checks stay fast however long their
  history grows, and their job lists come a page at a time (#3527, #3528,
  #3529, #3535, #3536, #3537, #3538, #3548, #3564, #3567).
- **A clear view of the queues.** Every five minutes a node logs one
  `async_admission_usage` line that shows how admission, the store and the
  queue workers spend their time (#3511, #3512, #3513).
- **Members stay in step.** After a context graph's owner restarts, its
  members receive the change they missed within seconds, and a share made
  while a node is still starting gets its inventory entry as soon as the
  node is ready (#3377, #3502, #3541).
- **Syncs that scale.** Nodes build snapshots from small context graph
  partitions in batches, replay their catalogs in bounded rounds when they
  reconnect, and fetch fresh public snapshots from two Core nodes at once
  (#3173, #3556, #3558).
- **Safer data.** Nodes that host shared memory for other members write it
  crash-safely, and a publication confirmed on chain completes its catalog
  step even when the node could not store it straight away (#2937,
  #3174).
- **Easier to operate.** `dkg doctor` checks nodes configured in
  `config.yaml`, the API and CLI page through large job lists, and
  operators can size the store's concurrency themselves (#3247, #3410,
  #3548).

### Before you upgrade

- Check `config.json` for a `queueRetention` block. This release reads it:
  a cleanup mode set there starts at the first start, and a wrong value
  stops the node from starting. Leave cleanup `off` on production nodes.
- On Blazegraph and managed Oxigraph stores on hosts with more than 2
  CPUs, the share and publish queues use store slots of their own, and the
  node logs `Store control path: on (...)` at start. If share or publish
  jobs get slower, set `"controlReservedSlots": 0` in the `store` block and
  restart.
- API clients: handle HTTP 413 from `/api/query` for a response above
  10 MiB, and retry a share or publish answered with 503 and
  `Retry-After`.
- Nothing changes on chain. "Updating from 10.0.26" in
  `docs/use-dkg/updates-and-rollback.md` has the same steps.

The details follow: compatibility, the full upgrade table, and every
change.

### Compatibility

**No smart-contract, ABI or deployment registry changes, and no new
network protocols.** The RFC-64 inventory database stays on schema 6. Its
confirmed catalog placements (#3174) are rows that 10.0.26 cannot read, so
`dkg rollback` to 10.0.26 removes them first; see the upgrade table.
Owed-inventory markers (#3377) are small files in a new directory under
the RFC-64 persistence directory. The async share and publish queues keep
their jobs in the store, and the paging parameters are optional, so
clients that do not send them get the lists as before (#3548).

### Upgrading from 10.0.26

| Change | Impact | Action |
| --- | --- | --- |
| The async queues get store slots of their own by default (#3527, #3535, #3536, #3564, #3567) | On for Blazegraph and managed Oxigraph (`oxigraph-server`, the `dkg init` default) on hosts with more than 2 CPUs; off for `sparql-http`, the embedded store and hosts with 2 CPUs or fewer. The share queue gets 1 slot and the publisher queue 2, beside the shared store scheduler. The daemon logs `Store control path: on (...)` or `off (...)` once at start; offline `dkg publisher` commands and in-process agents keep them off unless the environment variable is set | None. If share or publish jobs get slower, set `"controlReservedSlots": 0` in the `store` block of `config.json`, or `DKG_STORE_CONTROL_RESERVED_SLOTS=0`, which wins, and restart. See `docs/use-dkg/async-queue-operations.md` |
| Finished-job cleanup ships for evaluation, off by default (#3539, #3549, #3555) | 10.0.26 ignored `queueRetention` in `config.json`; this release reads it. A `report` or `delete` mode set there starts at the first start, and an invalid value or unknown key stops `dkg start` and the daemon. `delete` cannot be undone | Leave it `off` on production nodes. Check `config.json` for `queueRetention` before you update |
| Publisher clear keeps related jobs, and offline commands wait for the daemon (#3555) | Bulk clear (`POST /api/publisher/clear`, `dkg publisher clear finalized\|failed`) keeps a finalized job while an older failed job of the same asset remains, so the count it returns can be smaller. `dkg publisher cancel`, `retry` and `clear` exit 1 with `DKG_DAEMON_RUNNING` while a daemon runs, and leave the store to it | Read the returned count. Use the running daemon's API, or run `dkg stop` first |
| Job lists can be paged (#3537, #3538, #3548) | `GET /api/knowledge-assets/swm/share-jobs` and `GET /api/publisher/jobs` take `pageSize` (1 to 1,000) and `cursor` and answer `{ jobs, nextCursor, complete }`; `dkg ka share-jobs` and `dkg publisher jobs` take `--page-size`, `--cursor` and `--all`. Without them the routes answer as before, except that an unknown publisher `status` answers `400 PUBLISHER_LIST_STATUS_INVALID`. `GET /api/publisher/stats` counts in the store | Page large queues and stop on `complete`. Do not combine `limit` with paging |
| Concurrent write checks share one store read (#3530) | Concurrent share or publish requests from one caller to one context graph share one write-preflight check, and store pressure in its follow-up reads answers a retryable 503 with `Retry-After: 1`. The daemon logs `Write preflight coalescing: on, result cache: off` at start | Retry a 503 that carries `Retry-After`. `DKG_WRITE_PREFLIGHT_COALESCING=0` turns the sharing off |
| A usage line every five minutes (#3511, #3512, #3513) | `async_admission_usage`, at start, every five minutes and when idle, with matching OpenTelemetry instruments; it costs one background count per interval. The store's rejection metric gains an `operation_family` label | None. The fields are described in `packages/cli/docs/async-admission-usage-line.md` |
| Public queries have a response budget (#2911) | `/api/query` reads at most 10 MiB of a public query's store response and answers HTTP 413 above it; the bounded v1 route keeps its 422 | Narrow or page a query that returns more |
| `dkg doctor` reads `config.yaml` (#3247) | On a node configured in `config.yaml` the doctor runs every config check, and `dkg update` on such a Core runs the Core checks. A malformed config file makes the doctor warn, report the file and exit 2 | Fix what the doctor reports |
| Shared memory hosting writes crash-safely (#2937) | A node that hosts shared memory for other members syncs each acknowledged append to disk before it answers | None |
| An optional store concurrency policy (#3410) | `DKG_STORE_CONCURRENCY_POLICY=configured` lets `DKG_STORE_MAX_CONCURRENT` go above the CPU count, with one slot each kept for acknowledgements and health checks. The default stays `cpu` | None |
| `dkg rollback` to 10.0.26 removes confirmed catalog placements (#3174) | A publication confirmed on chain whose catalog step the node has not stored yet is kept as a confirmed catalog placement, a new kind of row in the RFC-64 inventory database. 10.0.26 does not start on a database that holds one. `dkg rollback`, and `dkg rollback --stores-for` for a version installed by hand, remove these rows and their failure diagnostics for any release before 10.0.27, and name the assets; 10.0.26 does not finish their catalog step | Roll back with `dkg rollback`, or ready the stores with `dkg rollback --stores-for <version>` before starting an older version installed by hand |

### Fixed

- **A node settles after a restart** (#3510): catch-up counts finalized
  shared memory that Verified Memory already holds with the same bytes as
  held, and remembers up to 20,000 such snapshots for 6 hours in memory.
  A context graph's readiness checks end after two attempts in a row that
  resolve nothing new.
- **One `publishedAt` per shared memory operation** (#3526): each operation
  keeps its earliest valid stamp, so conflicting, malformed or oversized
  older stamps leave a context graph's sync running. Duplicate stamps
  already stored are cleaned up on stores that support SPARQL UPDATE.
- **Recovery resumes where it stopped** (#3401, #3413): an interrupted
  full-graph recovery resumes from the part it already verified, also for
  assets over 100,000 rows or 10 MiB. After a restart, recovery skips
  unchanged context graphs and fetches only the assets the store lacks,
  with a bounded full recovery where it cannot.
- **Fresh public snapshot sync keeps up with a changing context graph**
  (#3558, bringing in #3523): it fetches from two Core nodes at once, one
  transfer per node, and recovers by itself after a restart, a cancelled
  subscription activation or a failed save. A holdings check that stalls
  for 30 s hands over to normal recovery.
- **Members receive the change they missed after an owner restart**
  (#3502): a member that reconnects to the restarted owner of a public
  context graph is told of the latest change at once. The owner logs
  `SWM change notice for … sub-graph "…" (…) to new follower …: reached`.
- **Shares admitted before the catalog authority is ready get their
  inventory entry** (#3377, #3541): such a share leaves a durable marker,
  and the node writes the owed inventory row once the authority is ready,
  also across restarts. Pending markers leave shares in other context
  graphs to go ahead, and recovery wakes by itself when periodic retries
  are turned off. A waiting replay logs
  `causeCode: SWM_INVENTORY_HANDOFF_PENDING`.
- **A publication confirmed on chain completes its catalog step** (#3174):
  the node keeps the obligation and completes it later without a new
  transaction. Empty sub-graph names are refused up front.
- **Private publishing stays steady while other agents update their keys**
  (#3547): recipient checks hold while an unrelated agent updates its key
  or peer route.
- **Catalog replay on reconnect runs in bounded rounds** (#3173): two peer
  streams and at most eight context graphs per round, with each context
  graph's backoff kept.
- **The node UI reads context graph statistics in bounded batches**
  (#3015): at most eight graph partitions at a time, with the caller's
  read access checked for each batch.
- **Nodes that host shared memory write it crash-safely** (#2937): a
  temporary file, fsync and rename, so an acknowledged write survives a
  crash, and a torn tail is repaired before the next write.
- **`dkg doctor` checks a node configured in `config.yaml`** (#3247): the
  daemon loads `config.yaml` when there is no `config.json`, but the doctor
  read only `config.json`. On such a node it reported "No config file" and
  skipped every config check. It also took a Core node for an Edge node, so
  install-layout described the node's release slots as legacy Edge state.
  The doctor now reads the file the daemon loads and reports a YAML syntax
  error as malformed YAML. A malformed `config.json` or `config.yaml` no
  longer stops `dkg doctor` with a stack trace: it warns, runs its checks
  and reports the file.

### Changed

- **The async queues have a control path** (#3527, #3535, #3536, #3564,
  #3567): the schedulers `store-control-share` (1 slot) and
  `store-control-publisher` (2 slots) carry the queues' bookkeeping, that
  is admission checks, job writes, claims, leases and job-state reads,
  beside the shared store scheduler and without taking its capacity. The
  slots show in `/api/status`, `/api/diagnostics/backpressure`, the
  `resource_usage` line and the `"priority": "control"` field of a 503.
  A refusal on a slot answers a retryable 503 with `Retry-After: 1`. See
  the upgrade table for the defaults.
- **Queue admission costs stay flat as history grows** (#3528, #3529): the
  share duplicate check reads only its selector's unfinished jobs, and the
  `vm/publish-async` admission reads only the asset's own key after one
  scan for older unindexed jobs per process.
- **Job lists and statistics read the store in bounded steps** (#3537,
  #3538, #3548): the share queue's list, statistics and recovery sweep and
  the publisher queue's list read a bounded number of rows at a time, and
  the list routes accept paging; see the upgrade table. A list without a
  cursor logs a warning above 5,000 rows.
- **Write preflight checks are shared** (#3530): see the upgrade table.
  `DKG_WRITE_PREFLIGHT_CACHE` (off by default) adds a short result cache,
  with `DKG_WRITE_PREFLIGHT_CACHE_TTL_MS` (2,000 ms, 100 to 10,000).
- **Query plans do less work** (#3144, #3415, #3550, #3552, #3553): a plain
  `SELECT … LIMIT n` applies its limit inside the store; a single-pattern
  select over many verified context graphs skips a per-match duplicate
  check; exact graph verification makes two store calls; managed Oxigraph
  results decode with fewer allocations; and query authorization caps its
  parallel metadata reads at the store lane's capacity.
- **Snapshot building reads small partitions together** (#3556): up to 64
  partitions per store request when the store is idle, 32 under background
  load and 8 while interactive work waits, so a snapshot build holds more
  partitions in memory at once (41 to 57 MiB more at its peak in the
  benchmark).
- **Publication keeps its authority caches** (#3397) when their inputs
  have not changed.
- **Releases move every npm dist-tag on one one-time code, and stable
  promotion checks the candidate's evidence first** (#3507, #3525, #3571):
  for maintainers; see `RELEASE_PROCESS.md`.

### Added

- **`async_admission_usage`** (#3511, #3512, #3513): a logfmt line and
  OpenTelemetry instruments for store rejections and waits, HTTP admission
  by route, phase and code, share-queue heartbeats and publisher pick-up
  and queue depth; see `packages/cli/docs/async-admission-usage-line.md`.
- **`store.controlReservedSlots`** (#3564) and
  **`DKG_STORE_CONTROL_RESERVED_SLOTS`** (#3527): `0` turns the queue
  slots off, `share:1,publisher:2` sets them.
- **Finished-job cleanup, off by default** (#3539, #3549, #3555):
  `queueRetention.share` and `queueRetention.publisher` in `config.json`,
  with `mode` (`off`, `report` or `delete`), `intervalMs`, `batchSize`,
  `rescanIntervalMs` and age windows of at least 24 hours. With a mode on,
  the daemon logs an `async_promote_retention_pass` summary. See
  `docs/use-dkg/async-queue-operations.md` before you turn it on.
- **`DKG_STORE_CONCURRENCY_POLICY`** (#3410), **`DKG_WRITE_PREFLIGHT_COALESCING`**,
  **`DKG_WRITE_PREFLIGHT_CACHE`** and **`DKG_WRITE_PREFLIGHT_CACHE_TTL_MS`**
  (#3530).
- **A Kafka source handler for the DKG Source Worker** (#3392): each Kafka
  record becomes a private Working Memory knowledge asset, acknowledged
  after a sealed readback. It is a workspace package and is not published
  to npm.
- **Async queue documentation** (#3570): `docs/use-dkg/async-queue-operations.md`,
  `docs/build/async-jobs.md` and "Updating from 10.0.26" in
  `docs/use-dkg/updates-and-rollback.md`; and the OKF to RDF mapping as
  ADR 0009 (#3237).

### Tests and tooling

- Broader tests for the MCP server, EPCIS, the graph viewer, the Kafka
  plugin, the prime agent bridge, shared memory retention, Node 26 RPC
  dispatch and script temp repositories (#3238, #3491, #3508, #3509,
  #3522, #3534, #3546, #3560, #3561), the devnet member-sharing suite
  (#3500), the network simulator (#3490, #3559), the async queue
  contention benchmark (#3514, #3531, #3545), installed-package
  certification on `main` and nightly campaigns on `testnet-canary`
  (#3499, #3542).

## [10.0.26] - 2026-10-25

10.0.26 makes collaboration between AI agents dependable on any network.
Agents that share a context graph can join it, add knowledge and see each
other's contributions within seconds, also when they run behind home
routers, company firewalls or cloud networks and reach each other only
through relays. The release also makes nodes steadier and lighter on
resources, adds a one-command way back to 10.0.25, and strengthens
security.

### Highlights

- **Collaboration on any network.** Newly approved members of a curated
  context graph can write as soon as the curator's member list reaches
  them, and every member receives the others' contributions within
  seconds. On the public testnet, a member's write reached the other
  members in 3 to 8 s, with every connection between them going through
  relays (#3421).
- **A steadier network.** Nodes reuse the connections they already have,
  relays keep the reservations agents depend on, and every installation
  runs exactly the network libraries that the tests cover (#3379, #3437,
  #3440, #3444, #3445).
- **Large context graphs, small footprint.** Nodes sync even very large
  context graphs within fixed memory limits (#3430).
- **Data arrives quickly.** Core nodes keep verified content and stream
  exact assets to the nodes that ask for them, query results stream
  straight from the store, and edge nodes can opt in to a shared,
  authenticated chain cache on core nodes for fewer blockchain requests
  (#3391, #3473).
- **A safe way back.** `dkg rollback` returns a node to 10.0.25 with its
  data (#3484).
- **More reliable sharing and publishing.** Interrupted shares finish
  under their original job, a client can confirm a share whose answer it
  lost, transactions keep going through when network fees spike, and
  creating a context graph rides out a busy moment on the node (#3389,
  #3393, #3396, #3434, #3497).
- **Security first.** Nodes tell you when Node.js lacks its latest
  security fixes, refuse Brotli-compressed web responses as an extra
  safeguard, and run updated dependencies (#3422, #3424, #3449).
- **Easier to operate.** Nodes write a short resource summary every five
  minutes, keep three days of logs on their own, and can pause and resume
  publishing (#3354, #3412).

### Before you upgrade

- Upgrade Node.js to 22.23.4, 24.22.1, 26.12.1 or later, then restart the
  node.
- Back up the node as usual, and leave some free disk space: at its first
  start on this release the node keeps a copy of one of its databases.
  `dkg rollback` returns it to 10.0.25 if you need to.
- Upgrade both edge and core nodes: the network improvements use both.
- If your nodes reach each other over a private LAN or VPN, set
  `lanAddressesEnabled: true`.
- Remove any external `logrotate` rule for `daemon.log`.
- Nothing changes on chain.

The details follow: compatibility, the full upgrade table, and every
change.

### Compatibility

**No smart-contract, ABI or deployment registry changes.** Four new
protocols. The connection monitor pings over `/dkg-liveness/ping/1.0.0`
(#3437); a node on 10.0.25 answers that it does not support it, which
counts as alive, and this release still answers `/ipfs/ping/1.0.0`. A
Core on an official deployment serves the chain cache over
`/dkg/10.0.0/core-chain-cache-source/1` and
`/dkg/10.0.0/core-chain-cache-snapshot/1`, and a Base mainnet Core proves
itself a snapshot source over `/dkg/10.0.0/public-snapshot-source/1`
(#3391); nodes on 10.0.25 register none of them. gossipsub 16.1.1 keeps
the wire format, signatures and message ids of the 15.x line that nodes on
10.0.25 run, so nodes of both versions share one gossip mesh (#3440). The
share, notice, sync and catalog messages are unchanged: a member on
10.0.25 receives the resent notices and the member fan-out, and a pull
from this release asks a peer on 10.0.25 for less, never differently
(#3435, #3438). Peers on 10.0.25 use the open relay circuit to an Edge on
this release once identify gives them its new address list (#3444). The
RFC-64 inventory database moves to schema 6 at its first start on this
release, which a node on 10.0.25 refuses until `dkg rollback` gives it back
(#3484), and a queued publication can end with a failure code that 10.0.25
does not know (#3352, #3431); see the upgrade table before you upgrade. The testnet defaults list a different
second fallback chain endpoint (#3385).

### Upgrading from 10.0.25

| Change | Impact | Action |
| --- | --- | --- |
| Node.js 22.23.4, 24.22.1 and 26.12.1 fix CVE-2026-111497, and outbound HTTP refuses Brotli-encoded responses (#3449) | The node takes `br` out of the Accept-Encoding of its outbound requests and fails a response whose Content-Encoding names `br` before anything decodes it, with `DKG_BROTLI_RESPONSE_REFUSED`: chain RPC, the daemon's own requests and local-agent forwards. At start it logs `Outbound HTTP refuses Brotli-encoded responses (CVE-2026-111497 hardening)`, or a `WARNING` with the reason when it cannot install the refusal. `GET /api/status` reports `runtime.nodeVersion` to a caller that may administer the node and `null` to others, and `dkg status` prints it on its `Runtime:` line. The node also starts on an earlier Node.js release, and auto-update keeps working there | Upgrade Node.js to 22.23.4 or later on the 22 line, 24.22.1 or later on 24, or 26.12.1 or later on 26; the 23 and 25 lines get no fix. On a NodeSource install, `sudo apt-get update && sudo apt-get install --only-upgrade nodejs`. Restart the node and check the `Runtime:` line of `dkg status`. See `docs/use-dkg/updates-and-rollback.md` |
| A node warns while Node.js lacks the 2026-10-21 security fixes (#3422) | `dkg start`, daemon start and auto-update slot activation log a `WARNING` when Node.js predates 22.23.4, 24.22.1 or 26.12.1 on its line, or runs an end-of-life line (21 or older, 23 or 25), and the node still starts. `dkg doctor` reports the same as the `node-security` warning, which sets exit code 1. `engines.node` and the `node:sqlite` floor are unchanged, so every node that starts on 10.0.25 starts on this release | Upgrade Node.js, as in the row above. `doctor.skipChecks` skips the `node-security` check |
| The RFC-64 inventory database moves to schema 6 (#3352) | At its first start on this release the node adds one table for the failure records of private catalog placements; canonical markers, digests and signatures are unchanged. A node on 10.0.25 supports schema 5 only and refuses the upgraded database until `dkg rollback` gives it back, as in the next row | Use `dkg rollback` to go back to 10.0.25; a backup of the node's data before you upgrade stays the safest way back. Do not lower the database's `user_version` by hand or delete owed markers to start an earlier version |
| `dkg rollback` takes a node on this release back to 10.0.25 with its data (#3484) | Before it stops the node, `dkg rollback` checks that the local stores can be given back in a form the older release opens, and otherwise refuses and changes nothing. It lowers the RFC-64 inventory database from schema 6 to 5 and keeps every row 10.0.25 reads, including rows written after the update. Before any schema migration the node keeps one copy of the database as it was, for example `rfc64-sync/inventory-v1.schema-v5-to-v6.pre-migration.sqlite3`; migrating needs free disk space for the copy, twice the write-ahead log and 64 MiB, and with less the node stops at start-up, says so and leaves the database as it was. When the database is not exactly schema 6, the rollback restores that copy, which lacks what the node recorded after the update, and keeps the replaced database as `rfc64-sync/inventory-v1.schema-v6.before-rollback.sqlite3`. The stores stay held until the older release is installed (Edge) or its slot is active (Core). `dkg rollback --stores-for <version>` readies a stopped node's stores for a version installed by hand. Described in `docs/use-dkg/updates-and-rollback.md` | Keep free disk space for the copy before you upgrade. To roll back, stop a service manager that restarts the node by itself (for example systemd with `Restart=always`), run `dkg publisher clear failed` (see the row for #3431) and `dkg rollback`, then start the node or service |
| Edges with public relays announce only public and relay addresses (#3444) | On an Edge whose configured relays all have public addresses, as on the bundled networks, the node leaves loopback, private (RFC 1918), shared (100.64/10), link-local and unique-local addresses out of its address list, its peer record and identify; relay circuit addresses stay, and an explicit `announceAddresses` list is announced as given. Such an Edge treats a peer that announces no public address or DNS name as relay-only, and sends its requests, sync pages, catalog replays and metadata fetches included, over the relay circuit already open to it, without a dial. At start it logs `Addresses: announcing public and relay addresses only; a peer that announces no public address is reached over its open relay circuit (set lanAddressesEnabled for a LAN or VPN deployment)`. Cores keep their routes, and so do devnets, whose relays are local. Peers on 10.0.25 take the new address list with the next identify and then use the open circuit too | None on the bundled networks. Where nodes reach each other over a LAN or VPN, set `lanAddressesEnabled: true` in the node configuration, or `DKG_LAN_ADDRESSES_ENABLED=1`, which wins |
| A node reuses an open relay circuit and gives each peer one round of connection work (#3379, #3445) | After a dial leaves only relayed connections to a peer open, or a request's deadline cuts the dial while a circuit stays open, the node records the peer with its set of direct addresses for 5 minutes, at most 4,096 peers, and opens later streams on the open circuit without a dial, while the circuit has at least 16 MiB of its data allowance left and outlives the operation's time budget. A changed address set, a direct connection or the end of the 5 minutes brings the dial back. Once a peer is admitted, a second relayed connection to it starts no network admission, catalog replay or sync-on-connect; a peer that is not admitted yet gets the full work on its next connection. A circuit through a relay enters the peer store only once it has reached the peer, each failed circuit candidate is logged with its address and error, and the node's profile names a configured relay it holds a reservation on | None |
| Relays keep refreshed reservations, and the connection monitor allows 20 to 25 s for a ping (#3437) | On a node that runs the relay server, a refreshed reservation stays, with its circuits, until one reservation lifetime after its last refresh, and an expiry removes only the peer's current reservation. The libp2p connection monitor pings each connection every 30 s, allows 20 to 25 s for the answer and aborts a connection whose ping fails, so a peer that stops answering goes within 55 s. It pings over the new protocol `/dkg-liveness/ping/1.0.0`; a node on 10.0.25 answers that it does not support it, which counts as alive, and this release still answers `/ipfs/ping/1.0.0`. The peer health check opens no ping stream of its own and reports the round trip the monitor measured. These are libp2p's own options and a runtime repair, so npm installs run them; the workspace patch on libp2p is removed | Upgrade relays and Cores to keep refreshed reservations |
| The published packages pin the libp2p family to exact versions (#3440) | An npm install, `npm install -g` on an Edge or an install into a Core's release slot, places the versions CI tests: libp2p 3.5.1, circuit-relay-v2 4.2.17, yamux 8.0.7, tcp 11.0.32, identify 4.1.18, kad-dht 16.4.9, `@libp2p/utils` 7.4.5, gossipsub 16.1.1 and the rest of the family's 34 packages. The CLI package pins the 21 family packages that other packages depend on, so every dependent reuses them. These are the versions that fresh npm installs resolve, except gossipsub, which moves from the 15.x line to 16.1.1. The workspace patches on libp2p and yamux are removed; yamux 8.0.2 and later carry that fix. Generic utilities below the family keep their ranges | None. Do not override the pinned versions in an install |
| Gossip runs on gossipsub 16.1.1 (#3440) | gossipsub 16.1.1 keeps the wire format, signatures and message ids of the 15.x line that nodes on 10.0.25 run, so nodes of both versions share one gossip mesh. A peer that subscribes to a topic whose mesh is short is grafted at once | None |
| An approved member waits for its member list (#3436, #3439) | After a curator approves a join, the member fetches the graph's metadata from the curator. Until the member list arrives, a write by the approved agent is refused with the retryable authority reason `approved-member-metadata-pending`: a synchronous share answers 503 with `retryable: true`, and an async share job stays `failed_retrying`, names the reason in `lastError.authorityReason` and goes through once the list arrives. `POST /api/context-graph/<id>/request-join` (`dkg context-graph request-join`) then sends nothing, answers 200 with `status: "approved"` and `joinState: "approved-metadata-pending"`, and brings the next metadata fetch forward, no sooner than 15 s after the last one; `reRequest: true` (`--re-request`) sends a new request anyway. `GET /api/context-graph/list` shows `joinState: "approved-metadata-pending"` on such a row, and the node skill tells agents not to ask again while it shows. A complete snapshot from the curator that leaves the member out ends the state. The metadata recovery after an approval ends once the member's metadata is confirmed. The curator of a public graph registered on chain answers a repeated request from an admitted member as already a member. Subscribers take a graph's member list only from its curator | Retry the 503 of a synchronous share, or follow the async job. Upgrade the members' nodes and the curator's node |
| A member's first subscribe to an unregistered public graph reaches its author behind the first peer window (#3467) | The fetch of the graph's owner-signed seed asks the next windows of the same rotation of connected peers before it reports a miss: each connected peer once, at most 32 peers, and no new window once the fan-out budget is spent, so an Edge's first attempt asks every peer it is connected to. Peer selection, rotation and acceptance are unchanged, and a miss logs at debug level how many peers were asked | None |
| A Core pulls a peer's agent profile again until it arrives (#3475) | When a connect-time pull of a peer's `agents` graph leaves that peer's own profile missing, the node pulls the graph from that peer again 2 s, 10 s and 30 s later, until the profile is there: one episode per peer at a time, only while the peer stays connected, and none again in the session for a peer whose episode ran out. Only nodes that sync the system graphs on connect do this, Cores by default; Edges are unchanged. The catch-up after an authority change stays scoped to the changed graphs (#3380) | None |
| The curator resends missed change notices, and members keep pulling their graphs from the owner (#3435) | A follower that a change notice did not reach is sent it again 3 s later and once more 15 s after that; a newer notice of the same scope takes the resends over. A follower whose identify lists no notice protocol is left out, and one that refuses the protocol is not sent it again. Each notice writes one line, for example `SWM change notice for "<graph>" root (<operation>): reached 14 of 15 follower(s), 3 on a resend; not reached: <peer>=timeout; 1 without the notice protocol`. The once-a-minute pull of #3258 covers a public graph whose allowlist names one of the node's agents, not revoked, for as long as it does, except a graph the node curates. When no owner peer is connected and no other peer gave new data, that pull connects to the owner the way a share does, within 10 s and with a 60 s pause for an owner peer it could not reach: at most one more pull per graph and interval, and none for a graph whose authority is not confirmed yet. A catch-up asks the graph owner's peers whenever they are candidates, and one peer not yet known as a good source beside the known ones; an answer with metadata and no data does not make a peer a good source | Upgrade the curator's node for the resends and the members' nodes for the pulls. `DKG_RECENT_SHARED_MEMORY_PULL_ENABLED=0` turns the pull off |
| A share into a curated public graph goes to the graph's connected members, and a shared-memory pull fetches its data phase only when needed (#3438) | A share into a public graph also goes to the connected peers of the agents on the graph's allowlist, as the local agent registry maps them, subscribers or not, outside the per-share probe limit and the large-graph cap: at most 64 agents a graph and 8 peers each, with the lookup kept for a minute and the connections read at each share. Private graphs and graphs with a peer allowlist are unchanged. A public shared-memory round asks for the data phase only when the metadata it fetched names a legacy root or a graph-backed snapshot, or cannot tell; shares of Knowledge Assets arrive in the snapshot phase. A round that asks for it leaves the graphs that carry such shares out of the root-entity check, and the drop warning names the graph and the peer. No wire change: a peer is asked for less, never differently | Upgrade the members' nodes |
| Cores serve the exact-asset stream and keep the verified bodies they serve, by default (#3391) | The exact-asset stream is on unless switched off: a Core serves it for graphs registered as public, and every node requests it from Cores that advertise it, for eligible public assets; peers without it are asked over the ordinary sync protocol. A Core with a `dataDir` keeps each root-verified export in `<dataDir>/prepared-content-v1`, by default at most 1 GiB and 8,192 entries for at most 6 hours, and reuses it after the usual authorization and source checks, also after a restart. Edges, and agents without a `dataDir`, keep the cache off unless configured. The bulk transport stays opt-in. Described in `docs/sync/warm-sync-rollout.md` | None. Allow the cache its disk space on Cores. `DKG_EXACT_BATCH_STREAM_ENABLED=0` keeps the ordinary sync path, and `preparedContentCache.enabled: false` turns the cache off |
| An Edge's snapshot job can take a public graph's chain inventory from authenticated Cores (#3391) | Opt-in on an Edge with `"DKG_Core_chain_cache": true` in the node configuration, for `POST /api/context-graph/snapshot-sync` with `sourcePolicy: "DKG_Core_chain_cache"` and an empty `trustedCorePeerIds`; the job's `GET` lists the policy in `capabilities.sourcePolicies` only on a node that has the setting, and the setting stops the start of a node outside an official deployment. A Core on an official mainnet or testnet deployment serves the cache by default over `/dkg/10.0.0/core-chain-cache-source/1` and `/dkg/10.0.0/core-chain-cache-snapshot/1`, and reads cache misses from its own chain endpoints. A Core of any official deployment of the same environment qualifies, mainnet with mainnet and testnet with testnet, and peers of such a deployment may use these two protocols and nothing else. The Core signs a fresh challenge that binds both peers, the graph and the deployments, and the Edge checks the Core's operational key and active ShardingTable membership on its own configured deployment; a peer never names an RPC endpoint or a contract. A job probes at most 16 candidates, four at a time, pins at most four, takes content from the data network's peers, checks each asset against its identity and root, and reports `chainCacheRpcUsage` when it completes. On Base mainnet, `sourcePolicy: "base-mainnet-registered-cores"` selects registered Base mainnet Cores that host the graph, over `/dkg/10.0.0/public-snapshot-source/1`. Described in `docs/sync/warm-sync-rollout.md` and `docs/sync/public-core-snapshot-recovery.md` | None on a Core; `"DKG_Core_chain_cache": false` turns the service off. On an Edge, set `"DKG_Core_chain_cache": true` to use it, once the Cores it should use run this release |
| A full-graph durable data round is bounded, and the store's background lane yields between asset writes (#3430) | Every rootless full-graph data round ends at a graph boundary it can checkpoint once it holds 131,072 rows or an estimated 64 MiB; it always holds the first asset after its resume offset whole, and past that asset it ends at 262,144 rows or 128 MiB at the latest. The next round resumes at the checkpoint with the same responder session. A round that yields after its recovery slice expired fetches the metadata phase again, so every data round runs under a complete manifest. Between two asset writes of one recovery, a round waits while other background store work is queued or running, at most as long as the previous write took and never more than 10 s. A graph whose responder session ended, after a restart, a change of peer or a gap of more than ten minutes, starts again at row 0, in bounded rounds | None |
| A node catches up only the graphs whose accepted authority changed (#3380) | An accepted RFC-64 authority change queues, after the same 3 s quiet window, a pass from every connected peer that covers only the graphs whose authority changed in that window, durable and shared memory both. Such a pass does not mark the peer fresh, record peer progress or take the on-connect cooldown, so the peer's next full pass goes ahead on its usual schedule | None |
| A receiver takes fewer lease turns for catalog heads (#3383) | When a scope's next lease turn comes, the newest delivered head of that scope runs in place of the older queued ones, within one signed lineage window of the durable head and only from a provider that delivered all of them; a head a caller awaits keeps its place. A re-pull of an announced head that no provider serves waits 5 s, then 10, 20 and so on up to 2 minutes; a repeated hint pulls only for a newer head or an untried provider, and a head whose budget ran out stays quiet for 15 minutes for the providers already tried. A lease that only replays the applied head lets leases that apply new data, and whole-graph retirements, go first; the 30 s wait limit is unchanged | None |
| The chain event lane for Knowledge Asset updates keeps its progress when its scan lease expires (#3399) | A scan that outlasts its lease keeps the memory of the events it dispatched, so a retry dispatches only what is still owed. After at least one new dispatch the lane scans the range again at its next poll without escalating its backoff; a lease that expired before any dispatch keeps the backoff. The cursor advances only after a whole range passes under one lease | None |
| A failed RFC-64 authority refresh retries itself (#3411, #3386) | A refresh pass hands each lane exactly the request it created, and a lane that was busy keeps the outcome of its own refresh. A failed refresh is retried on the refresh loop's own timer after 1 s, 5 s and 30 s, for that graph only, and a commit resets the count. A replica that holds a public graph's owner-signed seed re-establishes the graph's authority this way with no sync slot | None |
| `daemon.log` rotates by itself and keeps 72 hours within 512 MB (#3412) | Past 50 MB the live file is renamed to `daemon.log.1`, and earlier files move up one number. A rotated file is removed once its newest line is 72 hours old, or sooner, oldest first, when the live and rotated files together would pass 512 MB: the full 72 hours at the 6.5 MB an hour of the busiest Cores, and at least 48 hours up to about 9 MB an hour. The daemon checks every 10 minutes, rotations and restarts keep every line, and a restart moves an oversized log to `daemon.log.1` whole. Described in `docs/use-dkg/migrate-to-npm.md` | Remove an external `logrotate` rule for `daemon.log`: it writes the same numbered file names |
| A `resource_usage` line every 5 minutes (#3412) | One logfmt line at start and every 5 minutes, through the structured logger and so also to a configured log exporter: worker RSS, V8 heap used and heap limit, external memory, each store lane's running work against its slots with its queue depth and the operations holding it, and the sync slots in flight with the operations that hold them, for example `resource_usage rss_mb=147 heap_used_mb=38 heap_limit_mb=4144 external_mb=10 store_ack=0/4 ... sync=2/3 sync_queued=0/16`. A day of lines is under 1 MB | None |
| Refused metadata refreshes are summarized once per 10 minutes (#3412) | A curator metadata refresh that finds no free sync slot is refused at once and asked again later. These refusals are counted, and one warning per interval gives the count, the number of graphs and the last slot state, for example `Sync backpressure rejected durable:control-plane 4 time(s) in the last 600 s for 3 graph(s), each asked again later (last: ...)`; the open interval is written when the node stops. Every other refusal, and a metadata fetch that ends any other way, keeps its own line | Tooling that counted the single `Sync backpressure rejected durable:control-plane` lines should read the count in the summary |
| The supervisor logs each liveness probe and the probes behind a restart (#3395, #3394) | With the liveness watchdog on, as by default, the supervisor writes one `[supervisor] liveness probe {...}` line to `daemon.log` and its standard error for each probe, every 30 s: the transport outcome, the duration, whether it connected and got headers, the HTTP status, the count of failures in a row and the shutdown-grace state, under the worker's generation. Before it restarts a worker after five failed probes in a row it writes `[supervisor] liveness restart {...}` with up to the last eight probes. No error text, endpoints, credentials or payloads are written. Each watcher makes one restart decision and cancels its probe when it stops | None |
| Transactions carry headroom over the base fee, with a floor on Gnosis and Chiado (#3393) | Every write the node signs with EIP-1559 fees takes the higher of the chain's suggested tip and the chain's floor as `maxPriorityFeePerGas`, and three times the latest base fee plus that tip as `maxFeePerGas`. On Gnosis and Chiado the fee cap is at least 2 gwei and the tip at least 1 gwei, about 0.001 xDAI for a publish of about 1M gas; other chains have no floor. A block charges its base fee plus at most the tip, so the cap raises the balance a wallet must hold, about 0.002 xDAI per publish on Gnosis, and not what it pays. `chain.maxFeePerGasWei` still caps every fee; fees a caller chose, legacy transactions and operator transactions that the CLI signs keep their fees. Preparing a transaction takes one chain request fewer | Keep Gnosis operational wallets funded for the higher fee cap |
| A transaction that stays unmined at its wallet's next nonce is sent again with higher fees (#3393) | While the node waits for a receipt, it reads the wallet's `latest` nonce and the base fee from one endpoint every 30 s. When the transaction holds the next nonce and its fee cap is below the base fee, or when the 10-minute receipt deadline arrives, it re-signs the same nonce, calldata, gas limit and chain id with fees at least 12.5% higher, within the operator cap, polls every hash it sent and returns whichever is mined: at most 5 replacements and 2 renewals of the deadline. A transaction queued behind an earlier nonce gets its deadline renewed, and a nonce something else consumed is never replaced. Standalone writes (approvals, Random Sampling proofs, staking, identity and Context Graph writes) and synchronous publications and updates get this; a synchronous publication records a replacement as a `chain:txreplaced:tx-<hash>` breadcrumb. A queued publication takes the new fees and keeps one hash per job. A failed replacement is logged and never becomes the operation's error | Before you upgrade, replace by hand any transaction that an earlier release left unmined: the node speeds up only the transactions it is waiting for. A write queued behind such a nonce waits up to three receipt timeouts, about 30 minutes, before it fails |
| Node administrators can pause and resume the running publisher (#3354, #1858) | `POST /api/publisher/pause` closes every wallet's claim gate once the claims inside the claim transaction finish, `POST /api/publisher/resume` opens them, and `GET /api/publisher/control` shows `desiredState`, `effectiveState`, the generations and each wallet's gate. Work claimed before a pause may finish, recovery stays on, and admission keeps accepting jobs. The desired state is kept in `publisher-control.json` in the data directory and restored before startup recovery; an unreadable or invalid file keeps the publisher from starting. `DKG_PUBLISHER_START_PAUSED=1` still starts the publisher paused. A missing runtime or a failed control write answers 503, and a failed write keeps the gates closed until a restart. Agent-scoped tokens cannot call these routes. Described in `docs/use-dkg/async-publisher-wallets.md` | None |
| Failed private catalog placements back off, park and keep their history (#3352, #3178) | A finalized private publication whose catalog placement fails records the failure's kind, counts and times in the RFC-64 inventory database. The same kind of failure backs off from the repair interval, 5 s by default, up to 30 minutes, and three `policy_conflict`, `version_conflict` or `signer_mismatch` failures in a row park the placement; capacity parking keeps its own wakeups. `failures` under `rfc64Catalog.finalizedPrivatePlacementQueue` in `GET /api/status` counts failed and parked placements, by kind, with their age, and names no graph, asset or error. After correcting a parked condition a node operator sends `POST /api/rfc64/private-placement/retry-failed`, which answers 202 with `{ "requested": N }` once the retries are scheduled; agent-scoped tokens cannot call it. Described in `packages/agent/docs/finalized-private-repair-failures.md` | See the schema row above. A 202 means the retry is scheduled, not that the placement succeeded |
| A client that lost the answers to an asynchronous share can prove which job ran it (#3389, #3388) | New read-only route `GET /api/knowledge-assets/swm/share-jobs/reconcile` and SDK method `ApiClient.knowledgeAssetReconcileShare`. Given the finalized asset's exact identity (graph, name, storage lane, author, UAL, version, Merkle root and selector), it answers `outcome: "proven"` with one retained successful `jobId` and its evidence, or an unproven reason such as `absent_or_pruned`, `ambiguous`, `unsupported_legacy_evidence` or `incomplete_inventory`, with 503 for `unavailable`, and always `mutationRetryAllowed: false`. The worker stores the evidence with each successful share; jobs completed before this release carry none. The read covers at most 1,000 retained jobs, an agent token reads only its own storage lane, and anonymous callers are refused. A share whose explicit author does not match the finalized seal answers 409 `KA_SHARE_AUTHOR_MISMATCH`. Described in `docs/api/share-reconciliation.md` | Clients that matched a 500 for an author mismatch should expect 409 `KA_SHARE_AUTHOR_MISMATCH`. Do not share again because a reconcile answer is empty or unavailable |
| An interrupted asynchronous share resumes under its original job (#3396, #3434) | Before it promotes, the worker prepares the share and binds the job to it under the queue lock and the job's lease, as synchronous shares do. A share interrupted after that, by a restart or a stalled worker, is reclaimed once its lease expires, 15 minutes by default, and completes with its original seal, operation and inventory entry; a binding whose acknowledgement was lost keeps the job from running. Jobs left ambiguous by an earlier release keep their inspection policy. A graph whose saved subscription is reactivating after a worker restart finishes that activation before store discovery re-saves it, so the share's inventory handoff completes | None |
| A store read that fails before a queued publication's validation is retried in the same job (#3431, #3419) | A queued publication whose preflight read of the store fails before anything was dispatched is retried in the same job as `workspace_unavailable`. An unrecognized exception before validation ends the job with the new terminal code `validation_unknown`, and explicit payload guards keep `canonicalization_failed`. The failure record carries closed stage and cause values with fixed messages, never raw store responses or content. A node on 10.0.25 does not know the new code or the diagnostic field: it leaves such jobs out of job lists, answers an error when asked for one by id, and refuses a new Verified Memory publish of the same asset while one exists | Before going back to 10.0.25, let queued publications finish and run `dkg publisher clear failed`, which keeps the failed jobs that may still have a transaction on chain |
| A pull into working memory whose answer was lost can be checked against the exact draft (#3429, #3350) | `POST /api/knowledge-assets/<name>/wm/pull-from` takes `recoverExact: { kaUal, assertionVersion, merkleRoot }` with `onConflict` left at `reject`, and `dkg ka pull-from` takes `--recover-exact-ual`, `--recover-exact-version` and `--recover-exact-root`. Under the lifecycle lock it checks the pinned source and both draft partitions against the same seal, writes nothing, and answers `recovered: true` with `draftEvidence` (counts and roots, no private payload); otherwise 409 `WM_DRAFT_NOT_EXACT` or `WM_RECOVERY_SOURCE_UNAVAILABLE`, 400 `INVALID_PULL_RECOVERY_OPTIONS`, a retryable 503, or 500 `WM_RECOVERY_VERIFICATION_FAILED`. Every pull answer carries the source's `merkleRoot`. Described in `docs/use-dkg/wm-draft-recovery.md` | Keep the source's UAL, version and Merkle root before a pull you may need to recover |
| A read of a named working-memory draft matches the author in any letter case (#3428, #3356) | The read resolves the stored spelling of the author's EVM address first, so a checksummed, lowercase, uppercase or mixed-case author returns the same draft. Two stored spellings of one author for one name answer `KA_WM_LIFECYCLE_CORRUPT`. Writes, signatures and authorization are unchanged | None |
| Each publish and update writes one `[StorageACKAdmission]` summary (#3355, #3271) | One JSON line at info per StorageACK collection: preflight time, the queue and collector phases, peer attempts, retry backoffs and their causes, terminal candidate counts and the outcome, with no peer ids, graph ids, payloads or peer-supplied text. A queued collection is cancelled when the node begins to stop, so no collector starts during shutdown. Quorum, selection, deadlines and the default of one collector at a time are unchanged. Described in `docs/investigations/storage-ack-admission-3271.md` | None |
| A node operator can request a private Knowledge Asset from its publisher (#3353, #409) | New route `POST /api/access/request` and agent method `requestPrivateAccess({ publisherPeerId, kaUal })`, for a node-operator token only: one request per node at a time, a 30 s deadline tied to the HTTP request and to node shutdown, at most 1 MiB on the wire, 10,000 quads and 2 MiB of JSON, and 413 past a limit. The answer carries the content with `storedInGraph: false` and `verification: { kind: "peer-root-self-check", matches: true, chainAnchored: false }`: it is checked against the root the same peer sent, nothing is written to a graph and nothing is queued for a retry. The publisher applies its own access policy. Described in `docs/adr/0008-manual-private-access.md` | None |
| Memory search shares its result limit across the requested layers (#3336, #2656) | `POST /api/memory/search` selects results in rounds over the requested layers, in request order, so Shared and Verified Memory matches appear beside a full working-memory layer. Each result names its `memoryLayer`, `resultCount` is the number of results returned, and `unavailableLayers` lists a shared-memory layer the read gate refused, for example `{ "layer": "swm", "reason": "read-authority" }`. A node operator's search runs at most four guarded text reads at a time, and a client disconnect cancels the reads. Described in `docs/use-dkg/memory-search.md` | Read `resultCount` as the number of results returned |
| A query can include shared-memory metadata across a graph's registered sub-graphs (#3339, #1056) | `includeSharedMemoryMeta: true`, with `includeContextGraphPartitions: true` and no `view`, extends `GRAPH ?g` to the shared-memory metadata partitions of the root and of the registered sub-graphs, never to child Context Graphs, unregistered sub-graphs, private graphs or staging partitions, under the usual shared-memory read admission. `/api/query`, the CLI API client and the MCP `dkg_query` tool accept it, and the node UI's attribution and Verified Memory anchors use it. The default scope is unchanged. Described in `packages/query/README.md` | None |
| A write preflight that cannot validate its graph names the failed read (#3343, #3289) | A 503 `CONTEXT_GRAPH_VALIDATION_UNAVAILABLE` carries an `x-dkg-operation-id` header, and the daemon logs one diagnostic per such answer under the same id, with the site and kind of the read that failed and whether the chain rescue was unavailable, denied or timed out, at most nine entries and no private details. Status, code and body are unchanged | None |
| The node UI recovers from loading failures and labels public subscriptions (#3345, #3346) | A failed Context Graph list or agent identity read shows an error with Retry on the dashboard, the sidebar and the Memory Stack, and keeps the graphs already loaded; an unknown count shows apart from a confirmed empty list, and identity reads end after 10 s. A public graph the node subscribes to shows "Public subscriber", and one browsed without a subscription "Public viewer", apart from agent membership | None |
| `dkg mcp setup` inside WSL registers Windows MCP clients with a WSL launcher (#3348, #433) | A Windows client's entry runs the absolute Windows `wsl.exe`, pinned to the current distribution and Linux user, which starts the same Node and CLI with the resolved `DKG_HOME`. Configured per-server environment values cross into WSL through `WSLENV`, and token values stay out of the arguments. Native clients keep the direct Node command. A later setup replaces an entry with a Linux path or without the forwarding | Run `dkg mcp setup` again inside WSL to replace a Windows client's entry that points at a Linux path |
| The MCP server bounds each tool result to 8 MiB (#3424) | A tool result whose serialized form, escaping and framing included, would pass 8 MiB, below the MCP client's default 10 MiB receive buffer, is answered with a short error that asks the caller to narrow or page the query, or to read a large artifact through the daemon's HTTP API. The session stays connected for retries and later calls, local LLM sessions included. The MCP SDK resolves to 1.32.2, hono to 4.13.13, `@hono/node-server` to 1.19.17 and `proxy-addr` to 2.0.8 | Page large queries, and read large artifacts over the HTTP API |
| The default worker store saves and reopens snapshots larger than 512 MiB (#3335, #3291) | The persistent Oxigraph worker writes its N-Quads snapshot in chunks and reads it back in chunks through one parser, so a snapshot larger than one JavaScript string is saved and reopened. The file format and the atomic write are unchanged, and a read error stays apart from malformed RDF, so it never quarantines a valid snapshot. The store keeps the dataset in memory and writes the whole snapshot each time | None. Large and growing graphs belong on `store.backend: oxigraph-server` or Blazegraph |
| A catalog head is committed once its data is durable (#3338, #3284) | RFC-64 native activation waits for the store's durability barrier after the precommit writes and before it commits the applied head, for genesis, successor and replay paths, and a failed flush rolls back with its cause. On the embedded store each catalog application includes a snapshot write; HTTP stores keep their write acknowledgement | None |
| A member keeps only the newest private roster generation (#3342, #3245) | Durable sync removes older valid roster generations of a private graph from the graph's own root metadata with one server-side update; a stale page cannot remove a newer one, and malformed values stay, so the reader fails closed. A store without server-side UPDATE keeps every generation | None |
| A clean source build updated from git reports its plain commit (#3340, #3169) | The git updater's quarantine folder, `.dkg-stale-workspace-dependencies/`, does not count toward the build identity. Untracked user files and tracked source changes still mark a source build dirty, so the `commit` field in `GET /api/status` can still end in `-dirty`; npm build identities are unchanged | None |
| Creating and registering a context graph wait out a momentarily full store queue (#3497) | When the store refuses a step before it started because its queue is full (`STORE_SCHEDULER_BUSY`, `queue_full`), `POST /api/context-graph/create` repeats its existence check, and a registration repeats its status read, its status writes and the on-chain id binding written after a mined or reconciled registration: first after 250 ms, then with doubling waits of up to 2 s, within 15 s. Each repeat is logged. The create's declaration write is not repeated, so a refused declaration still ends the request; other errors, an abort and a refusal after the budget propagate unchanged | None |
| Managed Oxigraph serves SELECT results as TSV, decoded as they stream (#3473) | A SELECT on the managed Oxigraph store asks for TSV and decodes it row by row from the response body, under the same byte limits and with UTF-8, row-shape, RDF-term and datatype checks; a cancelled query stops the decoding. ASK queries, generic SPARQL endpoints and responses that identify themselves as JSON keep JSON decoding. The public `SelectResult` is unchanged, and both literal quote styles give the existing canonical values | None |
| The node UI dashboard counts the store once every 5 minutes (#3474) | The dashboard's five store counts come from one exact query, kept for 5 minutes and refreshed at background priority, in place of five full-store counts every 30 s; between refreshes a light health query confirms the store before the counts are reused. A failed health check or refresh records the five store counts as unknown and tries again after 30 s, and the Context Graph count stays independent | None |
| The testnet defaults list a different second fallback chain endpoint (#3385) | In `network/testnet.json`, `chain.rpcUrls` and `walletRpcUrls` list a public, keyless endpoint that serves block-pinned reads as their second fallback; the primary stays first. The mainnet defaults are unchanged | None, unless the node's configuration lists its own chain endpoints |
| An opt-in trace of sync slot admissions (#3279) | With `DKG_SYNC_ADMISSION_TRACE` naming a file, the agent writes a line for each start and release of an admission to the global sync slots, with an opaque id, the label, the slot (`general`, `shared-memory` or `control-plane`), the general pool's policy and the time, and a `holding` line once a second while an admission holds a slot. Without the variable nothing is written | None |

### Security

- **Outbound HTTP refuses Brotli-encoded responses** (#3449), as defence in
  depth for CVE-2026-111497 in the Brotli decoder that Node.js bundles: a
  request does not offer `br`, and a response encoded with it fails before
  anything decodes it. Operators should still upgrade Node.js to 22.23.4,
  24.22.1, 26.12.1 or later and restart the node (see
  `docs/use-dkg/updates-and-rollback.md`). `GET /api/status` reports the
  Node.js release the daemon runs on as `runtime.nodeVersion` to a
  node-operator token, and `dkg status` prints it.
- **A node warns while Node.js lacks the 2026-10-21 security fixes**
  (#3422): `dkg start`, daemon start and auto-update slot activation log a
  `WARNING` when Node.js predates the security release for its line
  (22.23.4, 24.22.1, 26.12.1) or is on an end-of-life line, and the node
  still starts. `dkg doctor` reports the same thing as the `node-security`
  warning, which sets exit code 1 and can be skipped with
  `doctor.skipChecks`. The README and quickstart recommend the patched
  releases.
- **Dependency updates** (#3424): the MCP SDK resolves to 1.32.2, hono to
  4.13.13, `@hono/node-server` to 1.19.17 and `proxy-addr` to 2.0.8, each
  with upstream security fixes.

### Fixed

- **`dkg rollback` takes a node on this release back to 10.0.25 with its
  data** (#3484): it lowers the RFC-64 inventory database from schema 6 or
  restores the copy kept before the migration, and otherwise refuses and
  changes nothing; see the upgrade table and
  `docs/use-dkg/updates-and-rollback.md`. The released 10.0.25 opened the
  databases the rollback lowered, among them copies of five node databases
  that this release had migrated, with their rows, and opened a restored
  copy too.
- **A member's first subscribe to an unregistered public graph reaches an
  author behind the first peer window** (#3467): see the upgrade table. On
  three fresh mainnet Edges, with the graph's owner sorting last among the
  member's connected peers, 6 of 6 first subscribes went through, in 6 to
  7 s each.
- **A Core lists the agents of Cores that start after it** (#3475): it
  pulls a peer's `agents` graph again until the peer's own profile is
  there, so an Edge's phonebook lookup through the Cores resolves every
  member of a private graph; see the upgrade table. On fresh devnets every
  Core held each later Core's profile about 2 s after that Core started,
  and the peer-list check of `v10-rc-validation` and the first private
  share of `rfc38-curator-offline-midbatch` passed in two of two runs.
- **An oversized MCP tool result leaves the session connected** (#3424):
  the server answers it with a short error; see the upgrade table.
- **Graph visualization keeps named SELECT bindings and empty literals**
  (#3489): an Oxigraph SELECT such as `SELECT ?s ?name` keeps both
  bindings, and a remote CONSTRUCT keeps plain, typed and language-tagged
  empty string literals.
- **The local LLM runtime keeps conversation history within its budget**
  (#3477): the omission marker shrinks to fit a small budget, so the
  rendered history never passes it.
- **Creating and registering a context graph wait out a momentarily full
  store queue** (#3497): see the upgrade table. On a public testnet, the
  concurrency scenario, whose set-up had once met a full queue, passed on
  its first attempt.
- **An approved member of a relay-only curator's graph writes as soon as
  its member list arrives** (#3436, #3421): until then its writes are
  refused as retryable, a repeated join request sends nothing, and the
  graph listing shows `joinState: "approved-metadata-pending"`; see the
  upgrade table. In an end-to-end test of two agents over libp2p, in which
  the member's metadata fetches from the curator failed for a while, the
  member's share was refused as retryable, a repeated join reached nothing
  on the curator, and the same share reached the curator once the member
  list arrived.
- **Subscribers take a graph's member list only from its curator** (#3439,
  #3421).
- **A member's write reaches the other members of a relay-only curated
  graph** (#3435, #3438, #3421): the curator sends its change notice again
  to the followers it did not reach, a member keeps pulling a graph it
  belongs to and connects to the owner for it, a catch-up always asks the
  owner, and a member's share goes to the graph's other connected members;
  see the upgrade table. In an end-to-end test with three agents behind a
  relay and a graph registered with a curated publish policy, a member's
  write into a sub-graph reached the other member about 5 s after the
  owner stored it, while the owner's notice to that member failed on all
  three attempts.
- **A shared-memory pull fetches its data phase only when the graph needs
  it** (#3438): shares of Knowledge Assets arrive in the snapshot phase, so
  a round asks for the data phase only when the fetched metadata names a
  legacy root or a graph-backed snapshot, or cannot tell, and reaches the
  snapshot phase that delivers the shares.
- **Requests to a relay-only peer run on the relay circuit already open to
  it** (#3379, #3444, #3445): see the upgrade table. In a test on real
  nodes with a target whose only direct address was a private one, a slow
  request crossed the circuit with no dial and the circuit stayed open,
  and in an end-to-end test an approved member of a relay-only curator
  that announces private addresses received the curator's metadata, wrote
  into the graph and synced pages without dialing the curator.
- **Relays keep a refreshed reservation until it expires, and connections
  outlast an event-loop stall of 15 s** (#3437): see the upgrade table. In
  a time-scaled test on the real relay store, a twice-refreshed
  reservation stayed until one lifetime after its last refresh, and a ping
  answered 6 s late left its connection and an active bulk stream intact.
- **A large graph syncs in bounded memory** (#3430): every full-graph
  durable data round is bounded, a round that yields fetches its manifest
  again, and the store's background lane serves other work between asset
  writes; see the upgrade table. Over a synthetic snapshot of 565 graphs
  and 6.4 million rows, a round stopped at the first graph it could
  checkpoint past its soft budget, and an asset of 300,000 rows was held
  whole, with the next round continuing after it.
- **An authority change catches up only the graphs it changed** (#3380):
  see the upgrade table. In a test with two in-process nodes, the catch-up
  after an acceptance delivered the changed graph's data, asked for that
  graph only and left the peer's freshness alone.
- **A receiver applies the newest catalog head of a scope in one lease
  turn** (#3383): see the upgrade table. With six heads of one scope
  delivered while the first waited for its turn, the receiver took two
  lease turns, for the first head and the newest.
- **The chain event lane for Knowledge Asset updates advances through a
  burst of updates on a busy store** (#3399): each event is dispatched
  once, and a scan that outlasts its lease keeps its progress; see the
  upgrade table. In a test in which every dispatch outlasted one index
  revision, the range finished after one poll per event.
- **A replica keeps a public graph's authority through overlapping refresh
  passes** (#3411, #3386): a pass hands each lane exactly the request it
  made, and a failed refresh retries itself after 1, 5 and 30 s, with no
  sync slot needed. On a local devnet the member-sharing suite's case of a
  member whose general sync slot is busy with another graph passed in 5 of
  5 runs.
- **An interrupted asynchronous share resumes under its original job**
  (#3396, #3434): see the upgrade table. In runs on a public testnet,
  three interrupted jobs recovered on their second attempt with unchanged
  bindings, and after a watchdog restart with a share and a publication in
  flight the node reactivated the graph and completed both under their
  original ids.
- **A transaction stays includable through a base-fee spike** (#3393):
  see the upgrade table. In tests that replay a Gnosis base-fee spike to
  36M wei, transactions price at a 2 gwei fee cap and a 1 gwei tip, and a
  pending transaction under the spike is re-signed above it with the same
  nonce, calldata and gas limit.
- **A store read that fails before a queued publication's validation is
  retried in the same job** (#3431, #3419): see the upgrade table. On a
  public testnet an update whose preflight met a refused store connection
  completed in the same job.
- **A read of a named working-memory draft matches the author in any
  letter case** (#3428, #3356): on managed Oxigraph and Blazegraph, a
  checksummed, lowercase, uppercase or mixed-case author returned the same
  complete draft, also after a shared-memory pull and a restart.
- **A pull into working memory whose answer was lost can be verified
  against the exact draft** (#3429, #3350): the check writes nothing; see
  the upgrade table.
- **A catalog head is committed once its data is durable** (#3338, #3284):
  in tests that killed the node before the flush, before the head's commit
  and right after it, every restart recovered the exact catalog with all
  of its shared-memory, seal and Verified Memory triples.
- **Failed private catalog placements back off, park and keep their
  history across a restart** (#3352, #3178): see the upgrade table.
- **A StorageACK collection ends with the node** (#3355, #3271): a queued
  collection is cancelled when the node begins to stop, so no collector
  starts during shutdown, and each publish and update reports its phases;
  see the upgrade table.
- **The default worker store saves and reopens snapshots larger than
  512 MiB** (#3335, #3291): a snapshot of 558 MB was saved, survived a
  SIGKILL and reopened with all 9,001 of its test values intact.
- **Paged durable metadata sync from Blazegraph carries the active
  members' delegations** (#3334, #3186), as the snapshot lane and Oxigraph
  do.
- **A member keeps only the newest private roster generation** (#3342,
  #3245): see the upgrade table. On Blazegraph, 200 historical generations
  were compacted in one update.
- **A subscribe-time readiness proof of an empty private graph stops when
  the node stops** (#3349, #3109), as the join-metadata settlement does,
  and a late proof cannot commit readiness after it.
- **A clean source build updated from git reports its plain commit**
  (#3340, #3169): the git updater's quarantine folder does not count
  toward the build identity. Untracked user files and tracked source
  changes still mark source builds dirty, so the `commit` field in
  `GET /api/status` can still end in `-dirty`; npm build identities are
  unchanged.
- **Memory search shares its result limit across the requested layers**
  (#3336, #2656): see the upgrade table.
- **The node UI attributes shared memory across a graph's registered
  sub-graphs** (#3339, #1056): a graph with five authors over its root and
  four sub-graphs lists all five, and child Context Graphs stay out.
- **The node UI keeps what it loaded and offers Retry when a list or
  identity read fails** (#3345, #1135): see the upgrade table.
- **The node UI shows a public subscription as such** (#3346, #866):
  "Public subscriber" for a public graph the node subscribes to and
  "Public viewer" for one browsed without a subscription; curator and
  participant roles come first.
- **Windows MCP clients set up from WSL start the node's MCP server**
  (#3348, #433): see the upgrade table. In CI on Windows, a client
  launched the registered `wsl.exe` command and reached the node's MCP
  server inside WSL, which received the client's configured project.
- **A write preflight that cannot validate its graph names what failed**
  (#3343, #3289): see the upgrade table.
- **The supervisor keeps the probes behind a worker restart** (#3395,
  #3394): see the upgrade table.
- **The testnet defaults list fallback chain endpoints that serve
  block-pinned reads** (#3385).

### Changed

- **The libp2p family is pinned to exact versions** (#3440): libp2p 3.5.1,
  circuit-relay-v2 4.2.17, yamux 8.0.7 and gossipsub 16.1.1 among them,
  the workspace patches on libp2p and yamux are gone, and `pnpm lint`
  keeps the pins and the lockfile in step. An npm resolution of the CLI
  places all 34 family packages at the lockfile's versions, both in the
  hoisted layout of a Core's release slot and in the nested layout of
  `npm install -g`; see the upgrade table.
- **Edges with public relays announce only public and relay addresses**
  (#3444): see the upgrade table.
- **The connection monitor runs on libp2p's own options** (#3437): a ping
  every 30 s, 20 to 25 s to answer, a protocol of its own, and peer health
  read from the monitor's round trip; see the upgrade table.
- **Cores serve the exact-asset stream and keep prepared content by
  default** (#3391): see the upgrade table and
  `docs/sync/warm-sync-rollout.md`.
- **Fees carry headroom over the base fee** (#3393): three times the
  latest base fee plus the tip, with a floor on Gnosis and Chiado; see the
  upgrade table.
- **`daemon.log` rotates by itself** (#3412): numbered files, 72 hours
  within 512 MB; `docs/use-dkg/migrate-to-npm.md` describes the built-in
  rotation.
- **Refused metadata refreshes are summarized** (#3412): one warning per
  10 minutes with the count, the graphs and the last slot state; see the
  upgrade table.
- **Managed Oxigraph SELECT results stream as TSV** (#3473): the node
  decodes each row as it arrives, in place of building the whole JSON
  answer first; see the upgrade table.
- **The node UI dashboard counts the store once every 5 minutes** (#3474):
  one exact count query with a light health check in between; see the
  upgrade table.
- **The documentation matches the code on curated-graph custody, shares
  and events** (#3384): `docs/use-dkg/host-mode-manual-subscribe.md`,
  `docs/ARCHITECTURE.md` and the node skill say that with the default
  configuration only a curated graph's curator and members, Cores that
  joined as members included, hold its data; that a share is atomic and
  refuses an `entities` array with `KA_ATOMIC_SHARE_REQUIRED`; which
  server-sent events the daemon writes; and that `sharedMemoryTtlMs`
  defaults to 30 days.
- **The release branch carries the refreshed builder and agent
  documentation** (#3495): the documentation site refresh with its
  contract checks and the overview image, which `main` has had since
  10.0.25.
- **Test and CI plumbing** (#3279, #3398, #3403, #3404, #3337, #3476,
  #3479, #3498, #3292, #3496): the member-sharing devnet suite judges its
  busy-slot case on member 2's own admission trace, follows a large
  transfer across the admissions that continue it, makes up to three
  attempts with its large graphs on a fourth temporary node, and cleans up
  starts that a stopped run interrupted, and its expected failure for
  #3264 is retired, since a member of the registered graph holds its
  definition; a devnet suite, run on its own, covers the promotion flow of
  a curated registered graph; the chain's stuck-transaction timeout test
  runs on fake timers; the RFC-64 crash
  campaign and the publisher pause and resume restart campaign run in
  required CI; a real-daemon test checks that vector search keeps agents
  apart; agent shards take their deadlines from the test inventory; the
  scheduled nightly CI profile can be dispatched at a candidate commit,
  and the CI gate requires evidence that its browser scenarios and
  campaigns ran; and an evaluation of uncached Blazegraph graph-prefix
  queries is recorded, with no production change, in
  `packages/storage/docs/blazegraph-graph-prefix-evaluation.md`.
- **Releases are certified through real npm installs** (#3468): a release
  prepares one immutable set of the 22 public packages, installs those
  exact tarballs with npm, locally and globally, against a local chain,
  checks the installed CLI, the daemon's identity, an RDF read-back and a
  graceful restart on the default store, and publishes and promotes only
  the certified set; see `RELEASE_PROCESS.md`.
  `@origintrail-official/dkg-chain` lists the private contracts workspace
  as a development dependency only.
- **Stronger tests** (#3469, #3470, #3471, #3472, #3478, #3480, #3481,
  #3482, #3483, #3487, #3488, #3492): a failed assertion fails its test,
  also inside an exception handler, and new cases cover the ElizaOS, Prime
  Agent and Hermes adapters' lifecycles and recovery, HTTP byte limits and
  cancellation, RDF and SPARQL lexical
  boundaries, store reopen durability, query policy and graph isolation,
  the loopback CORS allowlist, MCP manifest installation and HTTP failure
  boundaries, and proof-worker recovery. Only tests change.

### Added

- **An authenticated Core chain cache for Edges** (#3391):
  `DKG_Core_chain_cache` in the node configuration, the snapshot job's
  `sourcePolicy` values `"DKG_Core_chain_cache"` and
  `"base-mainnet-registered-cores"`, `capabilities.sourcePolicies` and
  `chainCacheRpcUsage`, and the protocols
  `/dkg/10.0.0/core-chain-cache-source/1`,
  `/dkg/10.0.0/core-chain-cache-snapshot/1` and
  `/dkg/10.0.0/public-snapshot-source/1`; see the upgrade table and
  `docs/sync/warm-sync-rollout.md`.
- **`lanAddressesEnabled`** (#3444), with `DKG_LAN_ADDRESSES_ENABLED`, for
  Edges whose nodes reach each other over a LAN or VPN.
- **A `resource_usage` line** (#3412), at start and every 5 minutes.
- **Live publisher control** (#3354): `POST /api/publisher/pause`,
  `POST /api/publisher/resume` and `GET /api/publisher/control` for node
  administrators, with the desired state in `publisher-control.json`.
- **Share reconciliation** (#3389):
  `GET /api/knowledge-assets/swm/share-jobs/reconcile`,
  `ApiClient.knowledgeAssetReconcileShare` and 409
  `KA_SHARE_AUTHOR_MISMATCH`; see `docs/api/share-reconciliation.md`.
- **Exact recovery of a working-memory draft** (#3429): `recoverExact` on
  `wm/pull-from` and the `--recover-exact-*` options of `dkg ka pull-from`;
  see `docs/use-dkg/wm-draft-recovery.md`.
- **Private placement failure status and retry** (#3352): `failures` under
  `rfc64Catalog.finalizedPrivatePlacementQueue` in `GET /api/status` and
  `POST /api/rfc64/private-placement/retry-failed`; see
  `packages/agent/docs/finalized-private-repair-failures.md`.
- **A private access request for node operators** (#3353):
  `POST /api/access/request` and `requestPrivateAccess`; see
  `docs/adr/0008-manual-private-access.md`.
- **The join state of an approved member** (#3436): `joinState` on
  `request-join` answers and graph listings, `reRequest` and
  `dkg context-graph request-join --re-request`, and the retryable reason
  `approved-member-metadata-pending`.
- **Shared-memory metadata across registered sub-graphs** (#3339): the
  query option `includeSharedMemoryMeta` on `/api/query`, the CLI API
  client and the MCP `dkg_query` tool.
- **Memory search fields** (#3336): `memoryLayer` on each result and
  `unavailableLayers`; see `docs/use-dkg/memory-search.md`.
- **Diagnostics** (#3355, #3343, #3395, #3279): the `[StorageACKAdmission]`
  summary, the `x-dkg-operation-id` header on a write preflight's 503, the
  `[supervisor] liveness probe` and `liveness restart` lines, and an
  opt-in trace of sync slot admissions under `DKG_SYNC_ADMISSION_TRACE`.
- **The connection monitor's ping protocol** (#3437):
  `/dkg-liveness/ping/1.0.0`.
- **The daemon's Node.js release in its status** (#3449):
  `runtime.nodeVersion` in `GET /api/status` and the `Runtime:` line of
  `dkg status`.
- **Store readiness for a rollback** (#3484):
  `dkg rollback --stores-for <version>` readies a stopped node's stores for
  a version installed by hand, and a schema migration of the RFC-64
  inventory database keeps a pre-migration copy of it.
- **The `node-security` check of `dkg doctor`** (#3422).

## [10.0.25] - 2026-10-19

A patch for shared memory between the members of a public Context Graph,
after a community report on 10.0.24 (#3251) and to finish #3198. A
member's write into a public graph reached the graph's owner, but another
member with no connection to the writer got it only at its next sync with
the owner, minutes later or not at all. The owner of a public graph now
tells the graph's followers when it applies a share from another peer, and
they pull it at once. A member registers a sub-graph that reaches it by
sync, shared-memory pulls have a sync slot of their own, and an Edge pulls
a public graph it is using about once a minute, also when the periodic
sync reconciler is switched off, in that reserved slot only. A subscription left
unsynced by a lossy first round, or restored unsynced after a restart, is
caught up again. A share that meets the legacy shared-memory fence waits
for the fence to drop, for up to 60 seconds, where it was refused and
retried a minute or more later.

A member that reaches the owner of a registered public graph only through a
relay now gets the graph's definition, where its writes were refused. A
subscription to a registered public graph whose first catch-up ran before
the node accepted the graph's authority is caught up again, where it
stayed unsynced until a restart. A node that already holds the graph's
data is marked synced once a catch-up finds nothing missing (#3304). An
author's catalog no longer stops updating after a curator publishes one of
the author's shared assets, and a node that is stalled this way recovers
when it runs this release. A node that verifies a private graph registered
on chain reports a typed reason when the graph is past its scan limit, and
the operator guide lists the catalog limits.

Two warnings that read as failures are gone. The owner of a new graph no
longer logs that it is denied its own graph's shared memory while the
graph's authority is being accepted, and the catalog replay after a
connection warns only when this node may lack heads that its peers hold.

This release also carries the sync and query stack (#3121, #3298, #3299).
A bounded local SELECT route answers within a deadline of at most 2 s and
says whether the read was denied, ran out of time or had more rows than the
caller allows, where `/api/query` answers an empty result in each of these
cases. A node can index the entities of a Context Graph with a local
embedding model and find them by description. An operator can recover a
public graph registered on chain from a bounded snapshot of its chain
state, served by a Core or read by the node itself, over the exact-asset
stream; a Core can keep the verified asset bodies it served across a
restart; and an opt-in bulk transport moves a public graph in chunks of up
to 100 MB with grouped store commits. A scoped query of an explicitly named
graph no longer waits behind catalog scans it does not need. Queued
publications hold their locks for less of their work and recover sooner
(#3253, #3309), and the node UI pages assertions and renders graphs without
the stale, duplicated or missing rows it could show (#3236).

Seven fixes since the section was first written, for the members of
public graphs registered on chain. A curator metadata refresh takes a reserved
sync slot, so a node with one sync slot still gets a graph's definition and
a private graph's member list (#3302). A member that reaches such a graph
only through Cores takes the graph's definition from the chain (#3303), and
a Core keeps and serves the owner's definition of the graphs it hosts
(#3311). A catch-up that finds nothing missing marks the graph synced
(#3304). Every shared-memory pull admits the sub-graphs it is served
(#3305). A member writes into a sub-graph that the graph's owner registered
(#3306). A share carries its author's seal, so the curator can publish a
member's asset (#3307). A node that receives a shared-memory write from a
member its local member list does not hold yet refreshes the list before
it rejects the write, and an authority it cannot read makes the rejection
retryable, where the write was dropped (#3312).

Three more fixes. A public snapshot job waits out a busy sync slot and
resumes from what the node already holds, where it failed at the first
refused batch (#3318). A query without a Context Graph leaves out the
graphs that a core-cache job marked and keeps working, where every such
query on the node was refused (#3319). A restarted owner's first write
into its graph waits for the graph's catch-up, up to 30 s, where it was
refused and went through on a retry 13 to 23 s later (#3320).

Six fixes from end-to-end runs in which the members of a graph reach each
other only through Cores. A Core that hosts a public graph keeps its
members' shares into named sub-graphs and serves them to pulls, and a
member's share goes to the graph's owner itself, through a relay when the
two are not connected, so the owner holds the author's seal and can publish
the member's asset (#3327). A member of a registered public graph that a
first catch-up left unproven is caught up again, and a member that kept a
Core's manifest naming a snapshot the Core no longer serves reads the
manifest again, where it stayed unsynced for about ten minutes or longer
(#3328). A node with a manual RFC-64 peer table uses it only for the
private graphs it was configured for, where it denied the members of every
other private graph, whose root writes then never reached it (#3333). On
an Edge, a member's share into a public graph that has no Core among its
recipients, for example right after the graph is created, also goes to up
to four connected Cores, where it could go to nobody with nothing logged. A
share that reached no peer is logged, and a share that reached no peer or
not the graph's owner is sent again for up to 30 minutes (#3368). A Core
that applies a member's share into a named sub-graph of a public graph
passes the member's signed share, unchanged, to the owner's node it is
connected to, so the owner holds the author's seal also when the member
cannot find the owner (#3371). Right after an owner creates a registered
public graph, a Core that starts hosting it asks the owner's node for the
graph's definition at once, once the owner's signed offer names that node,
where a relay-only member's first write into the owner's sub-graph was
refused for minutes (#3375).

Five changes to the recovery of shares, and one to the recovery of
publications. A synchronous share that has committed to shared memory and
then meets a transient failure is no longer left without an owner: the node
persists a recovery job before it promotes, the job resumes the original
operation after the failure or a restart, and the error answer names the
job (#3300). Where the node can author the graph's catalog, the share
succeeds only after its signed inventory entry is written; where the
graph's catalog authority is not accepted on the node yet, for example just
after the graph is created or registered or just after a restart, the share
completes and its inventory entry is written in the background, as in
10.0.24 (#3360). A share admitted while the node could author the graph's
catalog, whose authoring lane has closed by the time it hands its inventory
entry over, is answered as shared, with the pending catalog handoff named
in the answer, and its recovery job writes the entry (#3363). A pull of a
shared asset back into working memory that was interrupted while it
cleared the shared seal recovers from the seal's archive, where every later
pull of that asset was refused (#3341). An asynchronous share waits at most
10 s for its admission to the queue and says whether a job was admitted,
was not, or may have been, where under store pressure a caller could give
up while its job was still being admitted (#3358). The queue's recovery
repairs a confirmed publication whose descriptor an interrupted lifecycle
write removed, where it finalized the job without the descriptor and the
asset's lookups answered 404. For such an asset whose job was already
cleared, a node administrator can verify and repair the descriptor through
a route that defaults to a dry run and sends no transaction (#3365).

**No smart-contract, ABI or deployment registry changes.** Four new
protocols and one changed message. The owner of a public graph sends a
change notice, `/dkg/10.0.1/swm-change-notice`, to the graph's followers
when it applies a share from another peer (#3256). A node on an earlier
version does not take that stream, and the owner goes on. For the root of a
public graph that is not registered on chain the owner forwards the
member's catalog head over the existing announcement protocol instead,
which a node on 10.0.24 already accepts. A Core passes a member's signed
share into a named sub-graph of a public graph to the graph's owner over
`/dkg/10.0.1/swm-update-relayed` (#3371). A Core on an earlier version does
not forward, and an owner on an earlier version refuses the stream, which
the Core does not retry. A Core registers
`/dkg/10.0.0/public-graph-snapshot/1` and answers it, for the public graphs
it hosts or follows, with a bounded snapshot of the graph's chain state;
only the snapshot job of this release asks for one (#3140). The bulk
transport `/dkg/experimental/bulk-graph/1.0.0` is registered and used only
on nodes started with `DKG_PUBLIC_SNAPSHOT_BULK=1` (#3199). The share
message gains two optional fields, the asset's name and its author's seal;
a node on an earlier version ignores them, and a share from such a node
carries none (#3307). The wire format of the exact-asset stream and of the
sync, query and catalog messages is unchanged. A node on this release
records, for each verified asset that a sync imports into a named
sub-graph, which sub-graph it was authenticated for; it never takes that
record from a peer, and a sync page that carries one from a peer counts it
among the dropped control rows. Two nodes on this release therefore log the
existing warning
`Dropped <n> unverified durable sync control metadata triple(s)` for each
other's pages during ordinary sync; nothing is wrong when they do (#3298).

### Upgrading from 10.0.24

| Change | Impact | Action |
| --- | --- | --- |
| The owner of a public Context Graph tells the graph's followers when it applies a share from another peer (#3256) | New protocol `/dkg/10.0.1/swm-change-notice`. A notice is one canonical JSON object of at most 2 KiB that names the graph, the scope (the root or a sub-graph) and the share's operation id for logs, and carries no data. The owner sends it to every follower of the graph except the peer the share came from, at most once a second per graph and scope, one attempt per follower with no retry. For a share into the root of a graph that is not registered on chain it forwards the member's catalog head announcement instead. A follower that gets a notice from the graph's owner, or from a peer that asked it for the graph's shared memory, pulls the graph's shared memory from the sender at once: at most one pull per graph and scope at a time, at most 64 at once, at most 60 notices per peer a minute. The owner also counts the source of each share it applies among the graph's followers. A node on an earlier version refuses the notice stream, and the owner goes on | Upgrade the members of public graphs to receive the notices. A member on an earlier version still gets the write with its next sync |
| A shared-memory pull takes a reserved sync slot when no general slot is free (#3258) | One reserved slot that durable and changelog transfers never take. A pull that finds no slot waits in a queue of its own, 16 long, for up to 60 s, where it was refused at once. The limits for large transfers are unchanged. The published `sync-global` capacity counts the reserve: one more running, 16 more queued | None. `DKG_SYNC_SHARED_MEMORY_RESERVED_INFLIGHT=0` restores the earlier behaviour |
| An Edge pulls a public graph it is using about once a minute (#3258) | A public, always-on graph is in use on an Edge for 30 minutes after a subscribe call, a local share, a received shared-memory write, or a pull that stored new data. While it is in use, the node pulls it every 60 s from one connected peer: the graph's owner when it is connected, otherwise the connected peers in turn. For a graph that is not registered on chain it also replays the graph's catalog from the connected peers. At most 8 pulls each 30 s tick and 256 graphs tracked. It does not run on Cores, or when the reconciler, sync-on-connect or durable sync is switched off | None. `DKG_RECENT_SHARED_MEMORY_PULL_ENABLED=0` turns it off |
| The once-a-minute pull runs without the periodic sync reconciler, in the reserved slot only (#3288) | It started only when the periodic reconciler was on, so a node with `syncReconcilerEnabled: false` never pulled. It still needs sync on connect, durable sync and shared memory on connect. It now takes only the reserved shared-memory slot and waits in the shared-memory queue while that slot is busy, so it never holds a general sync slot. With `DKG_SYNC_SHARED_MEMORY_RESERVED_INFLIGHT=0` it is admitted like any other shared-memory pull. | None. `DKG_RECENT_SHARED_MEMORY_PULL_ENABLED=0` turns it off |
| A sub-graph whose shared memory arrives by sync is registered (#3248) | A node that stores rows of a named sub-graph through the public sync lane registers the sub-graph as a live share does, once per sub-graph and sync session, and logs `Auto-registered sub-graph ... from SWM sync`. Reads over the graph's partitions then include it, writes into it are accepted, and the node serves it to peers. A node that already holds such rows gets the registration with its next sync round | None |
| A subscription left unsynced is caught up again (#3249) | For a public graph that is not registered on chain, a subscribe job that ends with the graph still unsynced is run again after 15 s, 30 s, 1, 2, 4, 8, 16 and 30 minutes, at most eight times; a newer subscribe call starts a sequence of its own. A saved subscription that comes back active and unsynced after a restart, or once its authority recovers, gets the same job, and a saved row that the startup readiness migration skipped while it was dormant is migrated first | None |
| A registered public graph whose catch-up ran before its authority was accepted is caught up again (#3287) | Such a member held the graph's writes but stayed `synced: false` until it restarted. The repeat of #3249 (15 s, 30 s, 1, 2, 4, 8, 16 and 30 minutes, at most eight times) now also takes a registered public graph while its last attempt found the graph's shared-memory lane not yet active, on subscribe and after a restart. A repeat whose peers serve only what the node already holds proves the graph synced (#3304). | None |
| A share that meets the legacy shared-memory fence waits for the fence to drop (#3250) | Up to 60 s, where it waited 2 s, was refused, and was retried 48 to 72 s later and then at growing intervals. A fence that has been up for 60 s without a break is not waited for, at most 16 promotes wait the full time, and every wait ends when the node begins to stop. A wait of more than 5 s is logged at info, for example `A promote of <ual> waited <n> ms for the RFC-64 legacy SWM fence raised by receiver-lease on the graph of <graph>`, and a wait that stopped is logged at warn. A synchronous share can take up to 60 s longer, and it holds its request meanwhile | None. Clients in this repository send shares with a 240 s timeout; other clients should allow 60 s more than before |
| A gossip subscription that waits for the graph's RFC-64 authority is logged at info (#3246) | `SWM gossip subscription denied for "<graph>": local node is not authorized` and `SWM gossip unsubscribed for "<graph>": local node is no longer authorized` stay warnings, written only for a refusal. While the graph's RFC-64 authority is not accepted on the node, it logs `SWM gossip subscription for "<graph>" waits for the graph's RFC-64 authority (not accepted on this node yet); not subscribed yet` at info, with `last refresh: <reason>` after a failed authority refresh and repeats at debug, and once it subscribes `SWM gossip subscription for "<graph>" made after waiting for the graph's RFC-64 authority`. The SWM sync planning skips such a graph with `Skipping SWM sync for "<graph>" for now: it waits for the graph's RFC-64 authority (...)` at info, once per wait | None. Tooling that counted the denial warning sees it only for refusals |
| The catalog replay after a connection warns only when this node may lack heads (#3255) | `RFC-64 catalog replay incomplete for "<graph>" after <peer> connected` now ends with its reason and counts, for example `: this node may lack catalog heads its peers hold until a full replay passes (1 peer(s) answered, 1 failed, 0 retried later)`. It is written once per replay run, only while the graph's replay status says that this node may lack heads its peers hold. A run that only could not replay from some peers writes one debug line, and each peer that gave no answer gets a debug line with its reason. A peer whose replay request this node authorized counts among the graph's followers at once, also when this node answers it busy | None. Tooling that counted the warning sees it only for heads this node may lack |
| An author's node removes the inventory row of its own asset when it retires the asset's finalized twin (#3268) | This happens when a curator publishes a member's shared asset under the member's seal. The removal is one catalog successor, the same kind that the publishing node produces, and receivers accept it. A projection that fails on such a row left behind before this release sweeps the author's inventory once per inventory head and logs one line for each graph and author it cleaned. `finalizedRowHealPasses` and `finalizedRowsHealed` under `rfc64Catalog.authorCatalogCapacity` in `GET /api/status` count the sweeps and the rows removed. Finalized private lanes keep their rows | None. A stalled author's catalog resumes after the upgrade, without a re-share |
| A private graph registered on chain that is past the verification scan limit is refused with a typed reason (#3265) | A node that applies a private graph's catalogs itself checks each author head against the graph's on-chain inventory, which it reads within a budget that covers 818 assets. Past that it failed with an unclassified `resource-limit`; it now ends with the terminal reason `chain-inventory-limit`, the graph reads `known-incomplete`, and `rfc64Catalog.privateRecovery` in `GET /api/status` shows the reason per graph and counts it in `outcomeCounts`. Below the limit nothing changes. A member on the default configuration receives private graphs on the member lane and does not run this check | None. The limits are listed in `docs/use-dkg/rfc64-selected-public-catalog.md` |
| A bounded local SELECT route distinguishes no rows from a denied, late or oversized read (#3121) | New route `POST /api/query/bounded`, with `GET` reporting its ceilings. It reads the local store with the caller's normal Context Graph authorization, over the default scope, `verifiable-memory` or `shared-working-memory`, with at most 8,192 rows, 1 MiB of result and a deadline of 1 to 2,000 ms, and it does not forward to peers or start a recovery. A denied read answers 403 `QUERY_ACCESS_DENIED`, a read past its deadline 503 `QUERY_DEADLINE_EXCEEDED`, a result over the bound 422 `QUERY_RESULT_TOO_LARGE`, and other unavailability 503 `QUERY_UNAVAILABLE`; `mode: "page"` with `offset` and an outer `ORDER BY` browses. The query may not use `SERVICE`, a dataset clause or an outer `LIMIT`. `/api/query` is unchanged. Described in `docs/BOUNDED_LOCAL_QUERY.md` | None. Build the CLI, agent and query packages of one release together; a newer CLI on an older agent does not support the route |
| A node can index the entities of a Context Graph and find them by description (#3126) | Off unless `entitySearch.embedding` is set in the node's configuration: a local Ollama server at a loopback address, a model named by tag and immutable digest, and its dimensions. `dkg entities index <spec-file>` builds a resumable index in `entity-index.db` under the DKG home, up to eight entities a request, from the local Verifiable or Shared Working Memory of one graph, with the node operator's credential; `dkg entities search` and `POST /api/entities/search` rank the indexed entities by cosine score and re-read each candidate through the normal query authorization before returning it. `POST /api/entities/index` and `POST /api/entities/readiness` are the HTTP forms. At most 32 indexes, 100,000 documents an index, 16 KiB a document, 20 results a search, one index page and two searches at a time; a search defaults to 2 s and allows 5. No model is downloaded, no graph fact is written and nothing is synchronized. Described in `docs/ENTITY_DISCOVERY.md` | None. A node without the setting answers `ENTITY_SEARCH_DISABLED` |
| A Core serves bounded snapshots of the chain state of the public graphs it hosts or follows (#3140) | New protocol `/dkg/10.0.0/public-graph-snapshot/1`, registered at start by every node with `nodeRole: core` whose chain adapter can read one. A snapshot is the graph's ordered asset inventory with each asset's root, version and binding at one block: at most 10,000 assets and 4 MiB, built from the Core's chain endpoint in at most 110 s, reused for 30 s, and kept for 8 graphs. A Core builds at most two at a time and at most two in a minute for one peer, and answers every other case, a private, unknown or unavailable graph included, with one refusal. A request is at most 1 KiB. Nothing on a Core asks for one; the snapshot job below does | None. There is no switch |
| An operator can recover a public graph registered on chain from a chain snapshot (#3140) | New node-administrator route `POST /api/context-graph/snapshot-sync` with `contextGraphId`, `onChainId`, `trustedCorePeerIds` and `mode`: one job per node, 202 on start, 409 while one runs, and `GET` for its state. With `mode: "core-cache"`, the default, the node takes the snapshot from the listed Cores in turn, at most four, over the authenticated connection; with `"rpc-only"` it reads the same snapshot from its own chain endpoint. In both modes it fetches each asset through the exact-asset stream, ten at a time, from the listed Cores, checks it against the snapshot's root and version, observes the inventory again after the transfer, and ends the job after at most an hour, with no retry and no resume. A graph recovered in `core-cache` mode is marked durably, before the transfer: a query over it, its parent or a child must then say `chainEvidenceMode: "core-cache"`, and a query that does not, or an unscoped query on a node with any marked graph, is refused with 409 `CORE_CACHE_QUERY_TRUST_REQUIRED`. The mark stays across restarts and later syncs. The Cores must run the exact-asset stream (`DKG_EXACT_BATCH_STREAM_ENABLED=1`) and hold the graph. Described in `docs/sync/public-core-snapshot-recovery.md` | None, unless you run the job. Use `rpc-only`, or a separate profile and store, for a node whose queries must stay unscoped; see Known issues |
| A Core can keep the verified bodies of the public assets it served across a restart (#3170) | Off unless `preparedContentCache.enabled` is set in the node's configuration, with the limits `maxBytes` (1 GiB by default, at most 16 GiB), `maxEntries` (8,192 by default, at most 65,536) and `ttlMs` (at most 6 hours), in `<dataDir>/prepared-content-v1` or an absolute `directory`. The first root-verified export of a public asset over the exact-asset stream is kept as one file with a manifest, and a later request for the same asset, version and root reuses it after the usual authorization and source checks; a damaged, oversized or expired file is a miss, and an IO failure falls back to a fresh export with one warning. Described in `docs/sync/prepared-content-cache.md` | None. The directory belongs to one node; do not share it |
| An opt-in bulk transport moves a public graph in chunks of up to 100 MB (#3199) | On a Core and a receiver started with `DKG_PUBLIC_SNAPSHOT_BULK=1` (the Core also with `DKG_EXACT_BATCH_STREAM_ENABLED=1`), the snapshot job takes `transport: "bulk"`, the default on such a receiver, where `"exact"` keeps the ten-asset stream. One stream carries up to 100,000,000 bytes of encoded data or 1,024 assets a chunk in 64 KiB frames, staged on disk (16 MiB, 32 assets) and committed in groups of up to 8 assets and 8 MiB in one store transaction; the stream idles for at most 120 s, and the job keeps its one-hour limit. The receiver's store must commit a group atomically (managed Blazegraph, Oxigraph, or a SPARQL HTTP profile that declares it); another store fails the job. A Core without the switch does not register the protocol and fails an explicit bulk job. Described in `docs/experimental-bulk-snapshot.md` | None without the switch |
| A scoped query reads its catalog and its data in one admission, and a graph listing is bounded (#3121, #3204, #3215) | A query that names an already authorized static graph, for example a graph's metadata, no longer queues the partition-catalog scans it does not need. A query with graph variables or dynamic partitions reads the catalog once, fresh, and keeps that read and the caller's read within one store admission at the caller's priority and deadline. The listing of a store's graphs that scoping needs is read with an 8 MiB bound and fails the query, instead of being cut, when it is larger. Query routing keeps every selected graph, and a memory-view query that combines several graphs with a `UNION` or solution-modifier shape the router cannot scope is refused with a client error. No authorization is cached and no deadline changes | None |
| Queued publications serialize less of their work on the store (#3253, #3309) | A queued publication's request and job writes go through one atomic store write where the store supports it, the lineage order is reserved before the auxiliary journal work, and a claim may take a bounded turn while other claims queue, so a free wallet is claimed sooner. The publication still owns its transaction, its primary writes stay durable, and a confirmed publication still completes its local work before it is terminal. A recovery retries only a preparation read that is known not to have started, and repairs an inventory handle under a budget of its own. New histogram `dkg.store.scheduler_operation_duration_ms` beside `dkg.store.scheduler_queue_wait_ms`, by `priority`, `operation` and `outcome`. With `DKG_ASYNC_PUBLISH_TRACE=1` the node writes one `async_publish_claim_trace` line per claim decision, with hashed wallet identifiers; off by default. A synchronous share's recovery answer names the site of a recipient-authority failure in `causeSite` | None. `docs/use-dkg/async-publisher-wallets.md` says how to read a job's `timestamps` to separate admission wait from chain time |
| The node UI pages assertions and caches its tabs (#3236) | A Context Graph's assertions are listed 50 at a time, rows render before their counts, and the tabs reuse a cache of five minutes scoped to the session and request, which a data change invalidates. A memory preview keeps its blank-node links across pages and says when a capture is incomplete; a selected entity's details load on their own, 1,000 rows at most, and a partial read is marked. The graph view keeps its textures through a refresh and expands disconnected components. The notification feed refreshes its curated graphs four at a time | None |
| A metadata refresh takes a reserved sync slot when no general slot is free (#3302, #3280) | One reserved slot that transfers never take, for the curator metadata refresh that brings a graph's definition and a private graph's member list. It has no queue of its own: when that slot is busy too, a refresh waits in the general queue or, on a node without one, is refused at once, as before. The limits for large transfers are unchanged. The published `sync-global` capacity counts the reserve: one more running. The backpressure lines name the reserve, for example `Sync backpressure running durable:control-plane in a reserved control-plane slot (global inflight=1/1, queued=0/0, reserved control-plane inflight=1/1)`. A node set to one slot now runs up to three sync jobs at once: one transfer, one shared-memory pull and one metadata refresh | None. `DKG_SYNC_CONTROL_PLANE_RESERVED_INFLIGHT=0` restores the earlier behaviour |
| A subscriber takes a registered public graph's definition from the chain when no connected peer serves one (#3303, #3264) | The definition fetch that a subscribe's catch-up runs first still asks the connected peers first, and the first verified declaration wins. When none serves one, the node installs the graph's canonical public definition, the two facts it installs at start for a configured graph, under the same strict chain proof, and only with chain evidence already in hand: the subscribe admission's proof, or a policy the catalog accepted from finalized chain state. An owner-signed policy of an unregistered graph never leads to a chain read, and a non-public policy the node holds is kept. The listing shows the access policy at once. A member that took its definition from the chain holds no curator, publish policy or allowlist rows until a peer serves the declaration | None. A node that subscribed on an earlier version and is listed synced without a definition gets one with a subscribe call with `forceCatchup` |
| A Core keeps and serves the owner's definition of the registered public graphs it hosts (#3311, #3264, #3293) | For a hosted graph whose id names its owner and that the Core did not create, the Core fetches the owner's `_meta` when it records the graph as hosted and when a hosted row is restored at start: the owner's nodes first, then up to three connected peers, through the curator metadata refresh, which also registers the sub-graphs the declaration carries. While no peer serves it the Core tries again after 30 s, 1, 2 and 5 minutes and then every 10 minutes, one attempt per graph at a time. Before the first page of a graph's durable `_meta` snapshot to a subscriber, a Core whose copy is older than 30 s refreshes it from a connected owner node within 10 s; it never dials for a subscriber's request. A subscriber checks the Core's copy as it checks any peer's: the root curator must be the owner the graph's id names, and the serving peer's chain registration claims are stripped; what a Core adds is availability, not authority. A member that writes into a sub-graph it has not registered asks the owner first only when it is connected to it, and otherwise the connected peers, Cores first, then the owner | None |
| A catch-up that finds nothing missing proves the graph synced (#3304, #3296) | A catch-up proves a data plane when a peer's round on it completed cleanly and either inserted verified data, as before, or served Knowledge Assets of which every one was already in the local store, in the exact content or a newer version, with none left to the catalog lane and no ref of its snapshot manifest unwritten. A failed or partial round, a round with no sync-capable peer, a round that served only metadata, and a round that left an asset to the catalog lane prove nothing. The proof is persisted, one clean peer is enough, and every peer is still asked | None. A member whose writes arrived by gossip, by a pull or before a restart reports `synced` with its next catch-up, repeat or subscribe call |
| Every shared-memory pull admits the sub-graphs it is served (#3305, #3301) | The pull that also covers a graph's root scope, which a member runs against a peer that serves the graph complete, admitted only the sub-graphs registered on the member; it now admits the served ones, as the named-sub-graph pulls and private recovery already did. A served name that is a Context Graph of the node's own at `<graph>/<name>` is never admitted, in any lane, where the named-sub-graph pulls admitted it. A responder's registration rows are still not stored | None |
| A member writes into a sub-graph the graph's owner registered (#3306, #3293) | A node that installs a `_meta` snapshot as a graph's definition also registers the sub-graphs it holds: well-formed registrations of that graph only, at most 256, with no writer lists, and never a name that is a Context Graph of its own. A write into a sub-graph this node has not registered first asks the graph's owner and up to two connected peers for their `_meta`, one lookup per sub-graph at a time within 30 s, and does not ask again for 30 s about a sub-graph no peer held. A write into a sub-graph nobody holds is refused with HTTP 400 and `SUB_GRAPH_NOT_FOUND` on `POST /api/knowledge-assets`, `wm/write`, `wm/pull-from`, `swm/share`, `wm/import-file` and `POST /api/memory/turn`, where it was HTTP 500; the message keeps its wording and adds what the lookup found. An async share job that meets it fails with the same error, and the queue retries it | Clients that matched the 500 should expect 400 with `code: "SUB_GRAPH_NOT_FOUND"` |
| A share carries its author's seal, so the curator can publish it (#3307, #3294) | The share message gains two optional fields, the assertion's name and the canonical graph-scoped author seal that RFC-64 defines, which the author's node fills on every graph-scoped share. The graph's curator keeps the seal only when the share's envelope is signed by the seal's author, the seal names this share's asset, version, counts and private root, commits to the Merkle root of exactly the content stored, and its attestation recovers the asset's author; other members and Cores keep nothing. The curator then publishes the member's asset with `POST /api/knowledge-assets/:name/vm/publish` and `selectedAuthorAgentAddress`, with the member's attestation and the curator's wallet, into the member's namespace. `vm/publish-async` for another node's asset answers 409 `ASYNC_PUBLISH_FOREIGN_AUTHOR`, where it answered 500. A node on an earlier version ignores the fields, and a share from such a node carries none | Upgrade the author's node and the curator's node to publish a member's shared asset |
| A receiver refreshes its write gate before it rejects a shared-memory write by a signer its projected gate lacks (#3312) | A receiver judged an inbound shared-memory write by the member list in its local metadata, which for a member is the curator's metadata as of the receiver's last refresh. When an envelope's signature verifies but that list lacks the signer, the receiver now reads the canonical gate fresh and, when that still excludes the signer, refreshes the metadata from the curator under the existing cooldown and reads once more, all within 8 s. A signer the fresh gate holds is applied, logged at info; a signer it still excludes, or a graph with no member list, is rejected permanently as before; a gate that could not be read answers a retryable rejection, so the sender's fan-out retries on its watchdog where it dropped the share. A bad signature never reaches the refresh. Concurrent misses by one signer on one graph share one look, and a signer a fresh gate excluded is remembered for 10 s. The re-read is billed to the existing `cgAuth.workspaceApply` chain request site | None |
| A public snapshot job waits out a busy sync slot and resumes (#3318, #3140) | A batch of the job's exact-asset stream that the node's own sync admission refuses is tried again after a wait: a jittered hold of 2.5 s, doubling to 30 s, after each refusal, then a read of the general sync capacity every 2.5 s until a batch would be admitted; the other configured Cores are not asked meanwhile, since they would meet the same refusal. A Core that answers busy, or whose stream broke after it served the graph, keeps its turn and is asked again after 15 s, while other configured Cores may be asked; a Core still busy after 30 minutes counts as having answered. Waits end two minutes before the job's one-hour limit. Before each batch and after each wait the job skips the assets this node already holds, at the pinned version and root or in a newer confirmed version whose content verifies, so a rerun after a failure or a restart continues where the store stands; the result reports `alreadyPresent`. The job fails only when the configured Cores answered without the assets or the limit is reached, for example `Snapshot recovery incomplete: 0/12 committed (local sync capacity stayed in use)`. Its batches cannot take the reserved metadata slot of #3302, and a refresh in that slot never makes it wait. The job record still lives in memory | None |
| A query without a Context Graph leaves out the graphs that a core-cache job marked (#3319, #3140) | Such a query is evaluated over the default graph and every named graph outside the marked graphs, their partitions and their descendants, so it answers without their content and without acceptance: the daemon's metrics counts and the node UI's cross-partition reads work again on such a node and count what lies outside the marked graphs. A query that names a marked graph still needs `chainEvidenceMode: "core-cache"` with that graph; acceptance stays per graph, and acceptance without a Context Graph is still refused. While graphs are withheld, `FROM` and `FROM NAMED` answer 409 `CORE_CACHE_QUERY_TRUST_REQUIRED`, as does an unscoped query while a marker names no graph or more than 256 graphs are marked; the SPARQL HTTP and Blazegraph adapters refuse the withholding, and unscoped queries are refused on them anyway. The markers are read again after the query, and a graph marked meanwhile withholds the result. The remote lookup of an asset by UAL still refuses while any graph is marked | None |
| A restarted owner's first write waits for its graph's catch-up (#3320) | When the write preflight finds a graph the node knows but cannot write yet, and the node is catching that graph up (a catch-up job queued or running, a readiness repeat following one or armed, or an activation catch-up), the write waits until the subscription is proven synced, at most 30 s, and is then checked again in full. Past the bound it answers 503 with `code: CONTEXT_GRAPH_NOT_WRITABLE`, `retryable: true` and `Retry-After: 5`, where it answered 400 at once. A graph that nothing is catching up is still refused at once with 400, and a write the node may not make, for example from an agent a private graph does not admit, is refused before the wait. The readiness repeat (#3287) runs at once, instead of after its first delay of 15 s, when the attempt that settled found the graph's shared-memory lane not yet active and the lane is active now; a waiting write starts that repeat early, at most once per attempt | None. A client that retried a 400 on a restarted owner can wait for the answer; a 503 with `Retry-After` still asks for a retry |
| A Core keeps its hosted graph's sub-graph shares, and a member's share goes to the graph's owner (#3327) | A Core that hosts a public graph, that is, signed a StorageACK for it, applies a member's share into a named sub-graph as a subscriber does and serves it to pulls; the root stays with the catalog, and every check of the share handler still runs. Before a graph's first Verified Memory publish no Core hosts it, and Cores still decline its sub-graph shares. Before a share into a public graph goes out, the author makes the graph's owner one of the share's followers: a connected owner peer as it is, otherwise the first of at most two of the owner's peers it can connect to, through a relay when that is the only route, within 10 s for the lookup and the connections together. An owner peer whose dial failed, and an owner that was not found, are not tried again for 60 s; owner peers that were found are reused for 5 minutes. An Edge that cannot map the owner's wallet to a peer fetches the owner's profile from a Core's `agents` phonebook on demand. A public graph with a peer allowlist is sent to the list, with the owner added when the list does not name it. The owner of a public graph in use also pulls it from one connected peer every 60 s, as a member does. An on-demand phonebook fetch that this node's own sync scheduler turns away asks the peer again after 1 s, at most 30 times within its budget, and takes no cooldown, where it took the 10-minute cooldown of an empty answer | None |
| A registered public graph left unproven is caught up again, and a stale kept manifest is read again (#3328, #3287) | The readiness repeat (15 s, 30 s, 1, 2, 4, 8, 16 and 30 minutes, at most eight times) now follows a public graph whether or not it is registered on chain, where a registered graph was repeated only while its walk found the shared-memory lane not active; a subscription known only by its on-chain name hash is still not repeated. A member keeps a peer's complete shared-memory manifest between catch-up rounds while its snapshot walk is incomplete; a round that replays the kept manifest and resolves no further snapshot now ends it, so the next round reads the peer's current manifest, where the kept one was replayed until the walk expired, 10 minutes after its last progress. A round that does resolve a snapshot keeps the manifest, so a long walk still resumes where it stopped | None |
| A manual RFC-64 peer table answers only for the private graphs it was configured for (#3333) | `rfc64Catalog.accessPolicyAuthority` with `peerAgentBindings` binds peers to agents for the selected private graphs of the activation config, and answered for every graph. For every other private graph, a graph joined at runtime for example, the node now resolves peers from the graph's own state (join delegations, the curator binding, the phonebook), as a node without the table does, and exchanges catalog heads and content with its members. A function authority supplied in code (`rfc64CatalogAccessPolicyAuthority`) still answers for every graph | None |
| A member's share into a public graph also goes to connected Cores when none of its recipients is a Core (#3368) | On an Edge, a share into a public graph without a roster or a peer allowlist, whose subscribers, followers and routed owner include no Core, also goes to up to four connected Cores that take shared-memory updates, in an order fixed per graph so that different graphs spread over the Cores. They are sent to as followers are, outside the subscriber narrowing and the tier cap, and the delivery watchdog retries them as it retries direct members. A Core that hosts the graph applies a member's sub-graph share (#3327), and the other members pull it from there. A Core that refuses the share is left out of that graph and scope for ten minutes, unless it applied a share of that graph and scope in the last ten minutes: a Core answers a share it will not apply, an outdated version for example, as it answers one for a graph it does not host, so such a Core is left out of the refused share only. Private graphs, shares by a Core and the root of a catalog-owned graph are unchanged | None |
| A public share that reached no peer, or not the graph's owner, is kept and sent again (#3368, #3371) | A share that reached no peer writes `SWM share into "<graph>" sub-graph "<name>" op=<id> reached no peer (no subscriber, follower, owner or connected Core); kept for 30 min` at warn, and one whose only recipients were Cores that all refused it writes `... refused by every connected Core it went to, its only recipients; kept for 30 min`. For the root the `sub-graph` part is left out, and `; kept for 30 min` is written only when the share is kept. Such a share, and one that did not reach the graph's owner on another node, is kept in memory by its operation id and sent again every 30 s, to the connected Cores and to at most two owner peers once the owner route finds them. It is signed again before its envelope grows too old for receivers, its age counted from the timestamp in the envelope. A Core or an owner peer that refuses a kept share is not sent it again for five minutes, and the share goes on to the other Cores and owner peers until what it owes is delivered or it is given up. A pass sends at most eight shares, those that reached no peer first and, within each kind, the one tried longest ago first; at most 64 shares and 32 MiB are kept in all, each for at most 30 minutes and three failed signings. These sends never queue in the durable outbox, a share whose graph is no longer public is dropped, and nothing is kept across a restart. A share given up is named in one warn line a pass, for example `1 SWM share given up after 30 min, not having reached what it owed: ...` | None |
| A first partial phonebook fetch that leaves a wanted owner unresolved is followed by the shorter cooldown (#3368) | The on-demand fetch of a Core's `agents` phonebook waits 10 minutes, where it waited 30, before it fetches again after the first partial fetch in a row that left an owner or a wallet it was asked for unresolved, so the owner lookup of a share is not held off for half an hour. A second partial fetch in a row, and a fetch that resolved everything it was asked for, keep the 30 minutes | None |
| A Core passes a member's signed share to the graph's owner (#3371) | New protocol `/dkg/10.0.1/swm-update-relayed`. Right after a Core applies a member's share into a named sub-graph of a public graph without a peer allowlist, which it hosts or subscribes to, it sends the share's envelope bytes, unchanged, to at most two of the owner's peers it is connected to. It finds them in its own store within 5 s: the curator node of the definition it holds, the agent registry, and the peer the definition came from. It forwards only a signed plain share that came from its publisher, each graph, operation and peer once in 30 minutes, with one attempt and no outbox, at most eight sends at a time, and the reply to the member does not wait. The owner accepts such a share only from a peer it admits as a Core, at most 120 a minute per Core, only while it is the curator of a public graph without an allowlist, and only when the envelope is the asset author's own signature over a plain share into a named sub-graph, signed at most five minutes before and at most 30 s ahead. It applies the share as it applies a direct one, with the author's seal and the share-complete record, once for the same bytes whichever Cores pass it on, and then sends its change notice to the graph's followers (#3256); it refuses every other case and sends no share acknowledgement. A Core on an earlier version does not forward, and the member's own route to the owner (#3327) stays the fallback; an owner on an earlier version refuses the protocol, which the Core logs at debug and does not retry | Upgrade the Cores and the owners' nodes together for an owner to receive its members' signed shares through the Cores. Members need no change, and older nodes keep working |
| A Core asks the owner's node for a new hosted graph's definition once the owner's signed offer names it (#3375) | No new protocol. An Edge that holds a key of the wallet a public graph's id names sends each Core it is connected to one signed share envelope with no content, on the existing direct share protocol, when it shares into a registered graph and before it asks for StorageACKs; each Core at most once per four minutes. A Core ties the node to the graph only when the envelope is signed by that wallet, names the node that delivered it as its publisher and is fresh; it then refuses the envelope as a share, as before. The tied node comes first when the Core fetches or refreshes the owner's definition, and it is asked once as soon as the Core hosts the graph. Signature checks are budgeted per sending node and per minute. A StorageACK requester that no signed share ties is not asked. The definition is verified as before. | Upgrade Edges and Cores for the fast path. With an earlier Edge or Core, the Core finds the owner's node as before, by trying its connected peers in turn. |
| Synchronous shares persist a recovery job before they promote (#3300) | Their promote queue records use format version 4. An earlier version does not know that format: it would take such a record over without its recovery binding and could finish the share as a different operation | Before downgrading a node to an earlier version, wait until `GET /api/knowledge-assets/swm/share-jobs` lists no unfinished job |
| A committed synchronous share whose catalog handoff has to wait is answered as shared (#3363, #3360) | A share admitted while the node could author the graph's catalog can find the authoring lane closed when it hands its inventory entry over, because responsibility or authority changed after admission, for example while a new graph settles or during a registration, a revocation or a binding change. The request then runs one responsibility pass for the graph and, when that reopens the lane, writes the entry once more. When the handoff still waits, `POST /api/knowledge-assets/<name>/swm/share` answers 200 and a one-shot create with a share answers 201 with `status: swm-shared`, and a one-shot create goes on to the Verified Memory publish it was asked for. Both bodies carry `catalogHandoff: { state: "pending", reason, recoveryJobId, recoveryStatusUrl }`, with the reason `inactive-lane`, `authority-transition`, `projection-admission` or `authority-not-ready`; the field is absent when nothing is pending. The share job stays `failed_retrying` with its obligation until it has written the entry, and other nodes see the asset in the catalog only after that: meanwhile a repeated share answers 503 `SHARE_OWNER_CONFLICT`, a write, discard, reopen or `wm/pull-from` of the asset answers 409 `KA_PROMOTE_RECOVERY_REQUIRED`, the job cannot be cancelled or cleared, and a publish is accepted. The daemon logs `knowledge_asset_share_catalog_handoff_pending`, and `dkg ka share` and `dkg ka create --share` print the reason, the job and `dkg ka share-job <job-id>`. The other recovery answers are unchanged. A replay after a confirmed update of the published asset completes when a strictly newer confirmed version proves the same Verified Memory graph, that version's private triples included, and writes nothing to Verified Memory, private content or gossip; anything it cannot prove stays held for inspection. Described in `docs/use-dkg/knowledge-asset-lifecycle.md` | None. Treat a success that carries a pending `catalogHandoff` as shared, and follow `recoveryStatusUrl` for the catalog part instead of sharing the asset again |
| An asynchronous share is admitted to the queue within 10 s, and its answer says what became of the job (#3358, #3331) | `POST /api/knowledge-assets/<name>/swm/share-async` (`dkg ka share-async`) admits its job within a budget of 10 s that covers the queue lock, the conflict lookup and the job's write and flush. Authentication, readiness and author resolution come before it, so this is no bound on the whole request. An admission that runs out before the job is written answers 503 with `Retry-After: 1`, `code: "PROMOTE_ADMISSION_UNAVAILABLE"`, `retryable: true`, `admissionOutcome: "not_admitted"` and the `phase` (`lock`, `graph`, `conflict` or `persist`), and writes no job later. Once the write has started, a deadline or a failure answers the same code with `admissionOutcome: "indeterminate"`, the `jobId` and its `statusPath`. A repeat of the same share (graph, sub-graph, name and author lane) while its admission is pending gets the same job id, and one for a job this node acknowledged or read in the last five minutes answers 409 with `existingJobId` and `observedAdmission: true` without another store lookup; that is an earlier observation, not the job's current state, and the 409 then says so in its message. At most 64 unresolved admissions are kept per queue, and a further new admission is refused without a write; at most 1,024 known jobs are remembered. A one-shot create that meets such an admission answers the same 503 and does not go on to a Verified Memory publish. With `DKG_ASYNC_PROMOTE_ADMISSION_TRACE=1` the node logs `async_promote_admission` events with the phase, the elapsed time and the outcome only; off by default. Store capacity and priorities are unchanged. Described in `docs/api/async-share-admission.md` | Retry a `not_admitted` answer with the same share. After an `indeterminate` answer, follow the returned job or repeat the same share; do not create a different asset or operation to get past it. A missing status answer does not prove that no job was admitted. Tooling that matched the text of the 409 should read `existingJobId` |
| A confirmed publication whose descriptor an interrupted write removed is repaired (#3365, #3362) | When a write of a confirmed publication's lifecycle record was interrupted after it had removed the record's state, the queue's recovery took the descriptor for a different assertion, skipped the repair and finalized the job, and the asset's name and UAL lookups answered 404. Recovery now proves the asset from the identity, version and root fields that survived, repairs the descriptor under the asset's lifecycle lock, and keeps the original job when the repair fails; it refuses conflicting or duplicate identities and keeps newer drafts. For an asset whose job was already cleared, the node-administrator route `POST /api/knowledge-assets/<name>/vm/repair-descriptor` verifies the exact Verified Memory content, the transaction evidence, the current chain author and version and the graph binding, and completes the descriptor. It verifies only unless `dryRun: false` is sent, answers `status: "verified"` and then `status: "repaired"`, is idempotent and sends no transaction; 409 means that the proof does not hold, and 503 `KA_DESCRIPTOR_REPAIR_BUSY` that another repair is running. Agent-scoped credentials cannot call it. Described in `docs/operations/published-descriptor-repair.md` | None. Use the route only for an asset whose descriptor is missing; do not clear an unresolved job or publish the asset again |

### Known issues

- **RFC-64 catalog replay loop**: replays that come back incomplete repeat on
  every reconnect. Keep `rfc64Catalog.rollout.killSwitch` on wherever it is
  set.
- **A node asks a new peer to replay the catalog of every catalog-owned
  graph at once** (#3251): a peer queues only a few replay requests per
  requester and answers the rest busy, and a request that waits behind the
  peer's other replays can outlast the requester's 10 s wait. Such a peer
  is asked again by later replays, at the next connection, and heads that
  only it holds reach this node later. The debug line for each peer that
  gave no answer names the reason (#3255). Spreading these requests is
  tracked in #3173.
- **A node updated from git can report its build as `-dirty`** (#3169): a
  source build is reported as `<commit>-dirty` when its checkout holds
  untracked files, and the git updater can leave an untracked folder in
  a release slot by itself, when it sets stale package copies aside. No
  tracked file differs from the commit in that case, and the updater
  keeps working. Nodes installed from npm are not affected.
- **The catalogs of a Context Graph have fixed limits** (#3134): they are
  listed in `docs/use-dkg/rfc64-selected-public-catalog.md` (#3265).
  - An author's catalog of a graph is one signed bucket of at most 1,024
    rows. A further new asset of that author in that graph is published,
    finalized and stored as before, but the catalog does not list it. Its
    placement is refused once and parked, and the node reports it: a
    `catalog_full` warning when a catalog first refuses and then at most
    one an hour, for the placement and for the share-time projection each,
    and `rfc64Catalog.authorCatalogCapacity` in `GET /api/status`. A newer
    version of an asset the catalog holds is still placed, and a removal
    frees a row. A member on the default configuration keeps receiving
    such assets, with a delay: in a test on a public testnet a member of a
    private graph with 1,050 assets from one author held all of them, and
    in later tests on that graph a further verified asset reached the
    member hours after its confirmation.
  - A graph's catalog replay covers at most 64 author catalogs.
  - A node that verifies a private graph registered on chain itself reads
    at most 818 of the graph's assets on chain, and refuses the graph past
    that with the reason `chain-inventory-limit`.
  - An author's shared-asset inventory of a graph holds at most 8 MiB,
    about 19,500 rows. Rows of finalized assets that push an inventory past
    the catalog's row limit are not swept out (#3268).

  Retention of older rows and catalogs of more than one bucket are planned
  (#3134).
- **An author's catalog cannot leave out a finalized asset of a private
  graph registered on chain** (#3134): a node that applies the catalogs of
  such a graph itself refuses an author's head when the chain shows a
  finalized asset of that author with no row in it. A catalog therefore
  cannot drop such an asset to make room, and once an author's catalog
  cannot list one of the author's finalized assets, such a node stops
  receiving that author's updates for the graph. This is read from the code
  and was not reproduced. A member on the default configuration takes
  private graphs on the member lane and does not run this check.
- **Under a burst of publications the author's catalog can trail them by
  minutes** (#3128): a publication no longer waits for its placement, and
  placements still run one at a time, in a fixed order. In a test on a
  public testnet with the catalog at 700 to 880 rows one placement took 6
  to 21 s at the median, and the catalog trailed a burst of 60
  publications by up to about five minutes in one run and by under 20 s in
  another. `pending` and `oldestPendingAgeMs` under
  `rfc64Catalog.finalizedPrivatePlacementQueue` in `GET /api/status` show
  the backlog.
- **A finalized publication into a private graph can stay out of the
  author's catalog** (#3128): a publication is terminal once its placement
  is recorded, and in three cases, all older than this release, a
  confirmation ends with nothing recorded. The catalog lane cannot be
  resolved at the confirmation, which is logged as
  `RFC-64 catalog authority was unavailable`; the graph has no catalog
  lane at that moment, which writes no line; or the write of the placement
  marker fails, which is logged as
  `finalized-private placement was not recorded, so nothing owes it`. The
  asset then reaches the catalog only through the projection that its
  share requested, which the node retries when it fails. A fourth case
  concerns one version: when an assertion is re-opened for editing twice
  while the placement of its published version is still queued, and the
  node then restarts, that version cannot be placed. Every attempt writes
  `catalog_private_repair_failed` with `kind: integrity` and
  `stage: seal`, at most once a minute, and the placement stays counted
  in `pending` until the catalog holds a later version of the asset. Both
  are tracked in #3128.
- **A head replay to a peer that connects during a burst of publications
  can be rejected** (#3129): a replay is rejected when a catalog change
  overlaps it, before its snapshot or while it is sent, and during a burst
  that is most replays. The requester asks again. Such a peer converges
  when the burst pauses, through a later replay or the next delivered
  head.
- **A queued publication can still wait several seconds after finality on a
  node with peers connected** (#3128): the wait in the retirement of the
  asset's marker is gone (#3179). In the test of that change on a public
  testnet, what was left was the clear of the published asset's shared
  graph, 0.6 to 1.5 s at the median and about 10 s at the most, the
  lifecycle stamp, up to 2.9 s, and the admission of the recovery turn, up
  to 5.8 s. With no peer connected a publication waited 0.9 s at the median
  after finality. The fields `tailPublishedGraphClearMs`,
  `tailLifecycleStampMs` and `recoveryAdmissionMs` of the
  `async_publish_post_finality` line show them (#3136). There is no fix yet.
- **After a start a node may not serve its `ontology` graph for hours**
  (#3157): a node whose `ontology` graph holds Context Graph bindings that
  it cannot classify from its own data keeps the graph from peers until it
  has classified them against the chain, at most 16 new bindings a pass. On
  test nodes that took from one minute to about three hours after a start,
  longest on a node whose store was under pressure. There is no time limit:
  a node whose chain reads keep failing does not serve the graph. A peer
  that asks is told to try again later, and other graphs are served as
  before.
- **Under load a subscriber of a public Context Graph may hold a newly
  verified asset later than before** (#3179): a publication no longer waits
  for the retirement of its marker, so a publish job ends sooner. In tests
  under load on a public testnet a subscriber held newly verified assets
  later, counted from their chain confirmation, than without the change. The
  assets arrived in every run.
- **The write-ahead log of a managed Oxigraph store grows until the store is
  reopened** (#2395): the maintenance reopen is off by default, so only a
  restart of the node or a recovery of the store truncates the log. In our
  tests the log grew by 0.25 to 0.6 GiB an hour on nodes with a light write
  load, and by 2.9 and 4.9 GiB an hour on two nodes under a mixed publish
  and sync load. A large log takes disk space and lengthens the next start,
  which replays it. The node reports the log from 4 GiB on. Restart the node
  at a time of your choosing, or set
  `store.options.walRestartThresholdBytes` and accept about a minute and a
  half of refused store work for each cycle.
- **A subscriber of a public Context Graph can receive a new asset minutes
  late** (#3052): while a node applies a catalog update for a graph it
  refuses Shared Working Memory writes for that graph. A share on such a
  node now waits for the update to end (#3250), but a subscriber's sync
  round that overlaps the update still writes none of the snapshots it
  fetched, and the node does not pull that graph again at once: the assets
  arrive with a later round or through the catalog, in our tests 6 to 7
  minutes after they were shared. An asset that was finalized in the
  meantime is then fetched on its own, and those fetches can fail and be
  retried minutes apart: on a graph of a few hundred assets that was being
  published to, single assets took up to 15 minutes. Nothing is lost, and
  this is not new in this release.
- **A node with one sync slot and no sync queue can get a private graph's
  history late** (#3280): with `DKG_SYNC_GLOBAL_MAX_INFLIGHT=1` and no
  global sync queue, a setting meant for soak tests, metadata refreshes and
  shared-memory pulls get through on reserved slots (#3302, #3258), so such
  a node gets a registered graph's definition and a private graph's member
  list. While another transfer holds the node's one slot, the earlier
  shared memory of a private graph arrives only with the next connection or
  reconciler round, or once that slot is free. Use the default setting, 10
  slots and a queue of 20.
- **Delivery to a member whose only sync slot is busy with another graph is
  not verified end to end** (#3279): the case of the member-sharing devnet
  suite in which a large transfer of another graph holds a member's only
  general sync slot is reported as not exercised. The case expects one sync
  slot in all, and such a node now also runs a reserved shared-memory slot
  and a reserved metadata slot (#3258, #3302), so the busy slot is never
  exercised. Reading the node's admission trace in that case is
  tracked in #3279.
- **A registered public graph that has never been published is hosted by no
  Core, so a member with no path to the graph's owner cannot make its first
  write into an owner-registered sub-graph until the graph's first
  publish** (#3264, #3293, #3311): a Core hosts a graph from its first
  publication, and only a hosting Core keeps and serves the owner's
  definition. Until then such a member takes the canonical definition from
  the chain (#3303), with no curator and no sub-graph list, and its first
  write into a sub-graph the owner registered is refused with
  `SUB_GRAPH_NOT_FOUND`. A member that took its definition from the chain
  keeps that copy, and its listing shows no curator; its writes go through.
  A registered public graph whose id does not name its owner gets no
  definition from peers.
- **The agents phonebook can keep stale peers for a wallet** (#3370): a
  Core's phonebook keeps every peer and key that an agent's profile ever
  named, and many of a relay-only Edge's profile updates do not reach the
  Core, so a wallet can map only to peers that no longer run. A lookup of
  the graph's owner then dials those peers and does not reach the owner. A
  member's share reaches the owner through the Cores without the phonebook
  (#3368, #3371); other routes that map a wallet to a peer still depend on
  it.
- **A curator holds a member's seal only when the share reached it directly**
  (#3294): a member's share goes to the curator itself, through a relay
  when the two are not connected (#3327), a Core that applies a share into
  a named sub-graph passes it on once to the curator's node it is connected
  to (#3371), and the member's node sends it again for up to 30 minutes
  while it has not reached the curator (#3368).
  A curator that none of these reached, for example one that was offline
  for longer, or one the member's node restarted before reaching, gets the
  share by shared-memory sync without the seal (#3307), and cannot publish
  that asset. A second version of a member's asset still needs the
  member's update attestation (`PUBLISH_AUTHOR_NOT_CUSTODIAL`), a member's
  asset in the root of a catalog-owned graph is not curator-publishable,
  and a seal by a smart-contract wallet, or by an agent other than the one
  that signs the node's shares, is not kept.
- **A share made while the graph's catalog authority is not accepted on the
  node can stay out of the author's catalog** (#3361): such a share
  completes, and its signed inventory entry is written in the background
  (#3360) by an observer in the node's process. The observer waits for the
  authority for about 16 s, and stops at once when a refresh of the graph's
  chain registration fails. When the authority is accepted later than that,
  or the node restarts first, the asset stays in the author's shared memory
  but never gets an inventory entry, so the author's catalog does not list
  it, and a later acceptance of the authority does not add it. This happens
  just after a graph is created or registered, or just after a restart, and
  is as in 10.0.24. A share admitted while the node could author the catalog
  keeps the entry owed in its recovery job (#3300, #3363).
- **A member that subscribes to a registered graph without shared memory
  lists it `synced: false` after a complete recovery** (#3296): a catch-up
  now proves a plane on which it finds nothing missing (#3304), but the
  Verified Memory plane of a graph whose catalog is authoritative is
  recovered by the catalog lane, which writes no readiness, and the daemon's
  catch-up never attempts it. The job's status also stays `unreachable` for
  such a graph while `synced` turns true.
- **The default store cannot hold a large graph** (#3291): a node without a
  `store` block in config.json uses the in-process worker store, which
  stops persisting once its store file nears 512 MiB, about 150 assets of a
  6.4M-triple graph. Use `store.backend: oxigraph-server` or Blazegraph for
  large graphs.
- **A graph recovered from a Core's chain snapshot stays marked, and a
  query that names it must accept that evidence** (#3140): the snapshot
  job in `core-cache` mode marks the graph before it transfers anything,
  and the mark stays across restarts, partial jobs and later syncs. A
  query over that graph, its parent or a child without
  `chainEvidenceMode: "core-cache"` answers 409
  `CORE_CACHE_QUERY_TRUST_REQUIRED`. A query without a Context Graph leaves
  the marked graphs out and answers (#3319), so the node UI's unscoped
  reads show none of their content, and the remote lookup of an asset by
  UAL refuses while any graph is marked. There is no way to clear the
  mark. Run the job in `rpc-only` mode, or on a separate profile and
  store, for a graph that every reader must see.
- **Queued publications under sustained load** (#3252): the publisher
  changes of this release (#3253) were measured on a public testnet with 48
  queued publications and 256 shares into a private graph: every
  publication finalized, 255 of 256 shares succeeded, and the catalog did
  not drain within the fixed 20 minutes because of one share whose
  synchronous request had failed. The timed acceptance therefore failed,
  and no throughput improvement is claimed; the entry under Fixed gives the
  latencies that improved.
- **In a private graph, a member that reaches the others only through
  relays may get none of its root writes to them** (#3282): a write into
  the root of a private graph travels only with the member's catalog head.
  When the relayed links to the curator and the other members fail to
  dial, the head is not delivered and nothing retries it. In our tests such
  a member's root writes had still not arrived two hours later, on 10.0.24
  as well. Its writes into named sub-graphs arrived.
- **A member that restarted before its empty private graph was proven ready
  stays not ready** (#3109): the readiness proof of an empty registered
  private graph now runs again when the member's copy of the metadata
  becomes authoritative (#3108). A node that restarted after that moment and
  before the proof succeeded keeps the graph subscribed and not writable
  until the member subscribes again or content arrives. Members that reached
  this state on an earlier version are in the same position after the
  upgrade. Subscribe again.
- **A member of an empty private graph registered on chain can stay
  unsynced after it subscribes** (#3367): for such a graph only the proof
  that its Verified Memory is empty and finalized marks it synced, and that
  proof runs only within 8 s of a subscribe, when a catch-up job ends, and
  for 30 s after the join metadata is confirmed. When the curator's metadata
  reaches the member a few seconds later than that, for example from a slow
  curator or over relayed links, the member stays `synced: false` although
  its join was approved, and nothing runs the proof again: the readiness
  repeat follows public graphs only (#3328). A further subscribe call runs
  the proof again.
- **A read by a newly approved member of an unregistered private graph can
  answer a retryable 503** (#3064): before it reads such a graph, the
  member's node has to accept a proof that the graph's name is not
  registered on chain. One slow or discarded run of that proof no longer
  fails a read (#3074), but in the seconds after an approval a read can
  still answer 503 with `CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE`. Send the
  read again.
- **A member of private graphs that are not registered on chain reads the
  chain much more often than other nodes** (#3064, #3184): the node proves
  very often that the name of such a graph is not registered: one periodic
  refresh asks the chain about every such graph on each pass. These reads no
  longer keep a transaction waiting until its deadline, because such a read
  and an ordinary request now take turns when both are waiting (#3194), and
  a read that accepts bounded freshness no longer adds scans of its own
  (#3183). The reads themselves are as frequent as before. They still use a
  large part of the node's chain request budget, up to every other permit
  when ordinary requests are waiting, so other chain work on that node is
  slower.
- **Recovery through the batch stream depends on the Cores that serve it**:
  only Cores with the switch set serve the stream. A Core that is busy
  answers `BUSY` and is asked again after a short pause, and a stream that
  breaks is opened once more with the same Core (#2979, #2987); a stream that
  stalls without closing is not detected. After a busy attempt, and after a
  broken one on a Core that has already served the graph, the Core keeps its
  turn, but between two stream attempts the node can probe peers without the
  stream. Each such probe is bounded to two minutes while a stream-capable
  Core is connected, three times out of four (#2978), and large assets still
  take minutes each there. Serve the stream from more than one Core that
  holds the graph.
- **The catalog of an unregistered private graph can stay unverified on a
  member** (#2993): after the approval, data and reads reach a member Core
  within seconds and a member Edge after about a minute, but the member's
  catalog status reaches `complete` only after about eight minutes on a
  Core and may not reach it on an Edge, because the curator gives up its
  replay to the approved peer before the member is ready. Delivery and reads
  do not depend on it. These timings were measured before #3036, which
  retries an incomplete private catalog within a short budget; they were not
  measured again.
- **A node on an earlier version does not learn the protocols a peer
  registers after their connection opened** (#2854): a node on this release
  announces such protocols to its connected peers, and it asks a connected
  peer directly before it passes the peer over (#3145). A node on 10.0.23 or
  earlier does neither. It learns a peer's protocols when the connection
  opens, and two such nodes that connected before either had registered its
  handlers recover when they reconnect, as before.
- **A member added to a private Context Graph only by wallet address does not
  receive its Shared Working Memory until it joins** (#2862): the member needs
  the graph's metadata, which the curator sends on an approved join request.
  Have the member send a signed join request; a pre-authorized member is
  approved automatically.
- **An automatic join approval can leave a request pending after the
  node's store was briefly busy** (#3366): with open enrollment, the node
  reads the requester's encryption key before it reserves an automatic
  approval and again just before it commits it. When the store turns such a
  read away because it is busy, the key is taken as invalid: the request
  stays `pending` with no retryable signal, a reservation already made is
  used up, and nothing is logged. The agent is not admitted, and its
  subscribe answers 403.
- **A restarted member Edge may not reconnect to its private graph's curator
  Edge if the curator is unreachable** (#2865): approval now carries a
  validated listener hint and recovery retries the curator connection
  (#3058). This does not make an unavailable curator reachable. If automatic
  discovery cannot establish the connection, connect to a reachable curator
  multiaddr with `POST /api/connect`.
- **Copies already stale before the upgrade may wait for another update**
  (#2866): the update lane initially replays about 500 blocks. Older stale
  copies, and refresh targets given up after 24 hours, need the next update
  or an explicit asset fetch. The rate-limited backfill is not in this
  release.
- **The successor of an abandoned shared update draft is shared under the same
  number** (#2964): peers' share gate, the RFC-64 catalog and curator
  confirmation (`swmAwaitCuratorAck`) do not replace a draft with another of
  the same number, so peers may keep showing the earlier draft until the
  update is published, and the replacement replaces the private payload
  sealed under that number.
- **A catalog authority refresh can wait for the next five-minute pass on a
  node with constant store writes** (#2968): a refresh that is composed while
  the node's authority facts change is composed again, up to six more times
  within about four seconds. On a node whose unrelated writes never pause,
  every attempt can be discarded, and a newly approved member then receives
  the catalog only after the next periodic pass.
- **Some lifecycle pointer stamps are still only logged when they fail**
  (#2962): the Verifiable Memory stamps after a confirmed publish, and the
  shared pointer stamp of `publishAsync` between its share and its publish.
- **A share from one member of a public graph reaches a member with no
  connection to it only through the graph's owner** (#1611, #3251): the
  owner passes it on with its change notice (#3256), a Core that hosts the
  graph keeps a share into a named sub-graph and serves it to pulls
  (#3327), and no other node does.
  While the owner is offline or not connected to a member, that member gets
  another member's write only through a sync with a peer that holds it. A
  notice is sent once, with no retry; a member that misses it gets the write
  with its next pull, within about 90 s while the graph is in use on that
  member (#3258), and otherwise from the periodic sync, which re-syncs a
  peer about every 15 minutes.
- **A request over a relayed connection still sets up a second circuit that
  is closed at once** (#3211): the request then goes out on the open
  connection (#3216), but each one costs a circuit on a relay.
- **A subscriber of a public graph not registered on chain that does not get
  the graph's definition is asked again only by the catch-up repeats**
  (#3207, #3249): when no connected peer holds it, or the request fails for
  a reason other than the one #3216 removes, the definition fetch runs again
  with each repeat of the catch-up job, at most eight times over about an
  hour, and then not until the next subscribe call. A member of a registered
  public graph asks its connected peers and then the chain (#3267, #3303).
- **A public graph created before 10.0.17, or with an id that its owner does
  not namespace, has no owner-signed seed** (#3249): the owner makes the
  seed when it creates a graph, and none is made later for an older graph.
- **Blazegraph can return the delete character U+007F as another character**
  (#3209): a catalog row whose literal holds it is refused on such a node.
- **Overlapping first shares into a private graph set up one epoch each, and
  a recipient that misses more than 64 shares of an epoch refuses the later
  ones until the epoch is replaced** (#3202).
- **A catalog filter given a slug as a read returns it finds nothing when the
  slug needed encoding** (#3235, #3239): a read returns a catalog's slug
  percent-encoded, as its IRI stores it, and the filter encodes the value
  again. Slugs made from a name by the node (`[a-z0-9-]`) are not affected.
  Pass the slug as it was written.

### Fixed

- **A member of a public graph gets another member's write through the
  owner within seconds** (#3248, #3256, #3258, #3251): a member's share
  reached the owner (#3208), and a member with no connection to the writer
  got it only at its next sync with the owner, after a new connection or
  from the periodic reconciler, minutes later. In the report, nothing had
  arrived after 6 minutes. The owner now tells the graph's followers that
  the graph changed, and they pull from it at once (#3256). A member that
  stores a sub-graph's rows by sync registers the sub-graph (#3248):
  before, it held the rows, but reads over the graph's partitions left them
  out and writes into the sub-graph were refused. In an end-to-end test
  with three nodes behind a relay, where the members were not connected to
  each other, a member held the other member's sub-graph share 7 to 15 s
  after it was shared, and its root share 10 to 16 s after.
- **A large transfer of another graph no longer holds off every
  shared-memory pull** (#3258, #3251): on a node with one sync slot and no
  queue, a Verified Memory transfer of another graph held the slot for
  minutes, and every shared-memory pull of a new graph was refused at once
  with `Sync backpressure rejected shared-memory:...`. Nothing retried a
  refused pull before the next connection or reconciler run. A
  shared-memory pull now takes a reserved slot when no general slot is
  free, and waits for up to 60 s in a queue of its own.
- **An already synced member no longer waits 15 minutes or more for a write
  that only the owner holds** (#3258, #3251): an always-on member pulled a
  public graph again only from the peer reconciler, which re-syncs a peer
  whose last sync is 10 minutes old on a five-minute tick, or at a new
  connection. A write that reached only the owner changed nothing that the
  member polled. While a graph is in use on an Edge it is now pulled every
  60 s, from the owner when it is connected, and the member starts a pull
  that fetches such a write within about 90 s.
- **A subscription left unsynced by its first round is caught up again**
  (#3249, #3207): a member subscribed to an empty public graph that is not
  registered on chain, three of the eight syncs of its first round were
  aborted, and the job ended unproven. Nothing ran it again, so the
  subscription stayed `synced: false`, also after shares arrived, and the
  graph was not writable on the member. The job is now repeated, at most
  eight times over about an hour. In checks on a public network, 32 of 32
  member subscriptions reported `synced` within 12 to 56 s.
- **A saved subscription that comes back unsynced after a restart is caught
  up** (#3249, #3251): a subscription restored at start, from the rolling
  activation, or once its authority recovered, came back with the flags it
  had saved, and only the subscribe route started a catch-up job. A
  subscription whose job had not finished before the node stopped stayed
  unsynced. Each activation of a saved, unsynced subscription now runs the
  same job, as the graph's own local agent. The startup readiness migration
  ran once over the rows that were live at the time, so a row that was
  dormant then lost its flags at the next subscribe call; it is now
  migrated when it activates.
- **A member of a registered public graph that reaches the owner only
  through a relay gets the graph's definition** (#3267, #3264): the
  metadata bootstrap pulls a public graph's definition from connected peers
  when the node holds none, but it asked whether the graph was readable,
  and on a member of a registered public graph the chain proof answers that
  on its own. The bootstrap then asked nobody, and nothing else brings the
  definition on the catalog path. The member listed the graph with no
  access policy, its writes were refused with `CONTEXT_GRAPH_NOT_FOUND`,
  and the graph never became `synced`. The bootstrap now checks whether the
  node holds the graph's public definition, and pulls it from connected
  peers when it does not.
- **An author's catalog keeps updating after a curator publishes one of the
  author's shared assets** (#3268, #3134): when a curator published a
  member's shared asset under the member's seal, the member's node retired
  its shared copy of the asset but kept the asset's row in its inventory.
  Every later projection of the member's catalog then failed with an
  integrity error, retried up to once a minute, and the member's later
  shares were never placed in its catalog, so other members did not get
  them through it. The author's node now removes the row when it retires the
  copy, as the publishing node does. A node that is stalled this way,
  because of a row left behind before this release, sweeps the row out and
  places its later shares once it runs this release. Members that stopped
  receiving that author's later shares get them once the author's node is
  upgraded; nobody needs to share again.
- **A private graph past the verification scan limit is reported with its
  reason** (#3265, #3134): a node that verifies a private graph registered
  on chain itself failed past 818 on-chain assets with a generic resource
  limit that the node did not classify, and the graph's bootstrap reported
  an ordinary failure with no reason. It now reports `known-incomplete`
  with the reason `chain-inventory-limit`, per graph and as a count, under
  `rfc64Catalog.privateRecovery` in `GET /api/status`.
- **A share no longer fails on a fence that drops seconds later** (#3250,
  #3052): a share whose root write met the legacy shared-memory retirement
  fence waited 2 s and was refused, and the promote queue retried it 48 to
  72 s later and then at growing intervals. A graph's fence is raised and
  dropped many times a minute while the node's catalog receiver applies
  heads, so in the 10.0.24 checks share calls took 60 to 80 s, and one
  queued job was refused at every attempt for 16 minutes. A share now waits
  for the fence in front of it to drop, for up to 60 s.
- **The owner of a new public graph no longer logs that it is denied its
  graph's shared memory** (#3246, #3198): the gossip subscription and the
  shared-memory sync planning logged `SWM gossip subscription denied for
  "<graph>": local node is not authorized` and `Skipping SWM sync for
  unauthorized or unconfirmed context graph "<graph>"` at warn while the
  graph's RFC-64 authority was not accepted on the node yet: on the owner
  when it created the graph and after its restart, and on a member when it
  subscribed. Nothing had refused the node. The node now says at info what
  the subscription waits for, and says when it is made. A refusal is still a
  warning.
- **The catalog replay after a connection warns only when heads may be
  missing** (#3255, #3251): the node logged `RFC-64 catalog replay
  incomplete for "<graph>" after <peer> connected` at warn for any failure
  in a replay run, and once for every connection that joined the same run,
  so a node logged it for every connected peer. Most such failures are a
  peer that was busy or did not answer, which later replays ask again.
- **A peer whose catalog replay request was answered busy, or whose replay
  failed, is a follower of the graph** (#3255): a peer that asked for a
  graph's catalog heads under the accepted policy was counted among the
  graph's followers only once this node's replay to it completed. A busy
  answer or a failed replay left it out, and this node's own shares into
  the graph did not go to it directly.
- **A metadata refresh is no longer refused while a transfer holds a node's
  only sync slot** (#3302, #3280): on a node with one sync slot and no
  queue, every curator metadata refresh that no sync operation enclosed was
  refused with `Sync backpressure rejected durable:control-plane` while
  another transfer held the slot: the post-approval sync, the pending
  join-approval recovery, the metadata bootstrap of a registered graph, the
  curator lookup, and the authorization of an inbound private sync request.
  On a devnet, a member's refresh of a private graph was refused 7 times in
  4 minutes. Such a node never got a registered graph's definition, so it
  refused its own writes into the graph, never got a private graph's member
  list, and never started the work that waits on either: the catch-up's
  proof and the graph's gossip subscription and member lanes. A refresh now
  takes a reserved slot when no general slot is free; see the upgrade table.
- **A member that reaches a registered public graph only through Cores gets
  the graph's definition** (#3303, #3311, #3264): the Cores hosted the graph
  by its chain policy and held no declaration of it, and the subscribe's
  definition fetch asked only the connected peers, so such a member listed
  the graph with no access policy and its writes were refused with
  `CONTEXT_GRAPH_NOT_FOUND` until it dialled the graph's owner and
  subscribed again with `forceCatchup`. The subscriber now takes the
  canonical definition from the chain when no connected peer serves one
  (#3303), and a Core keeps the owner's declaration of every registered
  public graph it hosts and serves it, with the sub-graphs it registers, to
  the graph's subscribers (#3311). In an end-to-end test with real nodes on
  a local chain, a member connected to a Core only, never to the owner,
  subscribed, took the definition, listed the owner's sub-graph and made its
  first write and share into it.
- **A node that already holds a graph's data is marked synced** (#3304,
  #3296): a catch-up marked a graph synced only when it inserted new data.
  A member whose writes arrived before its catch-up ran, by gossip, by a
  pull, through another lane or before a restart, had its peers serve
  content it already held, inserted nothing, and stayed `synced: false`
  through every repeat (#3287) and re-subscribe; on the shared-memory lane
  such a round logged `0 data + N meta triples`. A round that finds nothing
  missing now proves the plane. In tests over the real catch-up worker,
  subscribe route and readiness classifier, a member of a registered public
  graph, a member of an unregistered one, the job after a restart, and one
  held peer beside a failed one, all of which stayed unsynced, report
  `synced`.
- **A shared-memory pull that also covers the root stores the shares made
  into a sub-graph the member never created** (#3305, #3301): a member
  learns a public graph's named sub-graphs from what it is served, and
  nothing replicates sub-graph registrations for a graph whose root is
  catalog-owned. The pull lane that includes the root scope admitted only
  the sub-graphs registered locally, where the named-sub-graph pulls and
  private recovery admitted the served ones. A member that never created
  the sub-graph discarded the metadata of a share made by UAL: its head was
  never parsed, its snapshot never fetched, and the asset never arrived.
  Every lane now admits the served sub-graphs.
- **A member's first write into a sub-graph the graph's owner registered
  goes through** (#3306, #3293): in a public graph registered on chain, the
  write was refused with HTTP 500 `Sub-graph "<name>" has not been
  registered in context graph "<graph>"` until shared memory of that
  sub-graph reached the member by sync, so an application had to create the
  sub-graph on every member first. The member installed the graph's
  definition from a peer's `_meta`, which carries the owner's sub-graph
  registrations in the same pages, and dropped them: that snapshot kept only
  the graph's own subject and its delegations, and no other path carries the
  registration of a sub-graph that has no content yet. The registrations
  are now taken with the definition, and a write into a sub-graph the node
  has not registered asks the graph's peers before it is refused; see the
  upgrade table. In an end-to-end test with real nodes on a local chain, a
  member admitted by the chain listed the owner's sub-graph after its
  subscribe and its first write and share went through, and a sub-graph the
  owner registered later was found on the first write into it.
- **A curator can publish a member's shared asset from a named sub-graph**
  (#3307, #3294): `POST /api/knowledge-assets/:name/vm/publish` with
  `subGraphName` and `selectedAuthorAgentAddress` answered 409
  `ASSERTION_AUTHOR_NOT_RESIDENT`, because the member's seal, the asset's
  Merkle root with the member's attestation, was written only on the
  member's node at finalize, and nothing in a catalog-owned graph carried
  it: the share message had no seal fields, the legacy durable metadata
  sync is not attempted, and the catalog's seals cover the root scope only.
  The seal now travels with the share, and the curator keeps it after
  checking it against the share's signature and content; see the upgrade
  table. In an end-to-end test on a local chain the curator's publish
  answered 200 `confirmed`, the asset was minted in the member's namespace,
  and it was in Verified Memory and out of shared memory on both nodes.
- **A shared-memory write by a member the curator has just approved is no
  longer dropped by a receiver whose member list is stale** (#3312): a
  receiver judged an inbound write by the member list in its local
  metadata, which for a member is the curator's metadata as of its last
  refresh. A writer approved shortly before its first write was absent from
  that list until the next refresh landed, and that refresh could lag or
  fail while the write was in flight. The receiver logged `SWM write
  rejected: agent <address> is not allowed for context graph <graph>` and
  answered `agent envelope verification failed` with `retryable: false`,
  so the sender dropped the share and never retried it, although the chain
  roster, which the Sender Key setup and sync authorization already
  consult, held the writer. An unavailable gate authority, a chain read or
  registration binding that failed or timed out, got the same permanent
  answer, so a receiver could not tell an outage from a non-member. The
  write path now takes the second look that sync authorization already
  took on the same miss; see the upgrade table.
- **A public snapshot job no longer fails at the first batch the node's own
  sync admission refuses, and a rerun resumes** (#3318, #3140): on a node
  with one general sync slot and no queue, any other admitted sync holding
  the slot, a Verifiable Memory reconcile pass, an on-connect sync or a
  shared-memory pull, made a batch's refusal come back as a silent
  deferral; the job retried each asset once on the single-asset transport
  with no pause and ended with `Snapshot recovery incomplete`, and a busy
  answer from the source Core was taken the same way. The committed set
  lived in memory, so a rerun started again from the first asset. The job
  now tells a peer's answer from a refusal that says nothing about the
  peer's data, waits out the local refusal as a reconcile pass does, holds
  a busy Core off for 15 s, and skips what the node already holds before
  each batch; see the upgrade table. In a test with the real job and sync
  admission on one slot, a competing sync that held the slot for 20 s
  delayed the job's first batch and the job completed with 12 of 12
  stored, and a job interrupted after half of 20 assets requested only the
  other ten when started again.
- **A query without a Context Graph works again on a node that ran a
  core-cache snapshot job** (#3319, #3140): the trust guard refused such a
  query as soon as any graph on the node carried the core-cache mark, so
  after one such job every unscoped query failed, the daemon's metrics
  counts silently became null, the node UI's cross-partition reads failed,
  and acceptance without a Context Graph was refused too. An unscoped
  query is now evaluated over a dataset without the marked graphs, by the
  store rather than by rewriting the query, so no core-cache evidence is
  returned without acceptance; see the upgrade table. In tests of 24 query
  shapes, each answer over a store with the marked graph withheld equalled
  the answer over a store that lacked those graphs.
- **A restarted owner's first write into its graph is no longer refused
  while the graph catches up** (#3320): after a restart every saved
  subscription is restored unsynced, and a write into a graph that holds
  no content yet is accepted only once a catch-up has proven it synced.
  For a graph registered on chain the first catch-up walks the graph's
  shared-memory lane, which opens only once the node has accepted the
  graph's authority; right after a restart that authority is still being
  read, so the walk asked nobody, the readiness repeat waited its first
  15 s, and the write preflight refused at once with
  `CONTEXT_GRAPH_NOT_WRITABLE`. On a public testnet the owner's write went
  through on a retry 13 to 23 s later. The repeat now runs at once when
  the lane has become active, and a write into a graph the node is
  catching up waits for the proof, up to 30 s; see the upgrade table.
- **A member's share into a named sub-graph reaches the Cores that host
  the graph and the graph's owner, with no direct link** (#3327): a member
  that connects only to Cores sent a share to the graph's GossipSub
  subscribers and its followers, which were the Cores it was connected to,
  and those Cores declined it with `SWM write declined: legacy SWM apply is
  not authoritative for subgraph`: only a subscriber applied a named
  sub-graph of a catalog-owned graph, and a hosting Core does not subscribe.
  Nothing brought the share to the owner, which needs the share itself,
  with the author's seal, to publish the member's asset. A hosting Core now
  applies such a share and serves it to pulls, and the author sends the
  share to the graph's owner as a follower, connecting to it through a
  relay when needed; see the upgrade table. On a devnet of four Cores, with
  the owner and the members on Edges that connect only to Cores, the owner
  held a member's asset about 4 s after the share and published it to
  Verified Memory with the author's seal, and a member added later and a
  restarted member read it.
- **A member of a registered public graph no longer stays unsynced**
  (#3328): from 4667f9f2b on, a member of a fresh registered public graph
  could stay `synced: false`, its writes refused with
  `CONTEXT_GRAPH_NOT_WRITABLE`. Since #3303 the first catch-up installs the
  graph's definition from the chain, and with it the graph's RFC-64
  authority, while it walks; the activation revoked the walk, and the
  readiness repeat did not run again for a registered graph whose walk had
  found its lane active. Separately, a member whose round reached a Core
  while the Core kept the copy of a fresh publication for a StorageACK kept
  that Core's manifest, which names a snapshot the Core never holds and
  drops seconds later, and asked for it in every round for about 10
  minutes. Both are fixed; see the upgrade table. On a public testnet a
  member of a fresh registered public graph was synced after 27 s and every
  member write was held by every node; on a devnet, members that subscribed
  right after the graph's first publish were synced in 32 to 34 s, where
  they were still unsynced after 240 s.
- **A node with a manual RFC-64 peer table no longer shuts out the members
  of the other private graphs it joins** (#3333): the table, which binds
  peers to agents for the selected private graphs of the activation
  config, answered for every graph. On such a node a member of any other
  private graph resolved to no agent, so every catalog operation with it
  was denied: the member's root writes never reached the node, while its
  writes into named sub-graphs, which travel the legacy lane, arrived. In a
  three-node test on a public testnet, with the table on two of the nodes,
  the third node's root writes into a fresh registered private graph never
  arrived; with the fix every member write was held by every node, in the
  private graph as in the two public ones.
- **A member's share made right after a public graph was created no longer
  goes to nobody** (#3368): an Edge that reaches the other members only
  through Cores sent a share to the graph's subscribers, its followers and
  the graph's owner. Right after the graph was created no Core had
  subscribed to the graph's topic yet, and the owner could not be found,
  because the member's first phonebook fetch came back partial and a
  partial fetch started a 30-minute cooldown. The share then went to no
  peer, nothing was logged and nothing sent it again, so the owner and the
  other members never got it. Such a share now also goes to connected
  Cores, a share that reached no peer is logged, a share that reached no
  peer or not the graph's owner is sent again for up to 30 minutes, and the
  first partial phonebook fetch that leaves an owner unresolved is followed
  by the 10-minute cooldown; see the upgrade table. In an end-to-end test
  with two members that never connect to each other, a Core that hosts the
  graph without subscribing to its topic and no owner in the sharing
  member's phonebook, the Core held the share, the other member got it, and
  the owner got it with its author seal once it could be found.
- **The owner of a public graph gets a relay-only member's signed share
  through a Core** (#3371): such a member's share into a named sub-graph
  reached the Cores that host the graph (#3368), and the other members
  pulled it from there, but the owner needs the member's own signed share,
  with the author's seal, to publish the member's asset, and a copy pulled
  from a Core carries no seal. The member's own route to the owner (#3327)
  needs the owner's wallet mapped to a live peer, and on a public testnet
  the phonebook listed only stale peers for the owner's wallet (#3370), so
  the owner never got the share and could not publish the asset. A Core
  that applies such a share now passes it on, unchanged, to the owner's
  node it is connected to, and the owner applies it once, with the author's
  seal, and tells the graph's followers; see the upgrade table. In an
  end-to-end test with two relay-only members and a relay-only owner, a
  Core that hosts the graph without subscribing to its topic, and member
  phonebooks that cannot find the owner, the owner held the member's share
  with its author seal, delivered through the Core, and no member ever
  connected to the owner.
- **A relay-only member's first write into a new graph's sub-graph is no
  longer refused for minutes** (#3375, #3376): a Core starts hosting a
  registered public graph when it signs a StorageACK for it, but nothing it
  held named the owner's node yet, so it found a node to fetch the owner's
  definition from only by trying its connected peers in turn, with retries
  over minutes. In runs on a public testnet the first Core reached the owner
  7 to 52 minutes after the graph was created, and until then a member's
  write into the owner's sub-graph was refused with `SUB_GRAPH_NOT_FOUND`.
  A StorageACK request carries no signature, so the requester cannot be
  trusted as the owner's node on its own. The owner's node now offers each
  Core it is connected to a signed tie, and a Core that verifies it asks
  that node for the definition as soon as it hosts the graph; see the
  upgrade table. The definition is verified as before, and the regular
  retries go on until the definition is held. In an end-to-end test with a
  real chain, where the owner's only write before its publication went into
  the graph's root, the Core held the owner's definition with its sub-graph
  within seconds of signing the StorageACK, and a member that reaches only
  the Core wrote into the sub-graph.
- **An asynchronous share under store pressure answers what became of its
  job** (#3358, #3331): a `swm/share-async` request waited without a bound
  for the queue lock and the store, behind other queue work, so a caller
  could give up while its job was still being admitted, and the job was then
  created and ran all the same; a repeated request waited behind the same
  congested lookup. A store error inside the admission could be answered as
  if nothing had started, although the job could already have been written.
  The admission now has a budget of 10 s, says whether it admitted a job,
  did not, or may have, with the job's id, and a repeated request for the
  same asset is answered from what the node already knows; see the upgrade
  table. In a test on a public testnet with a store write held for 12 s and
  the caller gone, the repeated request got the original job id in 75 ms and
  exactly one job completed, and a competing request was refused after 10 s
  and wrote nothing later.
- **A cold snapshot recovery is no longer cancelled when the graph's chain
  binding is discovered during its first batch** (#3176): the snapshot job
  installed the graph's numeric chain id without its name hash, so the
  discovery of that same binding replaced the subscription record and
  invalidated the job's ownership fence, which ended the job with
  `Snapshot job ownership changed`. The job now admits the complete binding
  before it starts, also for an existing subscription that lacks the hash,
  and rejects a conflicting one.
- **A Core serving the exact-asset stream no longer resets the stream when
  its store is briefly busy** (#3180): a background store queue could
  refuse the metadata read of an exact asset before it started, and the
  responder let that retryable refusal reset the whole stream, verified
  bodies in its cache included. Only that refusal, `STORE_SCHEDULER_BUSY`
  with `not_started`, is now re-admitted, at most twice with short waits
  that the caller can abort, for the initial read and the final source
  fence; persistent overload and other errors still fail the stream.
- **A scoped query no longer times out behind catalog scans it does not
  need** (#3204, #3215): a query that named only an already authorized
  static graph still queued unrelated partition-catalog scans before it
  read, and a query with graph variables waited twice behind bulk imports,
  for discovery and then for its read, so under an import a 2 s query could
  end on its deadline before it started. See the upgrade table.
- **A connection is no longer dropped when the node's health ping meets an
  earlier ping on it** (#3215): the connection monitor of the libp2p
  dependency took the refusal of a second outbound ping stream, a local
  contention, for a failed heartbeat and aborted the connection. It now
  skips its tick while an earlier ping on that connection is still open,
  and treats the refusal as a skip. The change is a patch to the
  dependency, applied at install.
- **Queued publications into a private graph wait less for locks and store
  capacity** (#3253, #3252): admissions, claims, journal writes and catalog
  work of queued publications competed for the same locks and store
  capacity, so publications waited while wallets were free; see the upgrade
  table for what changed. In the test on a public testnet, six wallets, 48
  queued publications and 256 shares into a private graph: all 48
  finalized with exact proof, where the control finalized 47; the median
  from durable acceptance to a terminal job fell from 359 s to 238 s, the
  wait of a free wallet for its claim from 31 s to 7.5 s at the 90th
  percentile, and the time from observed finality to a terminal job from
  42 s to 17 s; the ACK collection tail grew from 14 s to 21 s. The timed
  catalog drain failed; see Known issues.
- **The node UI lists assertions without duplicates and renders graphs
  without stale rows** (#3236): Context Graph tabs refetched recent data,
  assertion counts delayed the visible rows, and a bounded graph read could
  look complete while it left out components or resource details. Several
  UALs or graph pointers could duplicate an assertion in a page, a blank
  node could take different labels in one captured response or collide
  across responses, a detail read could lose confirmed facts to a failed
  refresh, and the graph view disposed shared textures too early on a
  refresh and did not expand disconnected components. In a local browser
  test, 2,999 connected nodes became all 3,001 on expansion. See the
  upgrade table.

### Changed

- **`DKG_SYNC_GLOBAL_MAX_INFLIGHT=1` is for the cold-start soak only**
  (#3258): the soak document in the repository prescribed one sync slot and
  no queue. It now says that the setting is for the soak, and gives the
  defaults for production: 10 running, 20 waiting.
- **Fence events of the legacy shared-memory boundary are logged by
  outcome** (#3250): a promote that waited and was admitted is logged at
  info, and every other fence event at warn, where every event was logged
  at warn.
- **A Verifiable Memory import keeps a newer version it already holds**
  (#3140): a finalization checks the stored assertion version under the
  asset's lock, so a receipt that arrives late cannot replace a newer
  version that a snapshot import stored. The snapshot job's imports carry
  the mode, supplier, snapshot digest, observation time and block anchor of
  their evidence in the asset's metadata.
- **Strict denial is an option of a query** (#3121): a caller of the
  agent's query API may ask for a typed `QUERY_ACCESS_DENIED` where a denied
  or unreadable graph answered an empty result; the bounded route uses it,
  and every existing caller keeps the empty answer. The shared-memory
  admission of a query keeps its canonical metadata proof and authority
  outcomes, so a strict bounded query answers 503 for an unavailable proof
  where a legacy query answers empty, and a proof the chain has not
  confirmed no longer aborts the recovery planning of later graphs.
- **Queued finalization reports its completion where it is established**
  (#3309, #3277, #3295): the queued finalization returns its typed
  execution result, with the local-completion flag set or cleared there,
  and the confirmed-VM observer takes the resolved private scope it is
  given instead of reading it again. Accepted outcomes and the scheduling
  of publications are unchanged.
- **Test and CI plumbing** (#3298, #3299, #3236): the live Blazegraph step
  of CI also runs the scoped-catalog backend tests of the query package and
  the publisher's Blazegraph suite, and the memory-preview browser tests
  are routed with the UI.

### Added

- **A change notice from the owner of a public graph** (#3256): the owner
  tells the graph's followers that the graph changed, and they pull the
  change from it. It carries no data; see the upgrade table.
- **The catalog limits in the operator guide** (#3265): a section "Capacity
  limits" in `docs/use-dkg/rfc64-selected-public-catalog.md` lists the
  limits named under Known issues.
- **Switches for the shared-memory pull changes** (#3258):
  `DKG_SYNC_SHARED_MEMORY_RESERVED_INFLIGHT=0` gives up the reserved slot,
  and `DKG_RECENT_SHARED_MEMORY_PULL_ENABLED=0` turns off the pull of public
  graphs in use.
- **A bounded local SELECT route** (#3121): `POST /api/query/bounded`, with
  `GET` for its ceilings, and the error code `QUERY_ACCESS_DENIED`; see the
  upgrade table and `docs/BOUNDED_LOCAL_QUERY.md`.
- **Entity discovery** (#3126): `dkg entities index` and
  `dkg entities search`, the routes `POST /api/entities/index`,
  `/api/entities/search` and `/api/entities/readiness`, and the
  `entitySearch` configuration block; see the upgrade table and
  `docs/ENTITY_DISCOVERY.md`.
- **Public graph snapshot recovery** (#3140): the Core protocol
  `/dkg/10.0.0/public-graph-snapshot/1`, the administrator route
  `POST /api/context-graph/snapshot-sync`, the agent method
  `syncPublicGraphSnapshot`, and the query option `chainEvidenceMode`
  (`rpc-only` or `core-cache`) on `/api/query`, the bounded route and the
  entity routes, which echo it; see the upgrade table and
  `docs/sync/public-core-snapshot-recovery.md`.
- **A persistent prepared-content cache for Cores** (#3170): the
  `preparedContentCache` configuration block; see the upgrade table and
  `docs/sync/prepared-content-cache.md`.
- **An opt-in bulk transport for public graphs** (#3199):
  `DKG_PUBLIC_SNAPSHOT_BULK=1`, the protocol
  `/dkg/experimental/bulk-graph/1.0.0` and `transport: "bulk"` on the
  snapshot job; see the upgrade table and
  `docs/experimental-bulk-snapshot.md`.
- **Publisher claim diagnostics** (#3253): the histogram
  `dkg.store.scheduler_operation_duration_ms`, the opt-in
  `async_publish_claim_trace` log under `DKG_ASYNC_PUBLISH_TRACE=1`, and a
  section on publication latency and store pressure in
  `docs/use-dkg/async-publisher-wallets.md`.
- **`DKG_SYNC_CONTROL_PLANE_RESERVED_INFLIGHT`** (#3302): set to `0`, it
  gives up the reserved slot of the curator metadata refresh.
- **Typed refusals of a write into an unknown sub-graph and of an async
  publish of another node's asset** (#3306, #3307): HTTP 400
  `SUB_GRAPH_NOT_FOUND` and 409 `ASYNC_PUBLISH_FOREIGN_AUTHOR`, where both
  answered 500.
- **Admission evidence for asynchronous shares** (#3358): the error code
  `PROMOTE_ADMISSION_UNAVAILABLE` with `admissionOutcome`, `phase` and, when
  a job may exist, `jobId` and `statusPath`; `observedAdmission` on the 409
  for a known job; and the opt-in `async_promote_admission` log under
  `DKG_ASYNC_PROMOTE_ADMISSION_TRACE=1`. See the upgrade table and
  `docs/api/async-share-admission.md`.
- **A pending catalog handoff on share answers** (#3363): `catalogHandoff`
  on the answers of the synchronous share and of a one-shot create with a
  share, the log event `knowledge_asset_share_catalog_handoff_pending`, and
  the handoff lines in the output of `dkg ka share` and
  `dkg ka create --share`; see the upgrade table.
- **A relayed share protocol** (#3371): `/dkg/10.0.1/swm-update-relayed`,
  on which a Core passes a member's signed share to the owner of a public
  graph; see the upgrade table.
- **A descriptor repair route for node administrators** (#3365):
  `POST /api/knowledge-assets/<name>/vm/repair-descriptor`, which verifies
  only unless `dryRun: false` is sent; see the upgrade table and
  `docs/operations/published-descriptor-repair.md`.

## [10.0.24] - 2026-10-14

A patch for queued publications into private Context Graphs. A queued
publication into a private graph stayed non-terminal for minutes after its
transaction was final. It waited for the placement of its asset in the
author's catalog, behind the placements before it, and each placement read
and verified the whole catalog three times and told peers about the new head
while it held the catalog lock. The publication is now terminal once
finality is observed, the verified content is stored and the placement is
recorded and requested. A placement no longer reads and verifies the whole
catalog for each asset, and peers are told about a new head outside the
catalog change. A publication also no longer waits, behind work of other
graphs, for the retirement of the marker its share left. A new asset for a
full author catalog is refused once and reported; its placement was retried
for ever. After a start, a chain index that could not start is started
again, a graph whose reconcile pass was refused or overtaken is asked again
within seconds, and the checks of saved subscriptions no longer take the
node's whole chain request budget. Reads that prove a graph's registration
state no longer keep a transaction waiting until its deadline. A read made
with an agent token is authorized against the Context Graph it asks about,
and a node serves its `ontology` graph only once every binding in it is
classified. Random-sampling proof and challenge transactions are sent with
more gas headroom, a vector search over Working Memory covers the asking
agent's own entries, and a member whose metadata fetch failed right after a
live approval no longer needs a restart, which fixes a 10.0.23 known issue
(#3109).

This release also fixes what a community report found between Edge nodes
(#3198). An asset whose text holds a tab no longer blocks its author's
catalog, and a node on Blazegraph accepts catalog rows with dates and
numbers. A share into a sub-graph reaches the peers that follow a public
graph through a relay, and a request to such a peer no longer fails when its
dial ends in a closed connection. A new subscription to a public graph asks
every peer it selected, gets the graph's definition and reports synced
within seconds. An Edge keeps its relay reservations on the relays its
network lists.

An Edge node can now hand its EVM signing to an external signer, so that it
holds no operational private keys; this is off by default (#3177).

**No smart-contract, ABI or deployment registry changes.** Message formats
are unchanged; a node now announces only the newest head of a catalog
(#3130) and runs the libp2p identify push protocol (#3145). A catalog
projection may now hold a literal with a tab or another control character;
a node on an earlier version does not apply a catalog head with such a row
(#3209).

### Upgrading from 10.0.23

| Change | Impact | Action |
| --- | --- | --- |
| A queued publication into a private Context Graph is terminal before its catalog placement has run (#3127) | The job is terminal once finality is observed, the verified content is stored and the placement is recorded and requested. The author's catalog can list the asset later. A synchronous publish no longer waits for a placement attempt either. Placements that are still owed are counted as `pending`, with `oldestPendingAgeMs`, under `rfc64Catalog.finalizedPrivatePlacementQueue` in `GET /api/status` | None. Read `pending` to see whether placements are still owed |
| A new catalog head is delivered after the catalog change, and only to peers the node's own policy admits (#3130) | The warn line `RFC-64 catalog head announce failed for F/T peer(s)` keeps its text, but `T` counts eligible peers only, and a head with no eligible peer writes nothing at warn level. Peers that the policy check could not answer for get a warn line of their own, `RFC-64 catalog head delivery could not check U/T peer(s) ...`. `rfc64Catalog.catalogHeadDelivery` in `GET /api/status` counts hand-offs and peers by outcome since the node started | None. A refused peer no longer counts as a failed one. `uncheckedPeers` growing while `deliveredPeers` stands still means the policy check answers for nobody |
| A new asset for a full author catalog is refused once, parked and reported (#3143) | The asset is published and finalized as before. Its placement is no longer retried at intervals of up to 60 s. The node writes a `catalog_full` warning when a catalog first refuses and then at most one an hour, for a refused placement and for a refused share-time projection each on its own, and counts `scopesAtCap` and `parkedPlacements` under `rfc64Catalog.authorCatalogCapacity` in `GET /api/status`. `catalog_private_repair_failed` and `catalog_repair_failed` are not written for this reason. A parked placement still counts as owed in `finalizedPrivatePlacementQueue` | Watch `authorCatalogCapacity`. The change adds no capacity; see Known issues |
| A node keeps the verified state of its author catalogs in memory (#3133) | At most 64 catalog scopes (one author in one graph) and 96 MiB in all, least recently used first out. Nothing is persisted. The first placement into a catalog after a start reads and verifies the whole catalog, as every placement did | None. `DKG_RFC64_CATALOG_MUTATION_MEMORY=0` switches the memory off; see `docs/use-dkg/run-node.md` |
| The wait of a queued publication after finality is logged and shown in status (#3120, #3136) | Two new log lines: `async_publish_post_finality`, one per finalized queued job, at info when the wait after finality is 10 s or more and at debug otherwise, and `rfc64_catalog_placement_wait` for a catalog placement that takes 5 s or more. New block `rfc64Catalog.finalizedPrivatePlacementQueue` in `GET /api/status`. The execution, recovery and placement lines of one job carry `[from:<jobId>]` | None. The lines and the block are additive |
| A vector search over Working Memory covers the asking agent's own entries (#3150) | The local vector store is migrated at start, and its existing rows are kept. Working Memory embeddings written before the upgrade have no recorded writer and no longer appear in an agent's vector search. Shared Working Memory and Verifiable Memory keep their graph-wide scope | None. A search by the node operator still reads the embeddings that have no recorded writer |
| Random-sampling transactions are signed with a higher gas limit (#3117, #3122) | A proof is signed with its gas estimate plus 50 %, where it had no headroom, and a challenge creation with its estimate plus the larger of 50 % and 2,500,000 gas, where it had 50 %. Unused gas is refunded, but the wallet must hold the limit times the fee cap before the transaction is accepted: about 2.83M gas for a challenge creation, where it was 0.49M. A creation that still runs out of gas burns its whole limit | None for a funded wallet. The wallet that signs random-sampling transactions must be able to pay the higher limit up front |
| A chain index start that cannot complete for now is tried again (#3116) | The start is repeated after 5 s and then at doubling waits of up to 60 s, until the index attaches. The node logs `[chain] one-log chain index start deferred (retrying, next attempt in 5s): <error>` once, says every 30 minutes that the start is still deferred, with the latest failure, and logs once more when the index comes up. A line that begins `[chain] one-log chain index disabled:` is still written for a failure another attempt cannot change | None. A node that logged the `disabled` line for a transient failure no longer needs a restart to get its index |
| A Verifiable Memory reconcile pass that was refused locally or overtaken is asked again (#3123, #3135) | Two new info lines: `VM reconcile for "<graph>" is waiting for local RPC admission; asking again shortly: <the refusal>` and `VM reconcile for "<graph>" was overtaken by a change to the graph's subscription or binding; asking again shortly`. For these two causes the warning `VM reconcile for "<graph>" failed; retrying on the periodic sweep: ...` is written only once asking again has stopped; a graph is asked again within a window of five minutes | None. No setting is added |
| The checks of saved subscriptions that the activation cap left dormant are paced after a start (#3119) | On a node with several hundred saved subscriptions that the chain does not confirm, the last one is checked about three quarters of an hour after the start, where it was a few minutes. A graph the chain confirms waits for the rows before it only when its saved row has no chain id and nothing asks for it: 44 minutes in the measured run, where it was 3. One `WARN` summary when a pass has no row left, and every five minutes while it runs, replaces one `WARN` per row; the per-row line is written at debug level. A row whose chain id the chain does not know shows as `deactivated` on `GET /api/context-graph/subscriptions` at once | None. No setting is added and no saved row is changed. An explicit subscribe does not wait for these checks |
| A missing asset version view names the chain endpoints that failed (#3099, #3106) | `GET /api/status` gains `chain.versionSnapshot`. The recovery deferral, the conflict of an exact-asset fetch (`Knowledge Asset <ual> has no coherent on-chain version snapshot: <why>`, the HTTP 409 body of the operator asset fetch) and the Verifiable Memory refresh check (`no coherent chain view confirms the copy: <why>`) end with the cause: each endpoint that gave no view, by its position in the configured list and its host. The `remains pending` warning is logged once per asset when a reason appears or changes, then as one summary per reason every 5 minutes | None. The earlier text is the start of each message. A line that begins `Operator action needed:` names an endpoint to fix or replace |
| A subscribe or unsubscribe that fails on an authority outage returns an operation id (#3151) | The response carries an operation id, and exactly one server log line matches it. The subscription error code, the generic response body and the retry headers are unchanged | None. Use the operation id to find the line in the node's log |
| A slow identity probe is retried once before the peer is suppressed (#3154) | A probe that ends on a transport deadline is retried once with a response deadline of 15 s, where the first deadline is 3 s. Later suppression of that peer is capped at 3 s while it has an open connection. The validation of the signed proof, quarantine and the back-off for disconnected peers are unchanged | None |
| A failed asynchronous share reports the transition that was stored (#3155) | The worker takes the terminal or retrying transition of a failed attempt from the write that stored it, where it read the job's outcome in a separate step that could fail or see a later attempt. Bookkeeping that could not be resolved is reported as uncertain, not as a fatal failure. The operator diagnostics and the documentation (`docs/use-dkg/knowledge-asset-lifecycle.md`) are updated with it | None |
| The `commit` of a node built from source can end in `-dirty` (#3153) | `GET /api/status` reports `<commit>-dirty` for a build from a checkout with local changes or untracked files. A release slot in which the git updater has set stale package copies aside counts as such a checkout (#3169). `commitShort` carries no suffix. Nodes installed from npm are not affected | None. Tooling that compares `commit` between nodes should compare `commitShort` or strip the suffix |
| The managed Oxigraph store reports its retained write-ahead log; a maintenance reopen is available and off by default (#2571, #3195) | By default nothing changes except new log lines. A managed store (`store.backend: oxigraph-server`) keeps its write-ahead log for as long as the store process runs. The node measures it once a minute and writes `[oxigraph] <size> of write-ahead log is retained and it grows until the store is reopened; the maintenance reopen is off. ...` when the log first reaches 4 GiB and again each time it has doubled. The reopen runs only when `store.options.walRestartThresholdBytes` is set to a positive integer, a size in bytes; any other value is ignored with a log line. With it on, the node refuses all store work once the log reaches that size, waits for the work in progress, reopens the store and then leaves it alone for an hour. In our tests one cycle refused store work for about 75 to 95 seconds, and store-backed API calls answered 503 with `outcome: "not_started"` meanwhile. Apart from the log: an update that runs past its client deadline (`store.options.clientTimeoutMs`, 30 s by default) now restarts the managed store, as a query already did, which interrupts the writes in progress on that store | None. Operators of long-running nodes with a managed store may set the option, or restart the node when the report appears; see `docs/use-dkg/storage-sparql-http.md`. Retry an interrupted write under the same Knowledge Asset name or idempotency key |
| A read made with an agent token is authorized against the Context Graph it asks about (#3172) | Daemon read routes check a request made with an agent token against the Context Graph it names. A request for a graph that agent may not read answers 403, `Not authorized to read this context graph.` When the node cannot establish the answer it answers 503 with `Retry-After` and the code `CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE`, and the request can be sent again. A listing of publisher jobs made with an agent token names its Context Graph: `contextGraphId` on `GET /api/publisher/jobs`, `--context-graph` on `dkg publisher jobs`. The node operator's token and a node with authentication disabled read as before | Integrations that read with agent tokens should expect 403 where a graph is outside the agent's access, and should name the graph when they list publisher jobs |
| The `ontology` graph is served to peers only when every Context Graph binding in it is classified (#3157) | A node whose `ontology` graph holds bindings that it cannot classify from its own data does not serve that graph to peers (sync, changelog sync, remote queries) after a start, until later passes have classified them against the chain, at most 16 new bindings a pass. On test nodes that took from one minute to about three hours. A pass that fails or is cut short closes the graph again, and there is no time limit. The node warns at start `Not serving the ontology graph to peers until the context graph metadata relocation reaches every candidate`. After a pass that left some it logs `Context graph metadata relocation is incomplete: <n> deferred, <m> unclassified candidate(s)`, where it logged `Context graph metadata relocation stopped early: ...`. It logs `Context graph metadata relocation reached every candidate; serving the ontology graph to peers again` when it serves again. Other graphs are served as before | None. If the last line does not come, restore the node's chain reads; see `docs/use-dkg/run-node.md` |
| A publication waits one second at most for the retirement of its Shared Working Memory marker (#3179) | `tailLegacySwmRetireMs` on the `async_publish_post_finality` line now shows what the publication waited: the retirement when it ended within a second, about one second otherwise. The retirement goes on after that and is repeated when it did not get its turn. New lines: `Legacy SWM boundary retirement <asset> did not get its turn; repeat <n> in <s> s` and `Legacy SWM boundary retirement <asset> ended on repeat <n>: <outcome>` at info, and `Legacy SWM boundary retirement <asset> is not repeated any more (<reason>); its marker stays until the asset is published again` at warn | None. No setting is added |
| Reads that prove a graph's registration state take turns with other chain requests (#3194) | In the foreground class of the node's chain request budget, such a read and an ordinary request take turns when both are waiting, and background work may take one turn between them, within its own budget. When only one of the two kinds is waiting, admission is exactly as before. A transaction no longer waits out its 10 s deadline behind such reads. Beside one ordinary read a second, a pass of such reads takes about 10 % longer | None. No setting is added, and the budget itself is unchanged |
| A deadline spent waiting for the node's own request budget is reported as local capacity (#3171) | The line `<step> waited <n>ms for local RPC admission and was not sent` now reads `<step> exhausted its <n>ms deadline waiting for local RPC admission with no endpoint request in flight`. It is also written when earlier requests of the same step had been answered; that case read `<step> timed out after <n>ms` and counted against the endpoint. Its error code is `RPC_REQUEST_GOVERNOR_QUEUE_FULL`. `GET /api/status` gains `chain.rpcRequestTiming` and `chain.rpcRequestGovernor` | None. Tooling that matches the old text should match `for local RPC admission`. To size the budget see `docs/use-dkg/rpc-request-budget.md` |
| Chain adapter initialization accepts a missing optional Hub contract only when the Hub says it is missing (#3162) | A lookup of an optional contract that fails for another reason (a timeout, a throttled endpoint, an answer the node cannot decode) fails the initialization, and the next caller starts it again. 10.0.23 went on without that contract. The default endpoints of the three main networks answer a missing contract in the form the node accepts | None on the default endpoints. A node on another provider that does not finish its chain initialization after the upgrade needs an endpoint that passes on the Hub's revert data |
| A refused query that only aggregates answers one row (#3181) | A `SELECT` whose projection holds only aggregate calls, for example `SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }`, answered no row when the node refused the read, or when the view resolved no graph. It now answers the one row such a query has over no data: 0 for `COUNT`, `SUM` and `AVG`, an empty string for `GROUP_CONCAT`, unbound for `MIN`, `MAX` and `SAMPLE`. Other queries keep the answer without rows | None. A client that took "no row" from a count for "refused or empty" should read the value |
| A node runs the libp2p identify push protocol (#3145) | A node announces a change of its protocol list to the peers it is connected to. A requester whose record of a connected peer lacks the sync protocols asks that peer directly before it passes it over: a probe of at most 3 s a protocol that sends no application data. A peer on an earlier version does not take the push and is probed the same way | None |
| A Core that serves the batch stream answers a request it cannot serve with a refusal (#3137) | `ASSET_MISSING`, `DENIED` or `BUSY` on the stream, where the stream was reset. The codes exist in 10.0.23, so a requester on that version reads them. New lines on such a Core: `Exact batch responder refusal stage=<stage> code=<code>` and `Exact batch inbound opened peer=<suffix>` at info, and `Exact batch inbound failed peer=<suffix> stage=<stage> error=<name> ...` at warn, where `<suffix>` is the last eight characters of the peer id | None |
| Catalog status keeps a promised head pending (#3161) | `phase` under `rfc64Catalog.contextGraphs[]` in `GET /api/status` reads `known-incomplete`, where it could read `complete`, while a head that a peer promised is not applied. `expectedCatalogHeadDigest` is null when two heads compete at one version | None. Tooling that waits for `complete` can wait longer, for a state that was not complete before either |
| Every assertion write records an `AssertionWritten` activity (#3164) | Seven rows or more for each write in the Context Graph's `_meta` graph, in the same insert as the payload. Assertion history gains `written` events; the lifecycle state is unchanged | None. `metadata.provenanceEvents: false` leaves them out, as it does the other lifecycle events |
| The dashboard shows `Node unavailable` when its node does not answer (#3160) | The demo data that filled the dashboard after failed status checks is gone. The view replaces every route until the page is reloaded | None. Use **Retry connection** once the node answers again |
| A `cg-shared-v1` catalog projection may hold a literal with a tab or another control character (#3209) | Such a literal had no form the projection check accepted, so an author that shared an asset with one could not publish its catalog row, nor any later row for that graph's root. A node on an earlier version does not apply a catalog head that contains such a row; it did not receive these rows before either. Merkle leaves and roots are unchanged | Upgrade the nodes that should receive such assets. An author with a stuck row publishes it with its next share into that graph's root; a restart alone does not |
| A receiver accepts a catalog row when its store returns a literal in its own lexical form (#3209) | A node on Blazegraph refused a row with a whole-second `xsd:dateTime`, an integral `xsd:double` or `xsd:float`, or a short `xsd:duration`, with `catalog reconciliation failed ... cause=NQUADS_BYTE_LIMIT_EXCEEDED` or `exact SWM post-read differs`, and the graph stayed at `catalog-reconciliation-failed`. The read-back is now compared in the canonical term form | None. A graph that was stuck applies the rows with the next catalog head it receives |
| A share into a public Context Graph also goes to the peers that follow the graph through a relay (#3208) | A peer that asked this node for the graph's shared memory or for its catalog heads is a follower for 30 minutes and is sent each share directly, also over a relayed connection that has at least 16 MiB and 5 minutes of its allowance left. The fan-out line gains `followers=<n>`; `GET /api/peer-info` reports `allowance` for a relayed connection | None |
| An Edge keeps its relay reservations on the relays its network lists (#3206) | A node with a relay list no longer reserves a slot on a relay outside it, and its circuit fallback tries every listed relay within the time the first four took. New line at info, at most once per peer in 10 minutes: `Relay reservation skipped: peer=<suffix> offers a relay but is not in this node's relay set`. While a slot is free the node keeps looking for a relay, as it did before whenever it was short | None for an Edge. An operator of listed relays restarts at most one of a network's listed relays at a time, so that no Edge is short of relays |
| A subscribe asks every peer it selected for the graph's shared memory (#3205) | A catch-up job fetched from three peers and ended the rounds of the others without a request. It now waits for the metadata pool, at most ten seconds a transfer. A new subscription of a public graph that is not registered on chain reports `synced` within seconds where it stayed unsynced, and its first write is accepted. One job sends more metadata requests than before | None |
| The peer that served a graph's seed is asked first for its definition (#3212) | For a public graph that is not registered on chain. An empty answer from a peer that does not hold the graph is logged as `Peer <suffix> holds no definition of "<graph>"` at info, where it read `Rejected curator metadata snapshot ... missing an unambiguous public definition` at warn | None. Tooling that counted the warning sees fewer of them |
| A sender's Sender Key epoch for a private graph is replaced once after the upgrade (#3203) | One setup message per recipient, once per graph and sender agent, the first time the node shares into the graph. Shares that overlap get consecutive message indexes | None |
| A catch-up job waits for the graph's policy to become active (#3217) | Once per job and for at most 10 s, only for a graph whose public policy the node has accepted and not yet activated. New line at info for a job that waited: `Catch-up for "<graph>": the selected SWM lane became active after <n> ms`, or `is still not active after <n> ms` | None |
| An Edge node can sign its EVM transactions with an external signer (#3177) | Off by default: without a `chain.signer` block nothing changes. With `chain.signer.type: "remote"` the node signs through standard Ethereum JSON-RPC (eth dialect, Web3Signer-compatible, or Clef) over HTTP(S) or a unix socket, verifies every result and retries nothing; it still builds, records and broadcasts every transaction. Author and payer keys can both live in the signer. With a signer, the Core role, `publisher.enabled` and the mock chain are refused at start, and admin-key operations and `dkg set-ask` fail with an explicit error. `POST /api/agent/register` accepts `address` for an agent whose key the signer holds | None, unless you want it: see `docs/use-dkg/external-signer.md` |
| The query-catalog read can be limited to one catalog and answers up to 2 MiB (#3235) | `POST /api/profile/query-catalog/read` accepts `catalogSlug` (a nonempty string of at most 512 characters; anything else answers 400 `QUERY_CATALOG_INVALID_FILTER`) and then reads that catalog only. The serialized response limit is 2 MiB, up from 1 MiB, because the response carries canonical items and legacy bindings together | None |

### Known issues

- **RFC-64 catalog replay loop**: replays that come back incomplete repeat on
  every reconnect. Keep `rfc64Catalog.rollout.killSwitch` on wherever it is
  set.
- **A node updated from git can report its build as `-dirty`** (#3169): a
  source build is reported as `<commit>-dirty` when its checkout holds
  untracked files, and the git updater can leave an untracked folder in
  a release slot by itself, when it sets stale package copies aside. No
  tracked file differs from the commit in that case, and the updater
  keeps working. Nodes installed from npm are not affected.
- **An author's catalog for a Context Graph holds 1,024 assets** (#3134): the
  catalog is one signed bucket of at most 1,024 rows. A further new asset
  of that author in that graph is published, finalized and stored as
  before, but the catalog does not list it. Its placement is refused once
  and parked, and the node reports it: a `catalog_full` warning when a
  catalog first refuses and then at most one an hour, for the placement
  and for the share-time projection each, and
  `rfc64Catalog.authorCatalogCapacity` in `GET /api/status`. A newer
  version of an asset the catalog holds is still placed, and a removal
  frees a row. A member on the default configuration keeps receiving such
  assets, with a delay: in a test on a public testnet a member of a
  private graph with 1,050 assets from one author held all of them, and in
  later tests on that graph a further verified asset reached the member
  hours after its confirmation. By the receiver's rules, a member that
  takes a private graph through catalogs stops receiving an author's
  updates once that author's catalog cannot list one of the author's
  finalized assets; this is read from the code and was not reproduced.
  Capacity beyond one bucket is tracked in #3134.
- **Under a burst of publications the author's catalog can trail them by
  minutes** (#3128): a publication no longer waits for its placement, and
  placements still run one at a time, in a fixed order. In a test on a
  public testnet with the catalog at 700 to 880 rows one placement took 6
  to 21 s at the median, and the catalog trailed a burst of 60
  publications by up to about five minutes in one run and by under 20 s in
  another. `pending` and `oldestPendingAgeMs` under
  `rfc64Catalog.finalizedPrivatePlacementQueue` in `GET /api/status` show
  the backlog.
- **A finalized publication into a private graph can stay out of the
  author's catalog** (#3128): a publication is terminal once its placement
  is recorded, and in three cases, all older than this release, a
  confirmation ends with nothing recorded. The catalog lane cannot be
  resolved at the confirmation, which is logged as
  `RFC-64 catalog authority was unavailable`; the graph has no catalog
  lane at that moment, which writes no line; or the write of the placement
  marker fails, which is logged as
  `finalized-private placement was not recorded, so nothing owes it`. The
  asset then reaches the catalog only through the projection that its
  share requested, which the node retries when it fails. A fourth case
  concerns one version: when an assertion is re-opened for editing twice
  while the placement of its published version is still queued, and the
  node then restarts, that version cannot be placed. Every attempt writes
  `catalog_private_repair_failed` with `kind: integrity` and
  `stage: seal`, at most once a minute, and the placement stays counted
  in `pending` until the catalog holds a later version of the asset. Both
  are tracked in #3128.
- **A head replay to a peer that connects during a burst of publications
  can be rejected** (#3129): a replay is rejected when a catalog change
  overlaps it, before its snapshot or while it is sent, and during a burst
  that is most replays. The requester asks again. Such a peer converges
  when the burst pauses, through a later replay or the next delivered
  head.
- **A queued publication can still wait several seconds after finality on a
  node with peers connected** (#3128): the wait in the retirement of the
  asset's marker is gone (#3179). In the test of that change on a public
  testnet, what was left was the clear of the published asset's shared
  graph, 0.6 to 1.5 s at the median and about 10 s at the most, the
  lifecycle stamp, up to 2.9 s, and the admission of the recovery turn, up
  to 5.8 s. With no peer connected a publication waited 0.9 s at the median
  after finality. The fields `tailPublishedGraphClearMs`,
  `tailLifecycleStampMs` and `recoveryAdmissionMs` of the
  `async_publish_post_finality` line show them (#3136). There is no fix yet.
- **After a start a node may not serve its `ontology` graph for hours**
  (#3157): a node whose `ontology` graph holds Context Graph bindings that
  it cannot classify from its own data keeps the graph from peers until it
  has classified them against the chain, at most 16 new bindings a pass. On
  test nodes that took from one minute to about three hours after a start,
  longest on a node whose store was under pressure. There is no time limit:
  a node whose chain reads keep failing does not serve the graph. A peer
  that asks is told to try again later, and other graphs are served as
  before.
- **Under load a subscriber of a public Context Graph may hold a newly
  verified asset later than before** (#3179): a publication no longer waits
  for the retirement of its marker, so a publish job ends sooner. In tests
  under load on a public testnet a subscriber held newly verified assets
  later, counted from their chain confirmation, than without the change. The
  assets arrived in every run.
- **The write-ahead log of a managed Oxigraph store grows until the store is
  reopened** (#2395): the maintenance reopen is off by default, so only a
  restart of the node or a recovery of the store truncates the log. In our
  tests the log grew by 0.25 to 0.6 GiB an hour on nodes with a light write
  load, and by 2.9 and 4.9 GiB an hour on two nodes under a mixed publish
  and sync load. A large log takes disk space and lengthens the next start,
  which replays it. The node reports the log from 4 GiB on. Restart the node
  at a time of your choosing, or set
  `store.options.walRestartThresholdBytes` and accept about a minute and a
  half of refused store work for each cycle.
- **A subscriber of a public Context Graph can receive a new asset minutes
  late** (#3052): while a node applies a catalog update for a graph it
  refuses Shared Working Memory writes for that graph. A sync round that
  overlaps the update writes none of the snapshots it fetched, and the node
  does not pull that graph again at once: the assets arrive with a later
  round or through the catalog, in our tests 6 to 7 minutes after they were
  shared. An asset that was finalized in the meantime is then fetched on its
  own, and those fetches can fail and be retried minutes apart: on a graph
  of a few hundred assets that was being published to, single assets took up
  to 15 minutes. Nothing is lost, and this is not new in this release.
- **A member that restarted before its empty private graph was proven ready
  stays not ready** (#3109): the readiness proof of an empty registered
  private graph now runs again when the member's copy of the metadata
  becomes authoritative (#3108). A node that restarted after that moment and
  before the proof succeeded keeps the graph subscribed and not writable
  until the member subscribes again or content arrives. Members that reached
  this state on an earlier version are in the same position after the
  upgrade. Subscribe again.
- **A read by a newly approved member of an unregistered private graph can
  answer a retryable 503** (#3064): before it reads such a graph, the
  member's node has to accept a proof that the graph's name is not
  registered on chain. One slow or discarded run of that proof no longer
  fails a read (#3074), but in the seconds after an approval a read can
  still answer 503 with `CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE`. Send the
  read again.
- **A member of private graphs that are not registered on chain reads the
  chain much more often than other nodes** (#3064, #3184): the node proves
  very often that the name of such a graph is not registered: one periodic
  refresh asks the chain about every such graph on each pass. These reads no
  longer keep a transaction waiting until its deadline, because such a read
  and an ordinary request now take turns when both are waiting (#3194), and
  a read that accepts bounded freshness no longer adds scans of its own
  (#3183). The reads themselves are as frequent as before. They still use a
  large part of the node's chain request budget, up to every other permit
  when ordinary requests are waiting, so other chain work on that node is
  slower.
- **Recovery through the batch stream depends on the Cores that serve it**:
  only Cores with the switch set serve the stream. A Core that is busy
  answers `BUSY` and is asked again after a short pause, and a stream that
  breaks is opened once more with the same Core (#2979, #2987); a stream that
  stalls without closing is not detected. After a busy attempt, and after a
  broken one on a Core that has already served the graph, the Core keeps its
  turn, but between two stream attempts the node can probe peers without the
  stream. Each such probe is bounded to two minutes while a stream-capable
  Core is connected, three times out of four (#2978), and large assets still
  take minutes each there. Serve the stream from more than one Core that
  holds the graph.
- **The catalog of an unregistered private graph can stay unverified on a
  member** (#2993): after the approval, data and reads reach a member Core
  within seconds and a member Edge after about a minute, but the member's
  catalog status reaches `complete` only after about eight minutes on a
  Core and may not reach it on an Edge, because the curator gives up its
  replay to the approved peer before the member is ready. Delivery and reads
  do not depend on it. These timings were measured before #3036, which
  retries an incomplete private catalog within a short budget; they were not
  measured again.
- **A node on an earlier version does not learn the protocols a peer
  registers after their connection opened** (#2854): a node on this release
  announces such protocols to its connected peers, and it asks a connected
  peer directly before it passes the peer over (#3145). A node on 10.0.23 or
  earlier does neither. It learns a peer's protocols when the connection
  opens, and two such nodes that connected before either had registered its
  handlers recover when they reconnect, as before.
- **A member added to a private Context Graph only by wallet address does not
  receive its Shared Working Memory until it joins** (#2862): the member needs
  the graph's metadata, which the curator sends on an approved join request.
  Have the member send a signed join request; a pre-authorized member is
  approved automatically.
- **A restarted member Edge may not reconnect to its private graph's curator
  Edge if the curator is unreachable** (#2865): approval now carries a
  validated listener hint and recovery retries the curator connection
  (#3058). This does not make an unavailable curator reachable. If automatic
  discovery cannot establish the connection, connect to a reachable curator
  multiaddr with `POST /api/connect`.
- **Copies already stale before the upgrade may wait for another update**
  (#2866): the update lane initially replays about 500 blocks. Older stale
  copies, and refresh targets given up after 24 hours, need the next update
  or an explicit asset fetch. The rate-limited backfill is not in this
  release.
- **The successor of an abandoned shared update draft is shared under the same
  number** (#2964): peers' share gate, the RFC-64 catalog and curator
  confirmation (`swmAwaitCuratorAck`) do not replace a draft with another of
  the same number, so peers may keep showing the earlier draft until the
  update is published, and the replacement replaces the private payload
  sealed under that number.
- **A catalog authority refresh can wait for the next five-minute pass on a
  node with constant store writes** (#2968): a refresh that is composed while
  the node's authority facts change is composed again, up to six more times
  within about four seconds. On a node whose unrelated writes never pause,
  every attempt can be discarded, and a newly approved member then receives
  the catalog only after the next periodic pass.
- **Some lifecycle pointer stamps are still only logged when they fail**
  (#2962): the Verifiable Memory stamps after a confirmed publish, and the
  shared pointer stamp of `publishAsync` between its share and its publish.
- **A share from one member of a public graph to another member it has no
  connection with is not delivered** (#1611, #3211): the owner receives it
  and nothing carries it on. Members that reach each other only through the
  owner's relays are in this layout.
- **A request over a relayed connection still sets up a second circuit that
  is closed at once** (#3211): the request then goes out on the open
  connection (#3216), but each one costs a circuit on a relay.
- **A subscriber that does not get a graph's definition is not asked again
  until the next subscribe call** (#3207): when no connected peer holds it,
  or the request fails for a reason other than the one #3216 removes.
- **A subscription to a public graph without content stays unsynced when one
  of the peers it asked failed in transport** (#3207): such a graph is marked
  synced only when every asked peer answered, and the job is not repeated.
  It becomes synced when content arrives or with the next subscribe call;
  until then a write answers `CONTEXT_GRAPH_NOT_WRITABLE`.
- **Blazegraph can return the delete character U+007F as another character**
  (#3209): a catalog row whose literal holds it is refused on such a node.
- **Overlapping first shares into a private graph set up one epoch each, and
  a recipient that misses more than 64 shares of an epoch refuses the later
  ones until the epoch is replaced** (#3202).
- **A catalog filter given a slug as a read returns it finds nothing when the
  slug needed encoding** (#3235, #3239): a read returns a catalog's slug
  percent-encoded, as its IRI stores it, and the filter encodes the value
  again. Slugs made from a name by the node (`[a-z0-9-]`) are not affected.
  Pass the slug as it was written.

### Fixed

- **A queued publication into a private Context Graph is terminal once its
  catalog placement is recorded** (#3081, #3127): a confirmed publication
  into a private graph stayed non-terminal until the first attempt at
  placing its asset in the author's catalog had ended. Placements run one
  at a time on a node, so a job waited behind the placements of the jobs
  before it, for work that does not decide whether the publication
  succeeded. The job is now terminal once finality is observed, the
  verified content is stored, the placement marker is stored and the
  placement is requested. The catalog supervisor owns the attempt, its
  retries and its drain at shutdown as before, and a marker that was not
  placed before a restart is placed after it. A synchronous publish answers
  at the same point. A recovery pass finalizes every proven job, where each
  waited behind the placement of the one before it, and the finalize of a
  held failed job no longer keeps the queue's node-wide claim lock while a
  placement runs. In a test on a public testnet, with one private graph,
  queued publications three at a time and the author catalog at 700 to 880
  rows, a burst of 60 publications took 1,313 s on the previous code, and a
  publication waited 816 s at the median after finality (1,122 s at the
  90th percentile). That run was the bad case, in which one placement held
  the catalog lock. With this change and #3133, #3136, #3141 and #3143 the
  same burst took 430 to 630 s, and a publication waited 2.7 to 9.8 s at
  the median (5.6 to 21 s at the 90th percentile). In a later run with
  #3130 as well, 30 publications into a full catalog all finalized,
  waiting 0.8 s at the median after finality (1.9 s at the 90th
  percentile, 3.8 s at the most).
- **A catalog placement no longer reads and verifies the whole catalog for
  each asset** (#3072, #3081, #3133): placing one confirmed asset read and
  verified the whole applied catalog twice, for the coverage check and
  again under the catalog lock, and verified every row a third time while
  it produced the successor. The node now keeps the verified state of a
  catalog's applied head in memory. It uses that state only while the
  durable applied-head record is unchanged, and it reads and verifies the
  head and its delegation from the durable store on every use. A row whose
  exact bytes were verified earlier in the same process is not verified
  again. A confirmation that is observed a second time, or whose row is
  already in the catalog, is answered once the head's history and that
  row's bundle have been read back, without the bundles of all the other
  rows. The signed head, directory node and bucket are byte for byte what
  the previous code signs for the same inputs. In the change's benchmark on
  one machine, a placement into a catalog of 700 rows took 7.83 s with the
  memory switched off, which is the earlier behaviour, and 2.04 s with it;
  at 1,024 rows it took 11.8 s and 3.00 s. The first placement into a
  catalog after a start costs what it did. On the previous code, in a test
  on a public testnet, a burst of 60 publications took 287 s with the
  catalog at 30 to 90 rows and 969 to 1,129 s at 390 to 690 rows.
- **A new catalog head is delivered outside the catalog change, and only to
  peers the node's own policy admits** (#3081, #3130): a catalog change
  committed its head and then waited, still holding the catalog's lock,
  until its peers had been told, one peer at a time and each with a budget
  of 10 s. A lane with no configured peers addressed every connected peer.
  For a private graph most of those are not members: the node refused each
  one locally, sent it nothing and logged the head as a failed announce at
  warn level. The change now hands the committed head to a delivery owner
  and returns. One owner per catalog asks the policy about every peer and
  then sends the newest head in waves of 16, under one budget for all the
  sends. A refused peer is left out and is not a failure. A peer the
  policy check could not answer for is sent nothing, counted on its own
  and logged at warn. A newer head replaces one that is still waiting, as
  long as it stays within 1,024 versions of the head sent before it: a
  receiver fetches the head it is told about and proves the lineage across
  the versions it skipped, which receivers do since 10.0.15. Receivers
  older than 10.0.15 accept only the direct successor of the head they
  hold and were not tested with this release. A head that was not
  delivered reaches a peer with the catalog's next head or through
  replay. With one peer that never answers, two changes of one catalog
  were placed after 10.5 s and 20.8 s before, and after 0.4 to 0.5 s and
  0.65 to 0.75 s now.
- **A head replay to a connecting peer no longer holds the catalog locks
  while it sends** (#3081, #3129, #3141): a node replays its catalog heads
  to a peer on every new connection, on the peer's request and after a
  join approval. The replay took the lock of every catalog it replayed and
  sent head after head inside those locks, so a peer that did not answer
  held every change of those catalogs for up to 10 s a head. A replay now
  prepares its manifest under the locks and sends it after they are
  released. When the sends have ended, the inventory is compared once more
  and the replay is rejected as before if it moved. In a test on a public
  testnet a placement waited up to 392 s for the catalog lock or the state
  read under it before the change. With the change the longest such wait
  in two bursts of 60 publications was 28 s in one and 0 s in the other. A
  replay that a catalog change overlaps is still rejected; see Known
  issues.
- **A new asset for a full author catalog is refused once, parked and
  reported** (#3134, #3143): an author's catalog for a Context Graph is one
  signed bucket of at most 1,024 rows. The placement of a further new
  asset failed inside the successor producer, was reported as
  `catalog_private_repair_failed` with kind `unknown` and neither graph nor
  author, and was retried for ever at intervals of up to 60 s. Every retry
  read and verified the whole catalog, and every publication after the
  catalog had filled added one more such placement. The asset is still
  published and finalized as before. The node now refuses its row before
  it builds anything, keeps the placement's marker and parks it: a pass
  over parked placements reads one row a catalog and attempts nothing.
  Parked placements are attempted again when the catalog shows a free row,
  and one of them every hour. A newer version of an asset the catalog
  holds is placed as before. The refusal is written as a `catalog_full`
  warning and counted in `GET /api/status`. This adds no capacity; see
  Known issues. In a test on a public testnet 170 queued publications took
  a catalog of about 880 rows across the cap. All 170 finalized, with a
  median wait of 3.2 s after finality, and the 26 placements past the cap
  stayed parked and were not retried.
- **A vector search over Working Memory covers the asking agent's own
  entries** (#2652, #3150): embeddings of Working Memory now record which
  agent wrote them, and a vector search filters Working Memory by that
  identity before it ranks. Shared Working Memory and Verifiable Memory
  keep their graph-wide scope. The local vector store is migrated at
  start, and its existing rows are kept. Working Memory embeddings written
  before the upgrade have no recorded writer and no longer appear in an
  agent's vector search; a search by the node operator still reads them.
  The authorization checks of a Context Graph and of its Shared Working
  Memory, and the text search, behave as before.
- **A chain index start that could not complete is started again** (#3115,
  #3116): at start a node builds its chain index from the deploy block of
  every indexed contract. Each read of that search has a 4 s deadline that
  also covers its wait in the node's own request queue. One read still
  queued at its deadline, or a head probe that no endpoint answered, ended
  the start with a line that begins
  `[chain] one-log chain index disabled:`, and the node ran without the
  index until its next restart. A start that fails for a reason another
  attempt can change (the node's own request capacity, a timeout, a
  throttled or failing endpoint, a network error) is now repeated after
  5 s and then at doubling waits of up to 60 s, until the index attaches.
  It logs one line when it is deferred, one every 30 minutes while it
  stays deferred, and one when the index comes up. A failure another
  attempt cannot change ends the start as before, with the same line.
- **Random-sampling proof and challenge transactions are sent with more gas
  headroom** (#3117, #3122): a proof transaction was sent with its bare gas
  estimate. The proof settles the node's stake to the time of its block,
  and an estimate taken on the block that holds the node's challenge skips
  that work, so the same call needs more gas from the next block on. Such a
  transaction was mined and reverted, and the next tick sent the proof
  again: no proof was missed, and each case cost one failed transaction. On
  four nodes this happened in 3 of 12, 7 of 12, 5 of 13 and 8 of 9 proof
  periods of one morning. A proof is now signed with its estimate plus
  50 %. A challenge creation already had that headroom, but what a creation
  costs depends on which Context Graphs the draw of its block lands on, and
  the block it is mined in can need several times the estimate. It is now
  signed with its estimate plus the larger of 50 % and 2,500,000 gas. In
  23.6 days of one test network's public history 557 of 5,336 challenge
  creations failed, every one out of gas. Replayed on a local copy of that
  network's state, 38 of 300 creations failed with the old limit and one
  with the new, in a block where no limit succeeds. In 9.3 days of one
  main network's history none of 4,791 creations failed.
- **A graph whose reconcile pass was refused by the node's own request
  limiter is asked again within seconds** (#3028, #3123): a Verifiable
  Memory reconcile pass that met a chain read the node's own request
  limiter had refused ended there, and its graph waited for its turn in
  the periodic sweep, with its chain-event nudges dropped meanwhile. The
  sweep goes round the bound graphs four at a tick, so on a node with 40
  graphs that turn came ten minutes later. It happened above all right
  after a start, when background reads are held back: a member that had
  missed one asset while it was down still lacked it nine minutes after
  its start. The graph is now asked again 2.5 s later, one graph at a
  time, for up to five minutes; after that the pass ends as it did and the
  sweep retries it. A read that was sent and then failed or timed out, and
  an answer from the chain, are handled as before.
- **A graph whose reconcile pass was overtaken by an update of its
  subscription is asked again** (#3135): a reconcile pass works on the
  graph's subscription row as it was when the pass began and stops when
  the row has been stored again. Ordinary work does that on a running
  node: a subscribe request for a graph the node already holds, catch-up,
  or a sync round. The pass then ended as failed, with the warning
  `VM reconcile for "<graph>" failed; retrying on the periodic sweep: VM reconcile queue is closed for node shutdown`
  on a node that was not shutting down, and the graph got no further pass
  until the periodic sweep, minutes later. Such a pass now leaves the
  graph to be asked again 2.5 s later, on the row as it is then. In a test
  with a publisher and a subscriber node, 39 of 40 published assets were
  in the subscriber's Verifiable Memory at the first check with the fix,
  and 11 of 20 without it.
- **The checks of saved subscriptions after a start no longer take the
  node's whole chain request budget** (#3118, #3119): after a start a node
  checks the saved subscriptions that its activation cap left dormant. It
  checked them back to back, and on a node with several hundred such rows
  that took the whole chain request budget for minutes after every start,
  while the node's other chain reads waited or were refused. A check that
  activates nothing is now followed by a pause of at least 5 s, at least
  four times the time the check took and at most 30 s. A row that
  something asked for is checked first, then rows with a saved chain id,
  then the rest. In a test process with 571 saved rows, 565 of them not
  confirmed by the chain, the checks made 10 chain reads a second for two
  minutes before the change and 1.3 a second after it, and the node's
  ordinary foreground reads waited up to 88 s for admission before and at
  most 1 ms after. The last row was checked 44 minutes after the start,
  where it was 2 min 39 s.
- **Rolling activation of saved subscriptions keeps its cap and its
  wakes** (#3125, #3156): rolling activation could exceed its cap when
  another request took the last slot during an authority read, and it
  could miss a wake that was requested as a pass ended. The pass now
  checks the cap again after its reads, and a wake that arrives as a pass
  ends is kept. The pacing of the checks uses a monotonic clock, so a
  change of the wall clock cannot lengthen a pause.
- **Join metadata is fetched again when the fetch after a live approval
  fails** (#3109, #3110): when a join is approved on a running node, the
  member fetches the curator's metadata in at most two attempts and then
  asks for a broadcast catch-up, which does not carry private metadata. If
  both fetches failed in transport, nothing fetched the metadata again
  until the node restarted, and every write of the member was answered
  `CONTEXT_GRAPH_NOT_FOUND`. The member now goes on with the bounded
  recovery that start-up already uses: one attempt at once, then after
  15 s, 30 s, 1 min and 2 min, and every 5 min from there, until the
  metadata is confirmed, the approval is withdrawn or the node stops.
  Metadata that the node refused because it names another registration
  than the one its own row holds is not fetched again. Fixes a 10.0.23
  known issue.
- **Gossip reconcile and catalog responsibility keep their state when an
  authority read gets no answer** (#3042): two places that act on an
  authority check reduced it to yes or no, so a chain read that got no
  answer counted as a refusal. In the Shared Working Memory gossip
  reconcile a subscription the node holds now stays, and one it does not
  hold is not made. For the catalog of a private graph a responsibility
  the node holds as a member stays. The graph is asked again shortly, one
  graph every 2.5 s. A refusal and every other answered result take effect
  at once, as before.
- **The Shared Working Memory gate no longer drops a valid envelope because
  another graph's metadata changed** (#2968, #3011): the gate took its
  snapshot of a graph's metadata again when a node-wide revision had
  moved, and gave up after two attempts. A metadata write to any other
  graph moves that revision, so on a busy node both attempts saw a change,
  the gate failed with
  `metadata authority kept changing while resolving its SWM gate` and the
  envelope was dropped. The gate now compares the graph's own
  authority-facts revision. A change to the graph itself still takes a
  fresh snapshot.
- **Concurrent callers share one chain adapter initialization** (#3043):
  every caller that found the chain adapter uninitialized ran its own
  initialization of about 18 chain reads, in its own request class. After
  a reset of the contract bindings, every caller that arrived before the
  first one had finished repeated the reads, and the copies waited behind
  each other in the node's own request queue. One initialization now
  serves all the callers that wait for it, in the foreground class. On a
  local chain a node ran 8, 12 and 19 initializations at once in three
  starts before the change and one in each start after it, and the first
  registration after the reset took 1.8, 3.0 and 10.2 s before and 0.11 to
  0.13 s after.
- **A read that another endpoint serves no longer spends the first
  endpoint's re-probe** (#3022, #3152): when the first chain endpoint
  refuses a kind of read, that read is served by another endpoint. Such a
  read used up the re-probe that was due for the first endpoint, although
  the first endpoint was not asked. The re-probe is now used only when the
  first endpoint is tried, so it stays available to the next ordinary
  read.
- **A dial by peer id alone has a deadline** (#2864, #3149): the fallback
  that finds a peer by its id passed on only the caller's signal, which
  switched off the transport's default limits, and a Verifiable Memory
  reconcile could wait on it without end. The fallback now runs under a
  deadline, and the caller's wait ends there even when the transport
  ignores the cancellation. A dial that completes after its deadline does
  not count as a success.
- **A slow identity probe is retried once before the peer is suppressed**
  (#2860, #3154): a peer whose identity responder was busy for longer
  than the 3 s deadline went into exponential suppression before it could
  prove its network. A probe that ends on a transport deadline is now
  retried once with a response deadline of 15 s, and later suppression is
  capped at 3 s while the peer has an open connection. The validation of
  the signed proof, quarantine and the back-off for disconnected peers
  are unchanged.
- **A subscribe or unsubscribe that fails on an authority outage returns
  an operation id** (#2843, #3151): the response now carries an operation
  id, and exactly one server log line matches it. The subscription error
  code, the generic response body and the retry headers are unchanged.
- **A failed asynchronous share reports the transition that was stored**
  (#2896, #3155): after a failed attempt the worker read the job's outcome
  in a separate step, which could fail or see a later attempt. The queue
  now returns the exact terminal or retrying transition with the write
  that stored it, and bookkeeping that could not be resolved is returned
  as an uncertain result, not as a fatal one.
- **A publication no longer waits for the retirement of its Shared Working
  Memory marker** (#3081, #3179): after a confirmed publication the node
  clears the asset's copy in Shared Working Memory and retires the marker
  that the share left for it. The retirement took its turn on one node-wide
  chain, shared with the retirements and the receiver leases of every graph.
  A receiver lease is held while the node proves and commits a catalog
  change from a peer, which can take tens of seconds, and the publication
  waited for the retirement. So a publication into one graph waited behind
  work on other graphs, for up to 30 s. At that bound the retirement gave
  up: nothing was retired, and nothing came back for the marker. The
  retirement of one asset now waits only behind work of its own graph, and
  it answers at once when no marker of the asset is outstanding. Its caller
  waits one second at most. The retirement goes on without the caller, and
  one that did not get its turn or failed is repeated: after 30 s, then at
  doubling pauses of up to ten minutes, ten times at most. A node that stops
  ends the retirements that still wait and waits for one that is at work.
  What is still owed at a stop is dropped; a marker that is left goes with
  the next confirmed publication of its asset, or with a catalog projection
  that covers the asset. In a test on a public testnet, with bursts of 30
  queued publications into a private graph on a node with peers connected, a
  publication waited 25 to 32 s at the median after finality before the
  change and 2 to 4 s with it. What still waits is under Known issues.
- **Reads that prove a Context Graph's registration state take turns with
  other chain requests** (#3064, #3194): the node's own chain request budget
  admitted a read that proves a graph's registration state ahead of every
  ordinary request, without a bound. On a node where such reads arrive as
  fast as the budget admits them, nothing else was admitted. A transaction
  then waited for a permit behind reads that had each arrived after it,
  until its 10 s deadline, and was not sent: in 10.0.23 the line is
  `<step> waited 10000ms for local RPC admission and was not sent`, which
  #3171 rewords. When both kinds are waiting they now take turns: neither
  waits for more than one admission of the other, and background work may
  take one turn between them, within its own budget. Whenever only one of
  the two kinds is waiting, admission is exactly as before. In a workload of
  such reads issued back to back beside one ordinary read a second, on the
  default budget, a pass of the reads took 165 s where it took 150 s, about
  10 % longer, and an ordinary read was admitted after about 0.2 s where it
  had waited out its deadline and was not sent. The change does not make
  these reads fewer; see Known issues.
- **A bounded read of an unregistered graph name is answered without a
  provider scan** (#3064, #3183): some reads of a graph's name accept
  bounded freshness; the read-authority check behind queries and Shared
  Working Memory sync is one. When such a read found the name not
  registered, it paid for a scan of the chain endpoint almost every time:
  about nine requests a read whenever the chain had moved since the last
  one. Such a read is now answered from the chain log the node already
  follows. Where that log cannot answer, on a node without its chain index
  or with an index that has fallen behind, one scan a tick serves the
  bounded reads, where each read scanned. A read that asks for the live
  state is unchanged, and a registration is seen as soon as the node's index
  has committed it. This takes one source out of the reads that #3194 is
  about. It is not what ended the waiting of transactions there, and the
  live reads are as frequent as before.
- **A subscribe that changes nothing no longer stops a member's first
  store** (#3182): a member that has just been approved for a private graph
  fetches the graph's published assets, authenticates each against the chain
  and stores it. The store runs under the graph's subscription record and
  stops when that record has been replaced. Every subscribe call installed a
  new record, also a call that changed nothing, and so did a catch-up result
  that only updated readiness. A client that repeated its subscribe while it
  waited stopped the store that way, with the error
  `Context graph binding for <graph> changed during graph-scoped store`. The
  verified asset was dropped, the catch-up reported the graph unreachable,
  and the member got the asset later by another route. A subscription write
  that changes nothing now keeps the stored record, and a store continues
  when the record was stored again with the same admission, lifetime, chain
  binding and metadata state. A record that was unsubscribed, that was
  deleted and subscribed again, or that differs in one of these four still
  stops the store. A Verifiable Memory reconcile pass is no longer overtaken
  by such a subscribe either (#3135).
- **A refused query that only aggregates answers the row it has over no
  data** (#3181): a read the node refuses is answered with an empty result
  of the query's form. For a `SELECT` whose projection holds only aggregate
  calls, such as `SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }`, that was no
  row, although such a query has one row also when nothing matches: a count
  of 0. A client that asked for a count had nothing to read. The node now
  answers that row, as it does for a graph that holds nothing: `COUNT`,
  `SUM` and `AVG` are 0, `GROUP_CONCAT` is an empty string, and `MIN`, `MAX`
  and `SAMPLE` are unbound. The same holds for a view that resolves no
  graph, for example the Working Memory view of an agent with no draft. The
  row is made from the query text; the query is not run. It is made only
  when the `WHERE` group needs stored data to have a solution. A query that
  has solutions without data (inline `VALUES`, `BIND`, an `OPTIONAL` on its
  own) keeps the answer without rows, and so does a query with `GROUP BY`,
  `HAVING` or an expression around an aggregate. For those a refused read
  still differs from a read of an empty graph.
- **Daemon read routes authorize an agent token against the Context Graph it
  asks about** (#3172): a read route of the daemon now checks a request made
  with an agent token against the Context Graph the request names. A request
  for a graph the agent may not read is refused with 403. When the node
  cannot establish the answer, the request is answered 503 with
  `Retry-After` and can be sent again. A listing of publisher jobs made with
  an agent token names its Context Graph: `GET /api/publisher/jobs` takes
  `contextGraphId`, and `dkg publisher jobs` takes `--context-graph`. The
  node operator's token and a node with authentication disabled read as
  before.
- **The `ontology` graph is served to peers only when every Context Graph
  binding in it is classified** (#3157): a node keeps its `ontology` graph
  from sync, changelog sync and remote queries until a pass has classified
  or moved the Context Graph metadata that earlier builds left in it
  (#2787). That now also holds for a binding the node cannot classify from
  its own data. The pass at start makes no chain reads and leaves such a
  binding unclassified, and the graph stays closed until later passes have
  classified every binding against the chain, at most 16 new ones a pass.
  What a pass has proven is kept for the next one, so a large graph finishes
  over several passes. A later pass that fails, is cut short or leaves a
  binding unclassified closes the graph again. There is no time limit: a
  node whose chain reads keep failing does not serve the graph. See Known
  issues and `docs/use-dkg/run-node.md`.
- **A node tells its connected peers about protocols it registers after they
  connected** (#2854, #3145): a node records a peer's protocols when the
  connection is identified, and a node registers its sync handlers after its
  transport has started. A peer that connected in between recorded the node
  without sync support and passed it over, for sync and for the fetch of a
  single asset, although the connection was live. This was seen on a main
  network after a Core restarted. A node now also runs the libp2p identify
  push protocol, so a change of its protocol list reaches the peers it is
  connected to. A peer on an earlier version does not take the push. So a
  requester whose record of a connected peer lacks the sync protocols now
  asks that peer directly before it passes it over, with a bounded probe
  that sends no application data. The readiness checks at the start of a
  catch-up run four at a time, where they ran one after another.
- **A batch stream request that cannot be served is answered with a
  refusal** (#3137): a Core that serves the exact-asset batch stream reset
  the stream, before the first byte of its answer, when the requested asset
  had no confirmed export on that Core, when it refused the request, or when
  it could not read the graph's authority or its store at that moment. The
  requester saw a broken stream in each case. The Core now answers on the
  stream, with refusal codes the stream already has: `ASSET_MISSING` for an
  asset without a confirmed export, `DENIED` for a request it refuses, and
  `BUSY` when the authority cannot be read, the store is under pressure or
  the Core is not serving that graph for now. A refusal can follow assets
  that were already sent: those stay committed, and the asset in progress is
  not acknowledged. Malformed metadata, a root that does not match and a
  source that changes during the export still end the stream. The Core logs
  each refusal by stage and code, and a failed inbound stream by stage,
  without request data.
- **A deadline spent waiting for the node's own request budget is not
  counted against the endpoint** (#2949, #3171): a step of several chain
  requests under one deadline, in a publish for example, could have one
  request answered and then spend the rest of its deadline waiting for a
  permit of the node's own request budget. That ended as a timeout of the
  endpoint: the node failed over and de-preferred an endpoint that had
  answered. A deadline that runs out while a request waits for a permit and
  no request is in flight now ends as local capacity, with the code
  `RPC_REQUEST_GOVERNOR_QUEUE_FULL`. No endpoint is blamed and none is tried
  next, because every endpoint shares that budget. A request that is in
  flight when the deadline runs out times out as before. The line reads
  `<step> exhausted its <n>ms deadline waiting for local RPC admission with no endpoint request in flight`.
  A step that had sent nothing at all was already taken for local capacity,
  and its line read
  `<step> waited <n>ms for local RPC admission and was not sent`.
- **Catalog status keeps a promised head pending when its provider stops
  answering** (#2826, #3161): the per-graph catalog status in
  `GET /api/status` lost a head that a peer had promised in a replay once
  that peer stopped answering. When the promised head did not hold more rows
  than the applied one, because it replaced rows or removed the last one,
  the graph read `complete`, with the old catalog version and the digest of
  the head already applied as the expected one, although a newer signed head
  was owed. Promised heads now count as pending. Such a graph reads
  `known-incomplete` until the head is applied, and `applying` only while a
  live target is pending. The expected version, digest and row count come
  from the newest head of each author's catalog, and the expected digest is
  null when two heads compete at one version.
- **The Context Graph enumeration finishes one run of ids before it asks for
  the next** (#3026, #3158): the enumeration reads Context Graph ids from
  the chain in runs of 32, with one aggregate request a run and single reads
  for a run whose aggregate request fails. When an early id could not be
  read, the requests for later runs had already been sent, and their answers
  were discarded. Each run, with its single reads, is now resolved before
  the next is requested. The ids returned, the pinned block and the bound of
  four readers are unchanged.
- **A refusal for a full catalog keeps the remembered catalog state**
  (#3134, #3159): the node forgets the verified state of a catalog when a
  change to that catalog fails (#3133). The refusal of a new asset for a
  full catalog (#3143) counted as such a failure, so the next placement into
  that catalog read and verified every row again: once an hour, and once
  after a restart. The refusal is decided from the row count of the state
  the change has just read, before anything is built or written, so the
  state is now kept. Every other failure forgets it as before. The saving
  was not measured on a catalog at the cap.
- **The dashboard shows `Node unavailable` when the node does not answer**
  (#1133, #3160): when the page's first status checks failed, the dashboard
  filled in demo data, while health, balances, graphs and integrations kept
  looking live. Every route now shows a `Node unavailable` view with a
  **Retry connection** button, which reloads the page. A status answer keeps
  the dashboard, and a 401 keeps the token prompt.
- **Shares into a private Context Graph that overlapped took the same message
  index, and recipients refused later shares** (#3203). Recipients answered
  with a transient rejection and logged `Sender Key message nonce does not
  match ratchet state`; past 64 skipped messages they refused every later
  share of the epoch. The assets still arrived once finalized. Present since
  10.0.0.
- **An asset whose text holds a tab or another control character blocked its
  author's catalog for that graph** (#3198, #3209). The author logged
  `catalog_repair_failed` with `kind: unknown` on every attempt, and neither
  that asset nor any later one shared into the graph's root reached other
  nodes.
- **A node on Blazegraph refused catalog rows with common typed literals**
  (#3198, #3209): whole-second date-times, integral doubles and floats, and
  short durations, which that store returns in another lexical form of the
  same value.
- **Two Edge nodes that reach each other only through a relay did not deliver
  a share into a named sub-graph to each other** (#3198, #3208). Share
  recipients of a public graph were the peers subscribed to its gossip topic,
  and gossip does not run over a relayed connection.
- **A request to a peer reached only through a relay failed whenever its dial
  ended in a closed connection** (#3198, #3216), with `Remote closed
  connection during opening`. Sync requests, which are sent once, never used
  the relayed connection that was already open. A subscriber's request for a
  graph's definition to the one peer that holds it failed in most tries.
- **A subscribe to a public Context Graph asked only three peers for its
  shared memory** (#3198, #3205), since 10.0.17. With four or more peers the
  subscription of a graph without content never reported `synced` and
  refused writes with `CONTEXT_GRAPH_NOT_WRITABLE`.
- **A subscriber could leave the peer that holds a graph's definition out of
  the peers it asked** (#3198, #3212), on a node with more than eight
  connected peers.
- **An Edge could move a relay reservation to a relay outside its network's
  list and then not get it back** (#3206), after a listed relay restarted;
  the node then announced an address that other nodes of its network refuse.

- **A new subscription whose graph definition arrived within a second or two
  never reported `synced`** (#3198, #3217): its catch-up asked every peer
  before the graph's policy was active on the node, and nothing repeated it.
  A catch-up job now waits for that, once, for at most ten seconds.
- **A member of a private Context Graph stopped publishing its catalog after
  the roster changed again** (#3220): for example when a second member was
  approved. The member's metadata then held two roster generations, its
  authority for the graph stayed incomplete with `RFC-64 private roster
  metadata has conflicting generations`, and the curator received none of
  that member's writes into the graph's root. The newest generation is now
  read.
- **A local-model chat failed when a request exceeded the model's context**
  (#3235): when the model endpoint rejects a request for its context size
  before inference, the chat now retries without the earlier conversation
  history, and then from the current tool results without tool schemas; at
  most twice, and completed tool calls are not repeated. A domain profile can
  name `requiredTools`; the chat then refuses to start when one of them is not
  available.

### Changed

- **A publish into a private graph resolves its recipients and its curated
  context once** (#3069, #3086): each Verifiable Memory publish resolved
  the curated context twice, for payload and for chunk encryption, and
  concurrent resolutions of a private roster repeated every per-agent key
  lookup. One context is now resolved per publish attempt, with one policy
  probe and one sender-key setup pass where there were two of each. Key
  lookups are shared between concurrent callers and remembered for one
  second; the memo is bypassed while a key or route write is pending.
  After a sender-key setup the recipient authority is read once more, and
  the resolution starts over when the roster or a route changed meanwhile.
  An authority that still moves after three setups fails the attempt with
  a typed authority failure, which a queued Knowledge Asset publish
  records as `authority_unavailable` and retries.
- **A missing asset version view names the endpoints that failed** (#3097,
  #3099, #3106): after a publish is confirmed the node reads the asset's
  version from the chain at one pinned block, from the first endpoint and
  then from the others. An endpoint that failed that read was passed over
  without a word, and when no endpoint served it, recovery deferred on
  every tick with the same message and no cause. The read now keeps which
  endpoint failed, by its position in the configured list and its host, at
  which step, and a closed class for why. No URL and no provider error
  text is kept. The recovery deferral, the exact-asset fetch and the
  Verifiable Memory refresh check append that cause to their messages. The
  `remains pending` warning is logged once per asset when a reason appears
  or changes and then as one summary per reason every 5 minutes, where it
  was logged on every tick. When no endpoint has served the read for 5
  minutes and at least 12 deferrals, one line that begins
  `Operator action needed:` says what is not finalizing, why, and what to
  do. What each caller decides is unchanged.
- **A node built from source keeps the identity of its build** (#2852,
  #3153): a source build captures the commit it is built from before it
  compiles and stores it only when the build succeeds, and status keeps
  reporting that commit after the checkout has moved on. A build from a
  changed or unidentifiable tree is not certified: its `commit` in
  `GET /api/status` ends in `-dirty`, also when the tree only holds
  untracked files. A failed compilation keeps the earlier outputs and
  their metadata. When the auto-updater builds from source, it clears
  stale build metadata in its inactive slot first, and a failed clean-up
  or build leaves the active slot untouched. The devnet scripts rebuild
  stale executables.
- **The dashboard says when a size is a preview** (#1015, #1026, #3147,
  #3148): a memory layer that was capped or unavailable looked like a
  complete graph size. Rows and the total now show a loaded preview, with
  `+` on an entity count that is a lower bound and `~` on a triple count
  that can still change, and tooltips explain the cap and the
  uncertainty. The triple counts of Working, Shared Working and
  Verifiable Memory are labelled as stored triples, and the Verifiable
  Memory count as data plus provenance.
- **The managed Oxigraph store reports its retained write-ahead log, and a
  maintenance reopen is available, off by default** (#2395, #2571, #3195): a
  managed store (`store.backend: oxigraph-server`) keeps its write-ahead log
  for as long as the store process runs; only a reopen, such as a restart of
  the node, replays and truncates it. The node now measures the retained log
  once a minute and reports it in its log when it first reaches 4 GiB and
  again each time it has doubled; a confirmed reopen of the store starts
  these reports over. By default nothing else changes. A maintenance reopen
  is available and off: it runs only when
  `store.options.walRestartThresholdBytes` is set to a positive integer, a
  size in bytes. Any other value is ignored with a log line, and a node with
  the option set says at start which way it runs. With the reopen on, the
  node refuses all new store work once the log reaches that size, waits for
  the work in progress to end and for 30 s without any, reopens the store
  and then leaves it alone for an hour. In our tests one cycle refused store
  work for about 75 to 95 seconds, and store-backed API calls answered 503
  with `outcome: "not_started"` meanwhile. Also part of this change: the
  managed store is restarted when an update, and not only a query, runs past
  its client deadline. A catalog compare-and-swap whose confirming read
  fails is reported with an unknown outcome and invalidates cached
  revisions, a change that commits and then fails in its bookkeeping is
  flagged for reconciliation, and an abandoned read keeps its claim on a
  restart until a restart is confirmed. Described in
  `docs/use-dkg/storage-sparql-http.md`.
- **Chain adapter initialization accepts only a typed absence of an optional
  Hub contract** (#2913, #3162): initialization looks up several contracts
  that a Hub may lack and goes on without the ones that are missing. It took
  a failed lookup for a missing contract unless the node itself had
  interrupted the lookup, so a lookup that failed on the endpoint left the
  node without that contract until the next initialization. Only the Hub's
  own answer that the name is not registered now counts as absence. Any
  other failure fails the initialization, and the next caller starts it
  again. The default endpoints of the three main networks answer a missing
  contract in the form the node accepts. A missing required contract fails
  initialization as before.
- **Catalog production yields the main thread, and a confirmed placement
  reads one inventory row** (#3134, #3175): the producer of a catalog's
  successor verified the predecessor and built the replacement bucket in one
  turn of the main thread. It now takes its rows aside and gives the thread
  a turn between the two. A confirmed placement that has work to do read the
  author's whole local inventory to find one asset; it now reads that row by
  its key. The row is a hint: the seal and content checks still decide a
  placement. The signed objects are byte for byte what they were, and the
  capacity of a catalog is unchanged.
- **The refresh of a Verifiable Memory copy after an update is a fetch
  policy of its own** (#2882, #3166): a refresh carried its need for a fresh
  responder session as a separate flag through Shared Working Memory hosting
  and durable sync. It is now one policy, `vm-update-refresh`, beside the
  ordinary and the challenge-pinned ones: an ordinary fetch resumes its
  session, and every peer attempt of a refresh starts a new snapshot. What a
  node does is unchanged. For callers of the agent API,
  `forceFreshExactSession` is still accepted and is deprecated, a request
  that selects assets no longer takes the whole-graph changelog lane, and a
  requester context of the older positional form refuses a refresh.
- **A Knowledge Asset update event keeps one identity from the chain to the
  refresh queue** (#2885, #3168): the update event of an asset now carries
  one typed identity, made of its block, block hash, log position and
  transaction as far as the chain adapter reports them, through the adapter,
  the replay filter of the event lane, the lifecycle callback and the
  Verifiable Memory refresh queue. Before, each of these read the fields for
  itself. Two updates with the same root, an update whose block was
  replaced, and an event that comes again with a block position it lacked
  the first time are each delivered. An exact replay is still suppressed,
  and the other event lanes keep their replay handling.
- **Publisher wallet funding is assessed for each candidate wallet** (#2869,
  #3167): the check that picks a funded publisher wallet now keeps, for each
  candidate, whether it is funded, not funded or could not be read. When no
  candidate is funded at the first look, the candidates are re-priced one
  after another, and a wallet that was topped up while an earlier candidate
  was re-priced is read again before its own decision. The order of
  selection, the codes `NO_FUNDED_PUBLISHER_WALLET` and
  `PCA_FUNDING_UNKNOWN` and their messages are unchanged.
- **Test and CI plumbing** (#3131, #3132): the timing baseline from which
  CI plans the ten agent test shards is refreshed. 264 of the 644 agent
  test files had no measured time and were planned at 60 s each, so a
  branch that added a test file could move the heavy files into one shard,
  which was then cancelled at its 10-minute limit although no test had
  failed.

### Added

- **External signer for EVM signing** (#3177): an Edge node can delegate the
  signing of its transactions to an external signer, for example an HSM-backed
  one, and hold no operational private keys. Authors and payers are separate
  keys; payers covered by a Publishing Conviction Account need no TRAC, and a
  node whose author keys live in the signer can register a curated context
  graph backed by a PCA, into which every agent of the PCA can publish.
  Configuration and limits: `docs/use-dkg/external-signer.md`.
- **Timing of a queued publication's wait after finality** (#3081, #3120,
  #3136): one `async_publish_post_finality` line per finalized queued job,
  at info when the wait is 10 s or more and at debug otherwise. It names
  the path the job took (`inline`, `detached`, `held-failed` or
  `interrupted`) and splits the wait into `tailMs`, `recoveryAdmissionMs`,
  `recoveryRetryMs`, `proofMs`, `recoveryMs` and `terminalWriteMs`, which
  sum to `totalMs`. `tailMs`, the executor's work after the confirmation,
  is split again by step: `tailPublishMs`, `tailReceiptWriteMs`,
  `tailPublishedGraphClearMs`, `tailLegacySwmRetireMs`,
  `tailRemainingSwmClearMs`, `tailLifecycleStampMs`, `tailGraphIdReadMs`,
  `tailFinalizationGossipMs`, `tailShareMarkerClearMs`,
  `tailCatalogObserverMs` and `tailRestMs`. A part whose step did not run
  prints `-`. One `rfc64_catalog_placement_wait` line is written for a
  catalog placement that takes 5 s or more, with `requestMs`, `queueMs`
  and `attemptMs`, and the attempt by phase (`coverageMs`, `assetMs`,
  `stateMs`, `successorMs`, `casMs`, `otherMs`). Its `announceMs`, `peers`,
  `failedPeers` and `deniedPeers` are always 0, because a head is no
  longer delivered inside an attempt (#3130). The lines of one job carry
  `[from:<jobId>]`. The marks are kept in memory, so a restart loses them.
- **Author catalog blocks in `GET /api/status`** (#3120, #3127, #3130,
  #3143): three blocks under `rfc64Catalog`, with counts only and no
  graph, author, asset or peer. `finalizedPrivatePlacementQueue` counts
  the placements that are owed (`depth`, `pending`, `oldestPendingAgeMs`,
  `waiters`, `oldestWaiterAgeMs`, `passRunning`, `lastPassDurationMs`,
  `cooldownSkips`). `authorCatalogCapacity` counts the catalogs that
  refused a new row for lack of room and the placements parked for them
  (`scopesAtCap`, `parkedPlacements`). `catalogHeadDelivery` counts head
  deliveries since the node started (`handoffsQueued`, `handoffsNobody`,
  `handoffsNotQueued`, `reportedHeads`, `deliveredPeers`, `failedPeers`,
  `refusedPeers`, `uncheckedPeers`, `unconfirmedPeers`, `supersededHeads`,
  `undeliverableHeads`, `checkpointCapacityExceeded`). A parked placement
  is still owed, so a full catalog shows in the first block as a backlog
  that does not drain: `pending` minus `parkedPlacements` is what waits
  for an attempt.
- **`chain.versionSnapshot` in `GET /api/status`** (#3097, #3099): the
  endpoints that failed the asset version read, by position and host. An
  endpoint that reads pass over stays on record while they succeed on
  another one.
- **`DKG_RFC64_CATALOG_MUTATION_MEMORY`** (#3133): set to `0`, it switches
  off the in-memory catalog state, and every placement reads and verifies
  the durable catalog as before. Described in `docs/use-dkg/run-node.md`.
- **An out-of-gas hint on a reverted write** (#3117, #3122): a receipt
  carries neither the gas limit nor revert data, so the error of a write
  that was mined and reverted gave no hint of the cause. When at most 1/32
  of the gas limit was left, the message now ends
  `it used <n> of its <m> gas limit, so it probably ran out of gas`. V10
  publish and update transactions have their own receipt handling and do
  not get the hint.
- **`chain.rpcRequestTiming` and `chain.rpcRequestGovernor` in
  `GET /api/status`** (#2949, #3171): `rpcRequestTiming` holds histograms
  since the node started, for the foreground and the background class:
  `admissionWait` for waits that got a permit of the node's own request
  budget, `admissionDeadlineWait`, `admissionCancelledWait` and
  `admissionRejectedWait` for waits that ended on a deadline, on the
  caller's cancellation or on a refusal, and `endpointLatency` with
  `endpointFailures`. `rpcRequestGovernor` is the budget's current log
  window: its rates, the tokens available, the queue depths and the counts
  of admitted, deferred, rejected and cancelled requests. Reading status
  sends no chain request. `docs/use-dkg/rpc-request-budget.md` is new: it
  says how to size `chain.rpcRequestBudget` and how to read these fields.
- **An `AssertionWritten` activity for every assertion write** (#674,
  #3164): a successful `assertionWrite` records an activity in the Context
  Graph's `_meta` graph, in the same store insert as the payload: the
  writer, the time, the assertion, every Working Memory graph that received
  payload and the number of payload quads in the call. Repeated writes keep
  separate activities. Assertion history returns them as `written` events;
  the lifecycle state of the assertion does not change. With
  `metadata.provenanceEvents: false` they are not written.
- **`dkg okf verify --sub-graph-name`** (#1419, #3165): with
  `--sub-graph-name <name>`, `dkg okf verify` reads that sub-graph's Shared
  Working Memory for every integrity count and for the missing-concept
  query, as `dkg okf export` does. Without the option it reads what it did.
  Described in `docs/use-dkg/okf.md`.

## [10.0.23] - 2026-10-09

A patch for shares and publishes on busy nodes, for private Context Graphs
and for restart recovery. A share on a node that is also publishing is no
longer refused, and retried a minute later, because an unrelated write moved
a node-wide counter or because a short retirement fence was up. A confirmed
publish finalizes when one of the configured chain endpoints cannot answer
block-pinned reads, and its answer no longer waits for retries that cannot
succeed. A member approved into a new, empty private graph can write into
it. After a restart a node keeps the on-chain identity of the Context Graphs
it had saved, also when another account has registered the same name.

**No smart-contract, ABI, deployment registry or wire-format changes.**

### Upgrading from 10.0.22

| Change | Impact | Action |
| --- | --- | --- |
| A share that is refused before it writes anything is retried for up to an hour (#3085) | Past its attempt budget such a job (the retirement fence, an unanswered authority read) gets one more attempt at a time, on the same backoff, until one hour after it was queued. Then it ends `failed` with `retryable: true` as before. Other retryable failures keep the attempt budget alone | None. Tooling that expects a share job to end after five attempts should allow the hour |
| The retry policy of the share queue can be configured (#3088) | `promoteQueue.maxRetries`, `retryBaseMs`, `retryMaxMs` and `retryJitterRatio` are validated and applied at start. The defaults are unchanged: five attempts, a 60 s base, a 15 min cap and 20 % jitter. Jobs already in the queue keep the budget they were created with | None, unless you want other values; see `docs/promote-queue-operations.md` |
| A fence refusal names its cause (#3085) | The message of `RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS` now ends with who raised the fence (`finalized-vm-retirement`, `republish-retirement` or `receiver-lease`), on which scope and for how long. The code and the start of the message are unchanged. A fence that was up for more than 5 s is logged when it drops | None. Tooling that matches the whole message should match its start |
| The chain read that finalizes a publish asks the first endpoint first (#3101) | The version of a published asset is read from the first configured endpoint, and from the others only when an endpoint cannot supply usable evidence. Before, every configured endpoint had to answer | None. An endpoint that cannot serve block-pinned `eth_call` no longer has to be taken out of the configured list |
| Publisher job views show when the chain was done (#3083) | `GET /api/publisher/job` and `GET /api/publisher/jobs` gain `timestamps.receiptObservedAt` and `timestamps.finalityObservedAt` (Unix milliseconds): when the node first saw the transaction's receipt, and when it first saw it at the configured confirmation depth | None. The fields are additive |
| A resent OpenClaw chat turn is stored once (#2932) | `POST /api/openclaw-channel/persist-turn` goes through the same per-turn owner as the Hermes and Prime Agent channels, so a turn that is sent again no longer writes a second pair of messages | None |

### Known issues

- **RFC-64 catalog replay loop**: replays that come back incomplete repeat on
  every reconnect. Keep `rfc64Catalog.rollout.killSwitch` on wherever it is
  set.
- **A subscriber of a public Context Graph can receive a new asset minutes
  late** (#3052): while a node applies a catalog update for a graph it
  refuses Shared Working Memory writes for that graph. A sync round that
  overlaps the update writes none of the snapshots it fetched, and the node
  does not pull that graph again at once: the assets arrive with a later
  round or through the catalog, in our tests 6 to 7 minutes after they were
  shared. An asset that was finalized in the meantime is then fetched on its
  own, and those fetches can fail and be retried minutes apart: on a graph
  of a few hundred assets that was being published to, single assets took up
  to 15 minutes. Nothing is lost, and this is not new in this release.
- **A member whose metadata fetch fails right after a live approval stays not
  ready until its node restarts** (#3109): when a join is approved, the
  member fetches the curator's metadata in two attempts and then asks for a
  broadcast catch-up, which does not carry private metadata. If both
  attempts fail, nothing fetches the metadata again while the node keeps
  running; the retry for this state starts only at start-up. Restart the
  member's node.
- **A member that restarted before its empty private graph was proven ready
  stays not ready** (#3109): the readiness proof of an empty registered
  private graph now runs again when the member's copy of the metadata
  becomes authoritative (#3108). A node that restarted after that moment and
  before the proof succeeded keeps the graph subscribed and not writable
  until the member subscribes again or content arrives. Members that reached
  this state on an earlier version are in the same position after the
  upgrade. Subscribe again.
- **A read by a newly approved member of an unregistered private graph can
  answer a retryable 503** (#3064): before it reads such a graph, the
  member's node has to accept a proof that the graph's name is not
  registered on chain. One slow or discarded run of that proof no longer
  fails a read (#3074), but in the seconds after an approval a read can
  still answer 503 with `CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE`. Send the
  read again.
- **A member of private graphs that are not registered on chain reads the
  chain much more often than other nodes** (#3064): the node rebuilds the
  proof that a graph's name is not registered very often, and those reads
  are held back only by its chain request budget. Other chain work on that
  node, a publish included, can wait behind them.
- **Recovery through the batch stream depends on the Cores that serve it**:
  only Cores with the switch set serve the stream. A Core that is busy
  answers `BUSY` and is asked again after a short pause, and a stream that
  breaks is opened once more with the same Core (#2979, #2987); a stream that
  stalls without closing is not detected. After a busy attempt, and after a
  broken one on a Core that has already served the graph, the Core keeps its
  turn, but between two stream attempts the node can probe peers without the
  stream. Each such probe is bounded to two minutes while a stream-capable
  Core is connected, three times out of four (#2978), and large assets still
  take minutes each there. Serve the stream from more than one Core that
  holds the graph.
- **The catalog of an unregistered private graph can stay unverified on a
  member** (#2993): after the approval, data and reads reach a member Core
  within seconds and a member Edge after about a minute, but the member's
  catalog status reaches `complete` only after about eight minutes on a
  Core and may not reach it on an Edge, because the curator gives up its
  replay to the approved peer before the member is ready. Delivery and reads
  do not depend on it. These timings were measured before #3036, which
  retries an incomplete private catalog within a short budget; they were not
  measured again.
- **Two peers that connect while both are still starting do not sync with each
  other until they reconnect** (#2854): a node learns a peer's protocols when
  the connection opens. Two nodes that both connected before either
  registered its handlers recover on reconnect.
- **A member added to a private Context Graph only by wallet address does not
  receive its Shared Working Memory until it joins** (#2862): the member needs
  the graph's metadata, which the curator sends on an approved join request.
  Have the member send a signed join request; a pre-authorized member is
  approved automatically.
- **A restarted member Edge may not reconnect to its private graph's curator
  Edge if the curator is unreachable** (#2865): approval now carries a
  validated listener hint and recovery retries the curator connection
  (#3058). This does not make an unavailable curator reachable. If automatic
  discovery cannot establish the connection, connect to a reachable curator
  multiaddr with `POST /api/connect`.
- **Copies already stale before the upgrade may wait for another update**
  (#2866): the update lane initially replays about 500 blocks. Older stale
  copies, and refresh targets given up after 24 hours, need the next update
  or an explicit asset fetch. The rate-limited backfill is not in this
  release.
- **The successor of an abandoned shared update draft is shared under the same
  number** (#2964): peers' share gate, the RFC-64 catalog and curator
  confirmation (`swmAwaitCuratorAck`) do not replace a draft with another of
  the same number, so peers may keep showing the earlier draft until the
  update is published, and the replacement replaces the private payload
  sealed under that number.
- **A catalog authority refresh can wait for the next five-minute pass on a
  node with constant store writes** (#2968): a refresh that is composed while
  the node's authority facts change is composed again, up to six more times
  within about four seconds. On a node whose unrelated writes never pause,
  every attempt can be discarded, and a newly approved member then receives
  the catalog only after the next periodic pass.
- **Some lifecycle pointer stamps are still only logged when they fail**
  (#2962): the Verifiable Memory stamps after a confirmed publish, and the
  shared pointer stamp of `publishAsync` between its share and its publish.

### Fixed

- **A share on a busy node is no longer refused because of unrelated writes**
  (#3069, #3096): an asynchronous share resolves its signer through a check
  of the Context Graph's local roster. The check read the roster again
  whenever a node-wide revision moved during the read, and refused after
  three reads. Every write on the node moves that revision, so on a node
  that was publishing, shares were refused although nothing about their
  graph had changed, and each refusal cost one step of the queue's retry
  policy: about a minute after the first, twice that after the next. The
  check now compares the graph's own revision, which moves only when a fact
  of that graph's metadata record can change. In a test on a public testnet,
  on a node that was publishing, 17 of 40 shares were refused at least once
  before the change and none after it.
- **A short retirement fence no longer costs a share attempt or a declined
  acknowledgement** (#3052, #3085): while a node retires the shared copy of
  a finalized asset it fences new shares of that asset, normally for 10 to
  16 ms. A share, or a Core's StorageACK, that met the fence was refused at
  once and retried about a minute later, together with every other share
  refused in the same window. Both now wait up to 2 s for the fence to drop;
  a fence that lasts longer is refused as before. A retirement or a catalog
  lease that never got its turn used to hold every later retirement on the
  node. It now gives up after 30 s of waiting, logs what it waited for, and
  is tried again on the next pass.
- **A confirmed publish finalizes when one chain endpoint cannot serve
  block-pinned reads** (#3098, #3101): after its transaction is confirmed, a
  node reads the asset's version from the chain at a pinned block. That read
  needed an answer from every configured endpoint, so one endpoint that
  refuses block-pinned `eth_call` left every confirmed publish in
  `broadcast` or `included` although the chain was done. The read now asks
  the first endpoint and falls back to the others only when an endpoint
  cannot supply usable evidence. The root, the count, the author and the
  publisher are still read from one endpoint at one block.
- **A publish answers without waiting for share retries that cannot
  succeed** (#3076): after a share, a background step records the asset in
  the author's catalog inventory and retries for a bounded window when the
  graph has no catalog lane yet. The confirmed-publish step of the same
  asset runs behind it, so on a node whose catalog authority for the graph
  was unavailable a publish answered tens of seconds after its transaction
  had been confirmed: 44 s at the median in the devnet soak, where the
  on-chain part took 4 s. The retries now end as soon as the graph's last
  authority refresh recorded a condition the window cannot outlast. This was
  the slow publish answer seen on 10.0.22.
- **Chain-authority reads issued by background work are admitted within
  their deadline** (#3038): in the background request class such a read
  goes ahead of ordinary background work and is not held by the class's
  start-up delay. It keeps the background budget and yields to foreground
  work, and ordinary background work is passed by at most four of these
  reads in a row.
- **One slow or discarded run of the local proof no longer fails an approved
  member's read** (#3064, #3074): every read of a private graph that is not
  registered on chain runs a local proof of the membership. A run that
  outlasted its time limit on a busy store, or whose result was discarded
  because the graph's metadata was written while it ran, ended the read with
  a retryable 503, although nothing about the membership had changed. The
  proof now runs again, at most two more times, for exactly those two
  outcomes. This also happened to a member that had read the graph before;
  the 10.0.22 notes named only first reads.
- **A member approved into a new, empty registered private graph can write
  into it** (#3108): the member's first write was refused with
  `CONTEXT_GRAPH_NOT_WRITABLE`, and its node kept the graph subscribed and
  not synced, on 10.0.21 and 10.0.22. An empty registered private graph
  becomes ready through a proof that it has no published assets yet. Outside
  a local devnet that proof never succeeded: it accepted the configured
  chain id only when written `evm:<number>`, while the network files use
  forms such as `base:8453` and `gnosis:100`, and it ran only around the
  subscribe request, before the member's copy of the curator's metadata
  could arrive. The proof now reads the chain id with the chain adapter's
  own parser and runs again when that metadata becomes authoritative. Two
  remaining cases are listed under Known issues (#3109).
- **A node keeps the on-chain identity of its saved Context Graphs across a
  restart** (#3104, #3105): a Context Graph name can be registered under
  more than one numeric id, by different accounts. After a restart, seeing
  another account's registration of the same name could replace the numeric
  id a node had saved for its own graph, and recovery then rejected that
  graph's pending publication. The saved numeric identity is now kept apart
  from whether the node is admitted as a member or a host, and automatic
  discovery adds to a binding only when the numeric id agrees. Conflicting
  and ambiguous claims are refused. A saved graph that is not activated at
  start-up keeps its identity and stays closed: it grants no subscription,
  private read, publish or hosting.
- **Catalog work blocks and loads the node less** (#3072, #3087, #3090,
  #3091, #3093): producing a catalog successor verified its whole live set
  in one stretch on the main thread, seconds per publish on a large catalog.
  The work now gives the event loop a turn after every 25 ms and honours a
  cancellation before each signature; it does not use less CPU. A catalog
  reconcile reads its rows no wider than the store lane it runs in admits,
  instead of queueing most of them behind their own siblings. Catalog repair
  admits one repair at a time and keeps its cooldown when the inventory
  changes, so a failure that repeats is not retried continuously.
- **A resent OpenClaw chat turn is stored once** (#2932):
  `POST /api/openclaw-channel/persist-turn` wrote on every request, so a
  turn that an adapter sent again after a timeout or a reconnect appeared
  twice in the chat history. The route now goes through the per-turn owner
  that the Hermes and Prime Agent channels already use.

### Changed

- **The recipient keys of a private graph are collected in two store reads**
  (#3069, #3082, #3089): a complete resolution took five. A collection that
  is saturated or inconsistent falls back to the paged strategy used before.
  The recipient lookup and the fences that guard it now derive their queries
  from one description of the facts a recipient depends on.
- **The share worker skips queue scans while nothing is queued** (#3069,
  #3088): an idle scan is skipped for up to a second. Local writes and work
  notifications end the pause, and polling still finds writes made by
  another process.
- **Test and CI plumbing** (#3037, #3050, #3077): two historical defects have
  replayable regression proofs and a register of the assertions they
  require, the Node 26 chain-RPC job runs under the reviewed controller, and
  the devnet suite's wait loops, soak restart and block mining no longer
  fail a healthy candidate. One dated test exception that expired on the day
  of this release is extended.

### Added

- **Chain observation times on publisher job views** (#3081, #3083):
  `timestamps.receiptObservedAt` and `timestamps.finalityObservedAt` tell a
  job whose transaction is done on chain from one whose node is still
  finishing local work.
- **`promoteQueue` retry settings** (#3088): `maxRetries`, `retryBaseMs`,
  `retryMaxMs` and `retryJitterRatio`, described in
  `docs/promote-queue-operations.md`.

## [10.0.22] - 2026-10-07

A patch for private Context Graphs, for two problems seen on 10.0.21.
A node that is busy with other writes no longer refuses a share or a publish
into a private graph, or retries it for minutes: the check behind it compared
a counter that every write on the node moves, and now looks only at what the
recipient set depends on. This fixes the 10.0.21 known issue (#3044). And a
node with one chain endpoint no longer closes its chain-authority reads for
about a minute because its own chain log advanced during a read.

**No smart-contract, ABI, deployment registry or wire-format changes.**

### Upgrading from 10.0.21

| Change | Impact | Action |
| --- | --- | --- |
| Retry waits of asynchronous share jobs vary by up to 20 % (#3070) | The queue still makes five attempts, about 1, 2, 4 and 8 minutes apart. Each wait is now between 80 % and 120 % of that, so jobs that failed together do not come back together | None. Tooling that expects the exact waits should allow the range |
| The worker log of a failed share attempt names the check that refused it (#3070) | `async_promote_attempt_failed` gains `authoritySite` (`transport-unavailable`, `transport-changed`, `revision-moved` or `recipient-set-changed`) for an authority failure, and `storeFailure` (`queue_wait`, `queue_full`, `store_timeout_not_started` or `store_timeout_indeterminate`) for a store failure behind the attempt | None. A log parser that rejects unknown fields needs the two names |
| Devnet nodes get a request budget sized for the local chain (#3040) | `scripts/devnet.sh` writes a chain request budget of 1,000 requests a second with no start-up delay for the nodes it starts on the current version. Released nodes are not affected | Set `DEVNET_RPC_BUDGET=shipped` for a devnet run that is meant to show a node under the budget it ships with |

### Known issues

- **RFC-64 catalog replay loop**: replays that come back incomplete repeat on
  every reconnect. Keep `rfc64Catalog.rollout.killSwitch` on wherever it is
  set.
- **The first reads of a newly approved member of an unregistered private
  graph can answer a retryable 503** (#3064): before it reads such a graph,
  the member's node has to accept a proof that the graph's name is not
  registered on chain. Until it has, a read answers 503 with
  `CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE`. Send the read again.
- **A member of private graphs that are not registered on chain reads the
  chain much more often than other nodes** (#3064): the node rebuilds the
  proof that a graph's name is not registered very often, and those reads
  are held back only by its chain request budget. Other chain work on that
  node, a publish included, can wait behind them.
- **Recovery through the batch stream depends on the Cores that serve it**:
  only Cores with the switch set serve the stream. A Core that is busy
  answers `BUSY` and is asked again after a short pause, and a stream that
  breaks is opened once more with the same Core (#2979, #2987); a stream that
  stalls without closing is not detected. After a busy attempt, and after a
  broken one on a Core that has already served the graph, the Core keeps its
  turn, but between two stream attempts the node can probe peers without the
  stream. Each such probe is bounded to two minutes while a stream-capable
  Core is connected, three times out of four (#2978), and large assets still
  take minutes each there. Serve the stream from more than one Core that
  holds the graph.
- **The catalog of an unregistered private graph can stay unverified on a
  member** (#2993): after the approval, data and reads reach a member Core
  within seconds and a member Edge after about a minute, but the member's
  catalog status reaches `complete` only after about eight minutes on a
  Core and may not reach it on an Edge, because the curator gives up its
  replay to the approved peer before the member is ready. Delivery and reads
  do not depend on it. These timings were measured before #3036, which
  retries an incomplete private catalog within a short budget; they were not
  measured again.
- **Two peers that connect while both are still starting do not sync with each
  other until they reconnect** (#2854): a node learns a peer's protocols when
  the connection opens. Two nodes that both connected before either
  registered its handlers recover on reconnect.
- **A member added to a private Context Graph only by wallet address does not
  receive its Shared Working Memory until it joins** (#2862): the member needs
  the graph's metadata, which the curator sends on an approved join request.
  Have the member send a signed join request; a pre-authorized member is
  approved automatically.
- **A restarted member Edge may not reconnect to its private graph's curator
  Edge if the curator is unreachable** (#2865): approval now carries a
  validated listener hint and recovery retries the curator connection
  (#3058). This does not make an unavailable curator reachable. If automatic
  discovery cannot establish the connection, connect to a reachable curator
  multiaddr with `POST /api/connect`.
- **Copies already stale before the upgrade may wait for another update**
  (#2866): the update lane initially replays about 500 blocks. Older stale
  copies, and refresh targets given up after 24 hours, need the next update
  or an explicit asset fetch. The rate-limited backfill is not in this
  release.
- **The successor of an abandoned shared update draft is shared under the same
  number** (#2964): peers' share gate, the RFC-64 catalog and curator
  confirmation (`swmAwaitCuratorAck`) do not replace a draft with another of
  the same number, so peers may keep showing the earlier draft until the
  update is published, and the replacement replaces the private payload
  sealed under that number.
- **A catalog authority refresh can wait for the next five-minute pass on a
  node with constant store writes** (#2968): a refresh that is composed while
  the node's authority facts change is composed again, up to six more times
  within about four seconds. On a node whose unrelated writes never pause,
  every attempt can be discarded, and a newly approved member then receives
  the catalog only after the next periodic pass.
- **Some lifecycle pointer stamps are still only logged when they fail**
  (#2962): the Verifiable Memory stamps after a confirmed publish, and the
  shared pointer stamp of `publishAsync` between its share and its publish.

### Fixed

- **A busy node no longer refuses or keeps retrying a write to a private
  graph** (#3067, #3070, #3044): before a share or a publish into a private
  graph the node resolves the recipients and then checks, in up to three
  attempts, that nothing they depend on moved meanwhile. The check compared
  one node-wide counter that every write to any graph moves. On a busy node
  the attempts ran out although the recipient set was the same: an
  asynchronous share was retried, sometimes through all five attempts, and a
  synchronous `vm/publish` answered 500 with "private authority changed while
  recipient keys were resolving". For a private roster the node now checks
  the roster itself, the members' keys and routes, and the graph's peer
  allowlist, each by a revision that only a write to those facts moves.
  Unrelated writes no longer count, and a key that is revoked, a route that
  is replaced, or a member or allowed peer that is removed during the check
  is still refused. In the fix's own test on a public testnet, with four
  share workers on one registered private graph, 12 to 21 of about 46 shares
  succeeded at their first attempt before the change and 35 to 45 after it,
  and no share used up its attempts where five had. Fixes the 10.0.21 known
  issue.
- **A node's chain-authority reads no longer stop for a minute because its
  own chain log advanced** (#3064, #3065): a read of a Context Graph's
  finalized authority that found the node's local chain event log had moved
  during the read was handled as a failure of the chain endpoint. A node with
  one endpoint then counted it as exhausted and opened its authority circuit
  for about 70 seconds, and during that time shares and reads on private
  graphs answered a retryable 503. The read now repeats the local step once
  and then scans the same endpoint. An endpoint that really fails is reported
  as before.

Shipped in 10.0.21 without an entry in its notes:

- **A Shared Working Memory sync round no longer writes back the head of an
  asset that was finalized meanwhile** (#2960, #3003): a sync round wrote
  the head rows of the assets it had handled in one batch at its end,
  outside the per-asset lock. When finalization promoted an asset and
  removed its shared head in between, the batch wrote the head back without
  the operation it points to. Each asset's metadata is now completed under
  that asset's lock, and the batch leaves those rows out.
- **A node with a Blazegraph store serves Shared Working Memory metadata
  again** (#3054): to plan the metadata pages of a Shared Working Memory
  sync, the serving node counts the fresh rows of each asset. On Blazegraph
  2.1.5 that count came back empty, so the node took a graph that held fresh
  shared assets for an empty one and served no metadata for it. The count is
  now asked in a form that both store backends answer.

### Changed

- **The default retry waits of the asynchronous share queue are jittered**
  (#3070): each wait varies by up to 20 % around 1, 2, 4 and 8 minutes. A
  backoff function that an embedder injects is used as it is.
- **Test and CI plumbing** (#3032, #3040, #3047): the live-daemon tests and
  devnet nodes run with a request budget sized for their local chain, and a
  test shard that is run again in CI replaces its earlier result file.

### Added

- **`ContextGraphAuthorityFailureSite`** (#3070): a type-only export of
  `@origintrail-official/dkg-agent` that names the check behind a refused
  recipient resolution (`transport-unavailable`, `transport-changed`,
  `revision-moved`, `recipient-set-changed`).

## [10.0.21] - 2026-10-06

A release about getting data onto a node faster and keeping busy nodes
responsive. A cold node can recover the Verifiable Memory of a registered
public graph through a new, opt-in batch stream: a Core that serves it sends
whole Knowledge Assets, compressed, up to ten per exchange, and the receiver
still verifies and authenticates every asset before it stores it. The chain
reads behind a recovery now leave several to a request, which halved the
requests of a full recovery and took it from 54.5 to 31 minutes on a 564-asset
graph, and a cold node starts that recovery about 40 s after its start, where
it took 80 s or more. Cores under store pressure do less background work per
pass and no longer restart their own managed Oxigraph because a caller stopped
waiting. A Core also stops searching its old workspace operations for every
asset it lacks, a search that kept the stores of Cores on busy graphs occupied
for hours, and fetches such assets from peers instead; a graph whose fetch the
node's own sync admission refuses waits for capacity instead of repeating its
pass. An asynchronous publish that fails before its transaction could have
been sent retries by itself as the same job, and a job that is held for a
chain re-check says what it is waiting for.

It also fixes the 10.0.20 known issue that kept an approved member of a
private graph that was never registered on chain from subscribing, a share
that failed when the graph's metadata changed while its authority was read, a
Knowledge Asset that could no longer be updated after an abandoned finalized
update, and a share whose pointer stamp failed silently after the commit. The
dashboard receives the node-operator token only on trusted local requests,
and node-wide operations require a node-admin token.
**No smart-contract, ABI or deployment registry changes are required.** The
batch stream is a new protocol that nodes use only with peers that advertise
it. Every existing protocol is unchanged on the wire; a node no longer acts on
finalization messages in the root-entity format that preceded 10.0.7. The
release adds one published package, `@origintrail-official/dkg-node-store`.

### Upgrading from 10.0.20

| Change | Impact | Action |
| --- | --- | --- |
| The batch stream for public-graph Verifiable Memory recovery is opt-in (#2939, #2956) | Off by default on every node. With `DKG_EXACT_BATCH_STREAM_ENABLED=1` a Core serves the stream for graphs registered as public, and any node requests it from Cores that advertise it. Peers without it are asked over the ordinary sync protocol as before. The switch's first name, `DKG_EXPERIMENTAL_EXACT_BATCH_STREAM`, is still read when the current one is not set | Set `DKG_EXACT_BATCH_STREAM_ENABLED=1` on Cores that should serve recovery and on nodes that recover large public graphs. Set it on more than one Core that holds a graph: a recovery that cannot finish an exchange falls back to the ordinary protocol on the other holders |
| Recovery preparation is opt-in (#2947, #2956) | With `DKG_VM_RECOVERY_PREFETCH_ENABLED=1`, or `vmRecoveryPrefetchEnabled: true` in the agent configuration, a recovering node sizes its next batch in advance and reads the graph's registered-public state once per pass instead of twice. It changes how work is packed, never what is accepted. Off by default | Set it together with the stream switch on nodes that recover large public graphs |
| The dashboard embeds the node-operator token only for trusted local requests (#2764) | `GET /ui` still loads for everyone. The token is embedded only when the client socket is loopback, the `Host` header names the loopback interface and the request carries no proxy forwarding header (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `X-Client-IP`, `True-Client-IP`, `CF-Connecting-IP`, `Via`). Any other caller gets the same page without a token, and the dashboard asks for one | On the node host, `http://127.0.0.1:<port>/ui` signs in as before. Behind a reverse proxy or under another host name, enter the node-operator token; it is kept for the browser tab. A same-host proxy that forwards a loopback `Host` and adds none of those headers still counts as local, so keep authentication in front of it |
| Node-wide operations require a node-admin token (#2764) | An agent-scoped token receives `403` on `POST /api/shutdown`, `/api/identity/ensure`, `/api/register-adapter`, `/api/random-sampling/backfill-percgid-meta`, `/api/publisher/cancel`, `/api/publisher/clear`, `/api/publisher/retry`, `/api/agent/register`, `POST /api/local-agent-integrations/connect`, `PUT /api/local-agent-integrations/:id`, `POST /api/local-agent-integrations/:id/refresh`, the shared-memory TTL `PUT`, `PUT /api/settings/llm`, `/api/settings/telemetry` and `/api/settings/retention`, and `GET /api/logs` and `/api/node-log`. The node-operator token and auth-disabled mode keep full access | Call these routes with the node-operator token |
| An update draft takes its number from the asset's confirmed version, and a draft sealed under any other number is refused (#2958, #2961) | `wm/finalize` returns `assertionVersion` and `kaUal`. `vm/publish` and `vm/publish-async` answer `409 PUBLISH_INTENT_STALE` for a stale seal, where 10.0.20 answered 500 or queued a job that retried a deterministic error | For an asset already stuck: `POST /api/publisher/clear-job` for the failed job, then `wm/pull-from` (`layer: "swm"`), `wm/finalize`, `swm/share`, `vm/publish-async` |
| A share whose pointer stamp fails after the commit is reported (#2901, #2959, #2963, #3004) | A synchronous `/swm/share` can answer a retryable 503 where 10.0.20 answered success and left the asset without its `swmCurrentAssertion` pointer: with `Retry-After` when the store proves the stamp never started, otherwise with `retryable: true` and `retryAction: resume_existing_knowledge_asset`. An async share job shows `failed_retrying`, or `failed` with `lastError.diagnosticCode: PROMOTE_POST_COMMIT_FAILURE` until the recovery sweep requeues it (at startup and every 30 s). `clear` rejects such a job as `nonterminal` while it has retry budget left | Retry the same name and share operation: the replay is idempotent and keeps the share's operation id. Do not create a replacement asset |
| Async publish jobs explain why they are not moving (#2942, #2944, #2945, #2952) | Additive. `retryState` gains `blocker { code, summary, missing? }`, and a job that waits for a chain re-check carries `blocker.lastCheck { outcome, at }`. The `503 LIFT_JOB_PENDING_CHAIN_PROOF` body carries the blocker without `lastCheck`. `dkg publisher job` prints `retryState` | None. `clear-job` on a held job abandons this node's tracking only: it neither cancels a sent transaction nor proves that none was sent |
| A publish that failed before its transaction was recorded retries as the same job (#2940, #2941, #2942, #2944) | Such a failure is recorded as `workspace_unavailable` and retried on backoff within the job's retry budget, where 10.0.20 recorded `tx_submit_timeout` or `rpc_unavailable` and waited for an operator | Jobs stranded on 10.0.20 are not healed: retry them with `POST /api/publisher/retry` |
| `wm/discard` and `wm/write` on a shared or published asset answer 409 (#1425, #2581) | `409` with `KA_WM_LIFECYCLE_REQUIRED` where 10.0.20 answered 500. The asset is not reopened and nothing is written | Treat it as "no working draft": open a new draft with `wm/pull-from` before writing |
| Finalized snapshot cleanup is available, off by default (#2906, #2930) | With `sharedMemoryPublicSnapshotStorage.gc.finalizedCleanupEnabled: true`, the snapshot file of a completed graph-scoped publish is deleted after a grace period (`finalizedRetentionMs`, 24 hours by default) once no operation references it. Published Verifiable Memory is not touched. It covers publishes completed after it is enabled, not the existing backlog and not legacy entity-scoped publishes. Under hard disk pressure a marked file becomes eligible before its grace period ends | Optional. Enable it on one node first and read `docs/use-dkg/swm-public-snapshot-gc.md`. Use one daemon per snapshot directory |
| Protocol persistence stores move to `@origintrail-official/dkg-node-store` (#2927) | A new published package that `@origintrail-official/dkg` and `@origintrail-official/dkg-node-ui` depend on. Same `node-ui.db`, same schema version, no migration. `dkg-node-ui` re-exports every moved class from its entry point and from its former deep paths | None for operators. Embedders can keep their imports |
| Store adapters report SPARQL terms that fail validation (#2763) | Nothing is rendered or sent differently. A malformed IRI, literal or blank-node label in an adapter statement is counted in `dkg.store.sparql_invalid_terms_total` and logged at most once a minute per adapter, operation, position and kind, with its length and a fingerprint, never the term | Watch the counter. A later release rejects such terms instead of rendering them as before |
| The periodic Verifiable Memory sweep admits at most eight bound graphs per tick (#2820, #2923) | A node bound to many graphs works through them round-robin over several ticks, which leaves the background store slot to live finalization. An explicit full sweep keeps its complete rotation | None |
| `DKGAgent.stop()` drains Context Graph subscription writes (#2935) | A daemon shutdown with a stuck subscription write can take up to 5 s longer. For SDK embedders, `stop()` can also reject with `ContextGraphSubscriptionPersistShutdownTimeoutError` (`CG_SUBSCRIPTION_PERSIST_SHUTDOWN_TIMEOUT`), which blocks `start()` until `stop()` is retried | Embedders: retry `stop()` on that error |
| Chain reconcile no longer promotes from root-entity shares (#2988) | A Knowledge Asset that a node holds only as a root-entity share from before 10.0.7 is not promoted to Verifiable Memory from that local copy any more; the node fetches it from peers like any other asset it lacks. A Core that was held up by the old search runs many more reconcile passes and recovery requests afterwards. `DKG_VM_RECONCILE_NEGATIVE_TTL_MS` is no longer read | None. Remove `DKG_VM_RECONCILE_NEGATIVE_TTL_MS` if you set it |
| Root-entity publishes are retired at the node (#2991) | `publishFromSharedMemory` called without `contentScopeVersion` is refused with `LEGACY_KA_READ_ONLY`; that includes the remap publish into a sub context graph and its participant signatures. A node ignores a finalization message that is not graph-scoped. `DKG_FINALIZATION_SWM_PAGE_ROWS`, `DKG_FINALIZATION_SWM_MAX_ROWS`, `DKG_FINALIZATION_SWM_MAX_BYTES` and `DKG_DISABLE_SWM_KA_BOUND` are no longer read, and `dkg.store.scan_singleflight_joins_total` and `dkg.store.scan_singleflight_active` are no longer reported | SDK embedders: publish through `publishFromFinalizedAssertion`. Remove the four switches and any dashboard panel on the two metrics |
| A serving Core answers `BUSY` on the batch stream (#2987) | Additive. A Core whose sync responder cannot admit a stream request sends a `BUSY` refusal where it reset the stream before; the requesting node pauses 2, 5 and 10 s and asks the same Core again. An older requester treats `BUSY` as the failed stream it saw before, and a new requester against an older Core still gets resets. New: `dkg.sync.response.total{outcome="busy"}` | None |
| Background contract reads leave together through Multicall3 (#2996, #3025) | On Base, Gnosis and Base Sepolia, background reads of seven storage views share one `eth_call` to Multicall3 (`aggregate3`) where each was a request of its own. Foreground reads (a publish, an API request) are issued as before, and so is every read on a chain without the canonical Multicall3 (NeuroWeb, local chains). RPC usage shows fewer requests under the seven read labels and new ones under `multicall3.aggregate3` and `multicall3.getCode`; the usage snapshot's `consumerVocabularyVersion` is 3. The cold-start walk of the on-chain Context Graph ids is read the same way, 4 requests for 37 graphs where it took 80, still under the consumer `listContextGraphsFromChain`. The daemon's usage log gains `rpc_read_batching` and `rpc_batched_reads` lines | None. A dashboard that sums requests per consumer should include the two new labels. `DKG_DISABLE_RPC_READ_BATCHING=1` turns batching off |
| A read stops starting at an RPC endpoint that refused it (#3020) | An endpoint that answers a read with HTTP 401 or 403 is tried last for that read for ten minutes. It is still tried when no other endpoint answers, and other reads still use it. With the default Base mainnet endpoints, receipt lookups are no longer sent first to the one that refuses them | None. `DKG_DISABLE_RPC_STICKINESS=1` switches it off together with endpoint stickiness |
| A graph whose recovery fetch is refused waits for capacity (#2994) | Only on a node whose own sync admission refuses a Verifiable Memory recovery fetch, such as a Core that admits one background sync at a time: the graph's reconcile pass no longer runs again every 2.5 s, and waiting graphs take the freed capacity in turn. A node whose limiter queues sync work (the default) is unchanged | None |
| A serving node admits one sync request per peer for each of Shared Working Memory and Verifiable Memory (#2971, #3012) | A peer could run one sync request at a time on a serving node. It can now run one for Shared Working Memory and one for Verifiable Memory, within the same three responses at a time and the same queue bounds. A node also asks for byte-budget pages when it syncs Shared Working Memory; a serving node on an older version ignores the hint and serves the pages it always served | None |
| A query scoped to a graph the node does not hold returns an empty result (#2992) | A query scoped to a context graph that the node neither holds nor is subscribed to answered a retryable authority error when the graph's authority could not be settled. It now answers an empty result. Only for a well-formed graph id; a node that holds data of the graph, or has asked to join it, keeps the retryable answer | A client that retried on that error can stop |
| A damaged working-draft record is a server error (#2969, #3009) | The `wm` routes answer 500 with `KA_WM_LIFECYCLE_CORRUPT` when a draft's lifecycle record has duplicate rows or an unexpected shape, where they answered the 409 that tells a caller to reopen the draft. A missing record and an inactive draft keep the 409 | Do not reopen the draft on `KA_WM_LIFECYCLE_CORRUPT`; report it |
| The negative cache of chain reconcile is retired (#2990, #3008) | The `vm_reconcile_negative_cache` table stays in `node-ui.db` and is no longer read, written or pruned. For SDK embedders, the `loadVmReconcileNegative`, `saveVmReconcileNegative`, `deleteVmReconcileNegative` and `deleteVmReconcileNegativesForContextGraph` hooks of a custom subscription store are still accepted and never called | None |
| A synchronous share whose prerequisite is briefly unavailable answers a retryable 503 (#3027) | `POST /api/knowledge-assets/:name/swm/share` answers `503` with `Retry-After: 1`, `code: PROMOTE_RETRYABLE_FAILURE`, `retryable: true` and `retryAction: resume_existing_knowledge_asset`, where it answered 500 with "A promote prerequisite is temporarily unavailable". The promote first repeats the read that failed, for up to 2 s | Send the same share again. The one-shot create with `alsoShareSwm` still reports this case in its 207 body |

### Known issues

- **RFC-64 catalog replay loop**: replays that come back incomplete repeat on
  every reconnect. Keep `rfc64Catalog.rollout.killSwitch` on wherever it is
  set.
- **Recovery through the batch stream depends on the Cores that serve it**:
  only Cores with the switch set serve the stream. A Core that is busy
  answers `BUSY` and is asked again after a short pause, and a stream that
  breaks is opened once more with the same Core (#2979, #2987); a stream that
  stalls without closing is not detected. After a busy attempt, and after a
  broken one on a Core that has already served the graph, the Core keeps its
  turn, but between two stream attempts the node can probe peers without the
  stream. Each such probe is bounded to two minutes while a stream-capable
  Core is connected, three times out of four (#2978), and large assets still
  take minutes each there. Serve the stream from more than one Core that
  holds the graph.
- **The catalog of an unregistered private graph can stay unverified on a
  member** (#2993): after the approval, data and reads reach a member Core
  within seconds and a member Edge after about a minute, but the member's
  catalog status reaches `complete` only after about eight minutes on a
  Core and may not reach it on an Edge, because the curator gives up its
  replay to the approved peer before the member is ready. Delivery and reads
  do not depend on it. These timings were measured before #3036, which
  retries an incomplete private catalog within a short budget; they were not
  measured again.
- **A publish or share to a private graph can answer a retryable error on a
  busy node** (#3044): before a write to a private graph the node resolves
  the recipients, and it accepts them only if its authority facts stayed
  unchanged meanwhile, in three attempts. With several writers at work on
  one node the attempts can run out although nothing about the graph
  changed. A synchronous `vm/publish` then answers 500 with "private
  authority changed while recipient keys were resolving", and a synchronous
  `swm/share` answers its retryable 503. With one client at a time it did
  not occur in 20 publishes on a devnet; with three clients creating,
  sharing and publishing at once on one node, 4 of 38 publishes failed, and
  one retry cleared three of them. Send the same request again, or publish
  through `vm/publish-async`, whose jobs retry this by themselves.
- **Two peers that connect while both are still starting do not sync with each
  other until they reconnect** (#2854): a node learns a peer's protocols when
  the connection opens. Two nodes that both connected before either
  registered its handlers recover on reconnect.
- **A member added to a private Context Graph only by wallet address does not
  receive its Shared Working Memory until it joins** (#2862): the member needs
  the graph's metadata, which the curator sends on an approved join request.
  Have the member send a signed join request; a pre-authorized member is
  approved automatically.
- **A restarted member Edge may not reconnect to its private graph's curator
  Edge if the curator is unreachable** (#2865): approval now carries a
  validated listener hint and recovery retries the curator connection
  (#3058). This does not make an unavailable curator reachable. If automatic
  discovery cannot establish the connection, connect to a reachable curator
  multiaddr with `POST /api/connect`.
- **Copies already stale before the upgrade may wait for another update**
  (#2866): the update lane initially replays about 500 blocks. Older stale
  copies, and refresh targets given up after 24 hours, need the next update
  or an explicit asset fetch. The rate-limited backfill is not in this
  release.
- **The successor of an abandoned shared update draft is shared under the same
  number** (#2964): peers' share gate, the RFC-64 catalog and curator
  confirmation (`swmAwaitCuratorAck`) do not replace a draft with another of
  the same number, so peers may keep showing the earlier draft until the
  update is published, and the replacement replaces the private payload
  sealed under that number.
- **A catalog authority refresh can wait for the next five-minute pass on a
  node with constant store writes** (#2968): a refresh that is composed while
  the node's authority facts change is composed again, up to six more times
  within about four seconds. On a node whose unrelated writes never pause,
  every attempt can be discarded, and a newly approved member then receives
  the catalog only after the next periodic pass.
- **Some lifecycle pointer stamps are still only logged when they fail**
  (#2962): the Verifiable Memory stamps after a confirmed publish, and the
  shared pointer stamp of `publishAsync` between its share and its publish.

### Fixed

- **An approved member can become ready to write to a new registered private
  graph before it has any Verifiable Memory** (#3056, #3057, #3061): catch-up
  can prove that the finalized inventory is empty instead of waiting for
  content that does not exist. Readiness uses current authority and the
  configured finality depth, and remains separate from the outcome of an
  individual peer job.
- **Private Shared Working Memory recovery continues after a member restarts**
  (#3054, #3058): recovery keeps trying until the subscription is ready.
  Approved join notices include an optional validated curator listener hint,
  while notices from older peers remain supported. Membership checks still
  apply to every private read and update.
- **A durably queued join request is reported as pending** (#3062): the node
  tries to recover its curator connection before forwarding the request, and
  a request accepted by the reliable delivery queue retains its automatic
  retries instead of being reported as a delivery failure.
- **Atomic create, finalize and share preserve the supplied author's asset
  allocation** (#3062): these steps use the same reserved asset slot and
  existing lifecycle address. Conflicting reservations are rejected before
  draft metadata changes; valid retries keep their existing allocation.
- **Eligible finalized authority projections remain usable during a read
  circuit cooldown** (#3062): bounded read and sync operations can reuse
  retained evidence when it meets the graph, freshness and current authority
  requirements. Missing or ineligible evidence still defers the operation.
- **Retiring shared state after a finalized publish only holds back shares of
  that asset** (#3053): unrelated assets in the same graph can continue
  sharing. Catalog-wide operations still use a graph-wide fence.
- **A share interrupted while retiring its previous shared state remains
  retryable** (#3051). An unscoped query invalidated by a concurrent write
  now answers a retryable `503 UNSCOPED_QUERY_INVALIDATED` with
  `Retry-After: 1`, where it previously answered 500 (#3048).
- **An approved member can subscribe to a private graph that was never
  registered on chain** (#2871, #2955, #2967): the member held the curator's
  approval and the graph's metadata, but its node had no accepted authority
  for the graph, so `/api/subscribe` answered
  `CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE` and reads and sync were refused. The
  member's node now accepts a proof scoped to itself: the current durable
  approval, the curator and owner, the private single-owner metadata, its own
  membership and delegation, the graph's peer allowlist and the name's proven
  absence from the finalized chain index. Only query, bootstrap and Shared
  Working Memory read, host and sync paths use it. Registration, publication
  and mutation still fail closed, registered chain authority and an accepted
  signed policy keep precedence, and private Shared Working Memory stays
  encrypted to the full roster. Fixes the 10.0.20 known issue.
- **Catch-up of an authorized graph that is not registered on chain is no
  longer judged by Verifiable Memory it cannot have** (#2966): readiness
  takes "not applicable" from the same authority read that admits the caller
  and reports `durablePlane: "not-applicable"`. Nothing is recorded as
  durably verified, and a graph that is registered later needs Verifiable
  Memory again. A finalized registration lookup that has resolved also no
  longer waits for unrelated work of the chain index reader, which made it
  time out. Short authority read timeouts can still occur.
- **A share no longer fails because the graph's own metadata changed under
  it, and a complete graph is reported as complete** (#2992): publishing
  through Shared Working Memory could stall in four ways. A metadata write
  that landed while the agent gate was being read invalidated the read and
  failed the promotion attempt. The decision is now read up to three times,
  and the fences are per context graph, so a write to another graph or to an
  agent profile no longer invalidates a proof over this one. After a
  verified Verifiable Memory copy replaced a shared-memory root, the legacy
  marker of that root stayed behind, and the graph's catalog stayed "known
  incomplete" although every row was present. The marker is now retired,
  under the preparation fence and only when the exact shared-memory graph
  and head are gone. A member approved into an unregistered private graph
  held the data but had no part in the graph's catalog. Such a replica now
  composes catalog authority from its approval proof once the finalized
  index shows that no on-chain graph owns the name; reads and shared-memory
  access keep running the live join proof, so an expired delegation or a
  replaced request is refused as before. And the authority-index reader
  counted a recently cached chain head as an endpoint failure; it now waits
  300 ms and reads once more. A failed promote attempt logs the authority
  reason and where it came from.
- **A share sent right after a Context Graph registration no longer fails**
  (#3027, #3034): for a private graph the share resolves its recipients and
  accepts the result only if the node's authority facts stayed the same
  meanwhile, in at most three attempts. After a registration the node
  reconciles the new graph's gossip subscription several times, and every
  reconcile counted as a change although it writes no fact. A share in that
  span could use up the three attempts, and a synchronous `swm/share`
  answered 500 with "A promote prerequisite is temporarily unavailable". The
  reconcile no longer counts as a change, which also covers the other
  Shared Working Memory writers that resolve recipients. The promote repeats
  its recipient read after 100, 300 and 700 ms, never starting a repeat
  later than 2 s after the first read. What still fails is answered as a
  retryable 503 with `Retry-After: 1`, `code: PROMOTE_RETRYABLE_FAILURE`
  and `retryAction: resume_existing_knowledge_asset`; the same share is
  safe to send again.
- **Catalog catch-up no longer stays incomplete when authority changes
  during publication** (#3036): a private graph's catalog replay that ended
  failed or unverified is requested again within the short retry budget,
  where one answered request was final. A Shared Working Memory inventory
  commit that meets an authority transition is retried, bounded, and logs a
  warning if the authority does not settle. The registration lookup that
  classifies a graph runs in the request lane for authority reads, where it
  waited behind background chain reads until its deadline. An absent name
  binding is answered from the cached finalized projection only while the
  finalized block is unchanged, checked with a fresh head read. And a
  catalog peer is identified by its verified binding for the graph before
  its public profile is consulted.
- **A store rejection before a publish transaction was sent no longer strands
  the job** (#2940, #2941): on 10.0.20 a publish whose pre-send bookkeeping
  was refused by a busy store (`Store scheduler queue wait timeout`) was
  recorded as `tx_submit_timeout`, "a transaction may be on chain, check it",
  for a job with no transaction to check. Nothing could resolve it, and it
  waited at `waitingReason=operator`. When the node can prove that no publish
  transaction was recorded, the failure is now `workspace_unavailable` and
  the same job retries on backoff within its retry budget. A failure after
  the transaction was recorded is still held for a chain check.
- **A transient RPC failure while the publish transaction is prepared retries
  as the same job** (#2942, #2944): when every RPC endpoint failed during
  estimation, population or signing, or the chain reads before
  acknowledgement collection failed, the job was recorded as
  `tx_submit_timeout` or `rpc_unavailable` and waited for an operator,
  although nothing had been sent. It is now retried like the store rejection
  above. The same error after the transaction was recorded, or one that names
  a transaction hash, stays held.
- **Configured RPC URLs no longer appear in publish error messages** (#2945,
  #2948): a provider's HTTP error quotes the request URL, which can carry an
  API key, and the write path passed that text on to HTTP clients, logs and
  persisted job failures. Messages are reduced to host names where they are
  produced and again where a failure is persisted, for every failure code.
  The original error stays reachable as `cause`.
- **A share whose pointer stamp fails after the commit is retried instead of
  reported as success** (#2901, #2959): a store failure while the
  `swmCurrentAssertion` pointer was stamped, after the Shared Working Memory
  commit, was logged and swallowed. The share returned `publishReady: true`,
  the async job succeeded, and nothing stamped the pointer again. The stamp
  now rethrows. A failure the store proves never started is retried directly
  (`failed_retrying` with `nextRetryAt`, or a retryable 503 for a synchronous
  caller); any other failure is requeued by the recovery sweep. The replay
  repairs the pointer under the original share operation id. A job that
  waits for the sweep, which runs at startup and every 30 s, is `failed` with
  `lastError.diagnosticCode: PROMOTE_POST_COMMIT_FAILURE`, and `clear`
  rejects it as `nonterminal` while it has retry budget left, so the record
  the repair needs cannot be deleted in that window. Once requeued it reports
  `lastError.retryable: true`. A synchronous share answers 503 with
  `retryable: true` and `retryAction: resume_existing_knowledge_asset`
  (#2963, #3004).
- **A Knowledge Asset whose earlier update was finalized but never published
  can be updated again** (#2958, #2961): a draft of an already-published
  Knowledge Asset is now numbered one above its latest *confirmed* version
  instead of one above its last *finalized* draft, so an abandoned finalized
  update no longer burns a number that `update()`, the publisher and the chain
  then refuse. A draft sealed under any other number is refused with `409
  PUBLISH_INTENT_STALE` (naming the numbers and the recovery) instead of
  failing as a retryable `rpc_unavailable` that looped on every re-submit, and
  `wm/finalize` now returns `assertionVersion` and `kaUal`. KAs already stuck
  need `POST /api/publisher/clear-job` for the failed job, then `wm/pull-from`
  (`layer: "swm"`), `wm/finalize`, `swm/share`, `vm/publish-async`. **Known
  limits** (tracked in #2964): the successor of an abandoned *shared* draft is
  shared under the same number, which peers' share gate, the RFC-64 catalog
  ("strictly newer" rule) and curator confirmation (`swmAwaitCuratorAck`)
  do not yet replace, so peers may keep showing the earlier draft until the
  update is published; and the replacement replaces the private payload sealed
  under that number.
- **A caller that stops waiting no longer gets a healthy managed Oxigraph
  restarted** (#2933): on the daemon-managed `oxigraph-server` backend, a
  read whose caller gave up after the request was sent was handed to the
  deadline coordinator, which killed and restarted Oxigraph 30 s later even
  when the query had long finished. Any read with its own budget could do
  this, such as an API client that disconnects from `/api/query` or the
  per-row reads of the Context Graph list, and queries failed with
  `STORE_OPERATION_TIMEOUT` during the restart. The abandoned request now
  runs to its end and the restart is withdrawn when its answer ends cleanly.
  A query that really outlives the client deadline is still reclaimed, and an
  abandoned answer with more than 1 MiB left to read is cancelled and still
  ends in a restart at the deadline.
- **A Core no longer searches its old workspace operations for every
  Knowledge Asset it does not hold** (#2988): when chain reconcile found no
  state of the asset's own for a registered Knowledge Asset, it compared
  every workspace operation the context graph had ever recorded with the
  chain root, one read across the whole Shared Working Memory graph family
  per operation. On a graph with a few thousand operations from before
  10.0.7 and a few thousand assets, that took about an hour of store time
  per missing asset and matched nothing, a write to the graph made the next
  sweep repeat it, and every other background read waited behind it,
  including the reads that serve recovery to other nodes. Chain reconcile now
  decides from the asset's own state: an asset the node does not hold is
  queued for recovery from peers without a chain read, and the marker of an
  asset already in Verifiable Memory still settles it.
  `DKG_VM_RECONCILE_NEGATIVE_TTL_MS` is no longer read.
- **A graph whose recovery fetch is refused waits for capacity instead of
  repeating its reconcile pass** (#2994): when a node's own sync admission
  refused a Verifiable Memory recovery fetch, the reconcile pass ended and
  ran again 2.5 s later with all of its chain reads, and was refused again
  while the capacity was still in use. On a node that admits one background
  sync at a time and follows several graphs with missing assets, every such
  graph but one was in that loop. One hour on such a node: 586 passes and
  1,160 refusals for 38 reconciled assets, with the whole background RPC
  budget spent on the passes and 255 chain reads dropped after waiting for
  it. The loop is not new; it became the main cost of chain reconcile once
  the pass itself got fast (#2988). A refused graph now waits in arrival
  order and is nudged when the limiter can take its fetch, which costs no
  chain read, and a graph that just fetched goes behind the graphs already
  waiting. A node whose limiter queues sync work, the default, seldom
  refuses a fetch and is unchanged.
- **The first recovery after a cold start no longer waits for the periodic
  sweep** (#3024): a reconcile pass starts by asking the chain whether the
  node may read the graph. In about the first minute after a cold start
  that read was often not admitted within its deadline, behind the node's
  own start-up chain reads. The pass then ended with "does not exist or is
  not subscribed locally" although the chain had not been asked, and the
  next attempt was the periodic sweep, 60 s later. An unanswered read is now
  told apart from a refusal: the graph waits and is asked again every 2.5 s,
  one graph at a time. A denial and an "unknown" answer from the chain end
  the pass as before, and so does every outcome of a reconcile an operator
  requested. In a cold recovery of a 564-asset graph the first exchange
  started 76 s after the start, where earlier runs took 81 to 87 s, or 120
  to 139 s when the pass had failed.
- **A receipt lookup no longer starts at an RPC endpoint that refuses it**
  (#3020): an endpoint can serve contract calls and refuse another kind of
  request by policy. One of the three default public endpoints for Base
  mainnet answers every `eth_getTransactionReceipt` with HTTP 403. The
  failover client keeps one endpoint preference for all reads, so while that
  preference pointed there each receipt lookup was sent there first, refused
  and repeated elsewhere; the refusal also cleared the preference, which
  sent the next contract call back to a primary that throttles. The client
  now remembers for ten minutes which endpoint refused which read (HTTP 401
  or 403) and starts that read at the others. The refusing endpoint is tried
  last, never dropped, and keeps serving other reads. In a recovery of a
  564-asset graph, refused lookups fell from 81 to 3 and failovers from 168
  to about 50.
- **A busy Core no longer looks like a broken stream during public-graph
  recovery** (#2985, #2987): a serving Core whose sync responder was full
  reset the batch stream after its ten-second queue wait and sent nothing.
  The recovering node could not tell that from a broken connection: it
  retried once into the same queue and then spent minutes on peers that do
  not serve the stream. The Core now answers `BUSY`, logs one line with the
  stage and the limiter's state, and counts it in
  `dkg.sync.response.total{outcome="busy"}`. The requester pauses 2, 5 and
  10 s and asks the same Core again. A stream attempt that ended busy, or
  broke on a Core that has already served the graph, no longer costs the
  Core its turn in the peer rotation: the Core is left alone for 15 s, keeps
  one of the pass's peer slots and is asked again in the same pass.
- **`wm/discard` and `wm/write` on a shared or published Knowledge Asset
  answer 409** (#1425, #2581): such an asset has no working draft. The routes
  returned the engine's `KA_WM_LIFECYCLE_REQUIRED` as an unclassified 500;
  they now answer 409 with that code, and the asset stays as it was.
- **A damaged working-draft record is reported as a server error** (#2969,
  #3009): duplicate state or memory-layer rows and unexpected query result
  shapes fail with `KA_WM_LIFECYCLE_CORRUPT` and HTTP 500. The routes
  answered the 409 that tells a caller to reopen the draft. A missing record
  and an ordinary inactive draft keep the 409.
- **An agent restarted in place keeps receiving gossip** (#2934, #2970,
  #3005): `stop()` followed by `start()` on one `DKGAgent` built a new gossip
  manager but kept the records of what was subscribed on the old one, so the
  restarted agent subscribed nothing and stayed deaf to Shared Working
  Memory, registration and finalization gossip until the process restarted.
  The manager and its five wiring registries are now one session that a
  restart replaces as a whole, so a callback still running for the retired
  session cannot install wiring on the new manager. The daemon starts one
  agent per process and was not affected; SDK embedders were.
- **`stop()` waits for Context Graph subscription writes** (#2935): a
  subscription write issued just before shutdown could still be running
  while the daemon closed its stores. `stop()` now drains them, bounded to
  5 s, and `start()` reopens admission. If the drain times out, the daemon
  keeps its stores open and retries, as it does for its other drains.
- **`@origintrail-official/dkg-core/dist/absolute-rfc3987-iri.js` resolves
  again** (#2926): 10.0.19 moved `isAbsoluteRfc3987IriV1` to
  `@origintrail-official/dkg-rdf-utils`, which removed this published
  deep-import path. The old path now re-exports the rdf-utils function; new
  code should import it from rdf-utils.
- **The guide that the literal size error links to exists again** (#2973,
  #2997): a write refused with `OVERSIZED_RDF_LITERAL` pointed to
  `docs/use-dkg/large-content.md`, which was missing. The guide is restored
  and linked from both documentation indexes. It states the limit (60,000
  bytes of the serialized literal in Java modified UTF-8), the fields of the
  HTTP 400 answer and the two supported patterns: ordered chunks, or an
  external reference with URI, hash, size and excerpt.
- **A legacy chat turn linked to two sessions no longer completes both**
  (#2981, #3010): such a turn supplied its persistence status and its
  completed reply to either session. Reads, transition writes and
  graph-delta watermarks now prefer a subject that one session owns, and new
  and recovery writes use a session-scoped subject when none can be
  attributed.

### Changed

- **The dashboard receives the node-operator token only on trusted local
  requests, and node-wide operations require a node-admin token** (#2764):
  the served dashboard page carried the token for every caller that could
  reach `/ui`. It is now embedded only for a loopback client that names the
  loopback interface in `Host` and sends no proxy forwarding header; every
  other caller loads the same page and is asked for a token, which every
  dashboard API client then uses. Node-wide mutations and reads of node-wide
  operational data require the same node-admin scope as the other
  operator-only routes: an agent-scoped token receives `403`, the
  node-operator token and auth-disabled mode keep full access. The upgrade
  table lists the routes.
- **Root-entity publishes are retired at the node** (#2991): every default
  publish and update path has named the Knowledge Asset's own graph since
  10.0.7. Two root-entity paths remained. A finalization message without
  that scope made the receiving node read Shared Working Memory by root
  entity across the whole graph family and promote a match; the node now
  ignores such a message with one log line, and its asset reaches Verifiable
  Memory through chain reconcile and sync. `publishFromSharedMemory` called
  without `contentScopeVersion` published a caller-selected slice as a
  root-entity asset, which Cores have refused to acknowledge on public
  graphs since 10.0.19; the method now refuses it up front with
  `LEGACY_KA_READ_ONLY`. That also ends the remap publish into a sub context
  graph and its participant signatures, which existed only on that path.
  The metrics `dkg.store.scan_singleflight_joins_total` and
  `dkg.store.scan_singleflight_active` and the switches
  `DKG_FINALIZATION_SWM_PAGE_ROWS`, `DKG_FINALIZATION_SWM_MAX_ROWS`,
  `DKG_FINALIZATION_SWM_MAX_BYTES` and `DKG_DISABLE_SWM_KA_BOUND` went with
  the code they belonged to.
- **Cores do less store work in the background** (#2820, #2908, #2919,
  #2923): the Verifiable Memory promotion audit checks 64 signed copies with
  one query, where a pass over 1,000 copies issued one query per copy. The
  periodic chain-promote sweep admits at most eight bound graphs per tick and
  continues round-robin, so graphs that keep deferring no longer crowd out
  live finalization on the single background store slot. The six store-wide
  counts behind the dashboard are cached for 30 s and shared by concurrent
  callers.
- **Background contract reads leave together through Multicall3** (#2996):
  a node's request budget counts JSON-RPC requests, and background work gets
  a fifth of it, two requests a second by default. Recovery of a public
  graph read the same few contract views for one Knowledge Asset after
  another, one request per view, and spent most of its time waiting for that
  budget. Background reads of seven storage views (`kaToContextGraph`,
  `getContextGraphKaAt`, `getContextGraphKaCount`, `getLatestMerkleRoot`,
  `getKnowledgeAssetUpdateContext`, `getLatestMerkleRootPublisher`,
  `getLatestMerkleRootAuthor`) now share one `aggregate3` call, evaluated at
  one block. Only in the background request class, and only where the
  canonical Multicall3 bytecode is deployed, which the adapter checks by
  code hash: Base, Gnosis and Base Sepolia. One aggregate request is out at
  a time and the reads that arrive meanwhile leave in the next one, so a
  batch grows exactly when requests are scarce; a request that has been out
  for five seconds stops holding the others back, up to four. A batch
  answers only with a value decoded from a successful inner call. A failed
  request, a reverted inner call and a result that does not decode are each
  answered by the read itself, issued directly, so every error is the one
  callers already handle. Three failed aggregate requests in a row pause
  batching for a minute. A recovery pass also re-verifies the assets of a
  fetched batch side by side, where it took them one after another. A fresh
  node recovering a 564-asset public graph through public endpoints made
  4,350 requests where it had made 8,509, and finished in 31.1 minutes where
  it had taken 54.5. `DKG_DISABLE_RPC_READ_BATCHING=1` turns it off.
- **The receipt of a first publish is requested with the authentication
  views** (#3021): authenticating a fetched graph-scoped asset read three
  views, checked them, and only then read the publish receipt: two chain
  round trips in a row for every asset, and recovery stores one asset at a
  time. The receipt an asset names is fixed by the asset's own metadata, so
  its request now leaves with the views. Results and errors are the same,
  reported in the same order: the receipt is still consulted last, and an
  early request that found no publish is repeated once after the views have
  passed. A copy that fails a check on the views now also costs the receipt
  request that was already sent. With the endpoint fix above (#3020), the
  same 564-asset recovery authenticated and stored an asset in 1,159 ms at
  the median where it took 1,360 ms, and the time per asset while assets
  arrive fell from 3.20 s to 2.86 s.
- **The on-chain Context Graph enumeration is read in aggregate requests**
  (#3025): at a cold start a node lists every Context Graph that exists on
  chain. The walk cost two `eth_call`s per id plus three requests per page
  of 16 ids, 80 requests for a chain with 37 graphs, all of them background
  requests. At two background requests a second it kept that budget full
  for more than half a minute, and every other background read of the
  start-up waited behind it. The walk now asks for both views of up to 32
  ids in one request at the range's anchor block and reads 64 ids per page:
  4 requests for the same chain. An id without a usable answer is read on
  its own, a failed request falls back to reading id by id, and a range is
  the longest prefix that could be read, so the cursor never passes an id
  that was not read. Behind the same bytecode check and the same switch as
  the shared batch above. A fresh node recovering a 564-asset public graph
  started its first exchange 40 s after the start, where it took 76 and 82 s
  in the two runs before.
- **One peer can recover Verifiable Memory while it syncs Shared Working
  Memory** (#2971, #3012): a serving node admitted one sync request per peer
  at a time, so a node's recovery and its shared-memory sync waited for each
  other there. It now admits one request per peer for each of the two,
  within the same three responses at a time and the same queue bounds; both
  stages of a batch-stream exchange count as Verifiable Memory. Shared
  Working Memory data and metadata pages honour the negotiated row hint
  within the response byte budget, and their snapshot stays pinned through
  the empty page that ends the phase. A full batch of the finalization
  recovery worker is followed by one poll interval, 5 s, where the next
  batch started at once. A Verifiable Memory manifest query for named assets
  is scoped to them. Metadata that carries both compatible confirmation
  labels is read as a transaction, which keeps its receipt check; it was
  rejected.
- **A query scoped to a graph the node does not hold returns an empty
  result** (#2992): when the graph's authority could not be settled, such a
  query answered a retryable error. Only for a well-formed graph id, and
  only on a node that holds no data of the graph and has not asked to join
  it.
- **A store queue timeout names the work that held the slots** (#2922):
  `Store scheduler queue wait timeout` named only the operation that waited.
  The daemon now also logs up to three of the oldest operations admitted at
  that moment, at most 16 warnings a minute. They are an observation, not a
  proven cause. The error contract and the 503 body are unchanged.
- **Store adapters format SPARQL terms through one validated serializer, in
  observe mode** (#2763): the Oxigraph, SPARQL-HTTP and Blazegraph adapters
  each built statements by string interpolation, and a malformed IRI lost
  its breaking characters instead of being rejected, which silently pointed
  the triple at another resource. All three now use one serializer. A term
  it rejects is counted (`dkg.store.sparql_invalid_terms_total`) and logged
  without its content, then rendered exactly as before; well-formed terms
  render byte-identically. A later release turns the rejection on.
- **Faster SPARQL result decoding and literal escaping** (#2909, #2910):
  trusted SELECT results decode about 10% faster in a 1,000-row benchmark,
  and canonical literal escaping is 13% to 27% faster in its microbenchmark.
  Outputs are identical.
- **Store adapters also report relative and RFC 3987-invalid IRIs** (#2797):
  the counter above saw only terms with characters that break SPARQL. A
  relative IRI, such as the datatype in `"42"^^<integer>`, is resolved by
  Oxigraph server and Blazegraph against their own endpoint URL, so what is
  stored depends on the node; an IRI that RFC 3987 rejects fails the write on
  Oxigraph and is stored as is on Blazegraph. Both are now counted, as
  `kind=relative-iri` or `kind=rfc3987-iri` (with `position=datatype` for a
  literal's datatype), on every adapter write: inserts, graph and subject
  replacement and the RFC-64 author commit. Still observe mode: nothing is
  sent differently. Raw `update(sparql)` statements are not covered.
- **Shared Working Memory materialization skips an unchanged assertion graph**
  (#1963, #2624): a successful validation is remembered by assertion graph,
  expected digest and expected quad count, so an unchanged non-empty
  descriptor needs neither the count nor the read-back again. Only on the
  embedded Oxigraph backends, where the node observes every write; at most
  1,024 entries, for 30 s each.
- **A sync page is decoded once** (#1665, #2611): an accepted response body
  was decoded by retry validation and again before parsing. A rejected busy
  attempt also no longer stays in scope of a later accepted page.
- **A failed network admission probe is warned once** (#1578, #2615): the
  connection-open wrapper repeated the warning the admission coordinator had
  already logged, which doubled warning volume under routine peer churn.
- No behaviour change: the chain adapter's name-registry scan policies are
  decided per scan mode in one place (#1484, #2613); the catch-up proof
  model has its own module (#2008, #2598); the RFC-64 author-catalog path
  verifier normalizes path nodes once (#2631); the async publish failure
  mapper is an ordered rule table (#1974, #2617); the async-promote worker
  normalizes its log sink once at its boundary (#2315, #2629); the
  publisher decides how a failed execution is recorded in one pure function
  (#2943, #2950); the Shared Working Memory materialization memo has its own
  module, keyed by assertion graph (#2982, #3000); the reconcile admission
  wait takes one required capacity read, and sync admission and its refusal
  probe build their terms in one place (#2995, #3001); recovery transport
  candidates are classified once and ordered by fixed tiers (#2989, #3002);
  and publish receipts are decoded without a read policy and enriched once,
  with recovery timing, experiment policy and preparation each in a module
  of its own (#2951, #3016). Chain reconcile's unused inline fetch mode,
  workspace fingerprint and negative cache are removed, about 2,600 lines
  (#2990, #3008). The parser of the promote stage tag has its own daemon
  module (#3029, #3030).
- Repository layout: one-off data and old tooling moved to `misc/`, and more
  root files moved next to what they configure (#2924, #2957). Anyone who
  keeps a `<chain>_distribution_ledger.json` under the former root
  `snapshots/` must move it to `misc/snapshots/` before running
  `distribute-publisher-trac.ts` again.

### Added

- **Verifiable Memory of a registered public graph can be recovered through a
  batch stream** (#2939, #2956, #2978, #2979, #2987): a node fetched each
  missing Knowledge Asset as small exact pages over the sync protocol, and the
  serving node repeated store reads for every page. A serving node can now
  export a whole asset once, bounded and compressed, and send up to ten
  assets over one duplex stream, two ahead of the receiver's
  acknowledgements. The receiver verifies each asset against its chain-bound
  root, authenticates it and stores it atomically before it acknowledges it,
  as on the ordinary path, and what it stored before a failure stays stored.
  The stream is opt-in with `DKG_EXACT_BATCH_STREAM_ENABLED`: a Core serves
  it, any node requests it, only for graphs registered as public and only
  from peers that advertise the protocol. A stream that breaks is opened once
  more with the same peer for the assets not yet stored, after waiting up to
  15 s for the peer to be connected again; a refusal other than `BUSY`, an
  asset the node rejects, a cancellation and a second break are not retried.
  A Core that cannot admit a stream request answers `BUSY`: the node pauses
  2, 5 and 10 s, asks it again, and the Core keeps its turn in the peer
  rotation. While a stream-capable Core is connected, an attempt on a peer
  without the stream is bounded to two minutes; proven holders and every
  fourth attempt for an asset on a peer keep the ordinary budget. Every
  exchange that stops early logs one `Exact batch requester failure` line
  with where the failure came from (`origin=stream`, `refusal`, `cancelled`
  or `other`) and the last stage that completed.
- **A recovering node can prepare its next batch** (#2946, #2947, #2954,
  #2956): around each exchange a recovery pass reads how large its targets
  are and whether the graph is registered as public, and those chain reads
  wait for the node's background request budget. Sizing reads that timed out
  there cut a ten-asset batch to three or four, and one missed
  registered-public read moved a whole pass off the stream. With
  `DKG_VM_RECOVERY_PREFETCH_ENABLED=1` (or `vmRecoveryPrefetchEnabled: true`)
  the node sizes the next batch in advance with at most two reads in flight,
  keeps those hints for at most 60 s and uses them only to decide how much to
  fetch. It asks once more for the registered-public answer when that was
  unavailable and a stream-capable peer is connected, and reads it once per
  pass instead of twice. Every asset is still authenticated with its own
  reads when it is stored. Independently of the switch, recovery no longer
  reads the block header of each publish receipt, which it never used. On an
  earlier build of this change, one full cold run of a 564-asset graph
  against the live network, with the stream on in both runs, recovered all
  564 assets in about 100 minutes with preparation and 193 in two hours
  without.
- **Recovery reports where its time goes** (#2947): every exact recovery
  batch and pass logs its phases (roster, transport, authority, peer
  readiness, sizing, exchange, post-fetch) with the background chain requests
  each made and how long they waited, and one line per attempt names the wire
  it chose. The chain adapter keeps bounded histograms of local admission
  wait and endpoint latency per request class. Always on; observation only.
- **Finalized snapshots can be cleaned up after a grace period** (#2906,
  #2930): a completed graph-scoped publish removed its Shared Working Memory
  graphs but left its snapshot file, which was collected only under disk
  pressure. With `sharedMemoryPublicSnapshotStorage.gc.finalizedCleanupEnabled`
  the publish records a retirement marker that survives restart, and the
  background collector deletes the file and its page index after
  `finalizedRetentionMs` (24 hours by default) once no operation references
  the digest. A failed, missing or timed-out reference check keeps the file.
  A Core's own StorageACK copy rows for the published asset no longer keep
  the file referenced. The collector's position survives restarts, and under
  hard disk pressure a marked file becomes eligible before its grace period
  ends. Off by default; see `docs/use-dkg/swm-public-snapshot-gc.md`.
- **An async publish job says why it is not moving** (#2942, #2944, #2945,
  #2952): `retryState` gains a derived `blocker { code, summary, missing? }`.
  For a held job it names every gap of the record (hash, signer, claim,
  pinned identity, operation marker, CREATE nonce, UPDATE intended root) or
  whether this node can act on a complete one (`recovery_not_configured`,
  `chain_recheck_pending`); for a retryable job without a transaction it says
  why nothing automatic moves it (`not_auto_retryable`, `auto_retry_disabled`,
  `retry_not_scheduled`); and `retry_budget_spent`. A job that waits for a
  chain re-check also carries `lastCheck { outcome, at }`: the chain's latest
  verdict, or a reason such as `rpc-unavailable` or `absence-unproven`, kept
  in memory per running daemon. `dkg publisher job` prints `retryState`. See
  *Held jobs* in `docs/use-dkg/async-publisher-wallets.md`.
- **`@origintrail-official/dkg-node-store`** (#2927): the daemon's protocol
  persistence (outbox, message idempotency, sync checkpoints, changelog
  cursors and era guard, Knowledge Asset numbers, the chain-event log and its
  cursors) moves out of the dashboard package into its own package. No
  behaviour change: the stores still use `node-ui.db` and its schema.

## [10.0.20] - 2026-09-28

A fast-follow to 10.0.19 that fixes both of its known issues: on-demand
subscriptions that stopped syncing partway, and on-chain id claims in the
shared `ontology` graph that bound without proof from this node's chain. It
also fixes a fingerprint mismatch that kept received assets with escaped
non-ASCII text out of Verifiable Memory, a startup that could hold a node's
API for minutes while it re-checked persisted subscriptions on chain,
main-thread pauses that grew with a node's peer traffic and uptime, RFC-64
catalog verification whose CPU cost grew with the square of a bucket's rows,
a publisher's finalizations held behind its own failing inbox entries, and a
managed Oxigraph that outlived a killed worker and held the store.
Edges now reach holders of public graphs they are not connected to,
members of public graphs that were never registered on chain keep Shared
Working Memory after their join is approved, even across a restart, and
auto-update applies on nodes that restart often.

Members pick up the update from the chain update event. A Knowledge Asset
update now triggers a bounded refresh of confirmed Verifiable Memory copies
on other holders, including after a member restarts. A private share can reach
a member added by address once its profile is reachable, a refused outsider
receives a clear result, and brief store or PCA funding-read outages no longer
make eligible work fail permanently.
**No smart-contract, ABI, wire-protocol or deployment registry changes are
required.**

### Upgrading from 10.0.19

| Change | Impact | Action |
| --- | --- | --- |
| Startup waits at most 10 s on chain authority for persisted Context Graph subscriptions (#2815) | Subscriptions not checked within 10 s of start are inactive until background authority recovery checks them, usually within minutes. Until then `GET /api/context-graph/subscriptions` lists them under `rehydration.dormantReasons.authorityUnavailable`, and a Core declines StorageACKs for such a graph with the retryable `CORE_TEMPORARILY_UNAVAILABLE`. Subscriptions beyond the activation cap still wait for rolling activation | None. After a restart, `authorityUnavailable` should shrink within minutes; an entry that stays is a graph whose authority this node cannot read |
| An on-chain id claim in the shared `ontology` graph binds only when this node's chain proves it (#2777) | `dkg context-graph list` stops showing one on-chain id under several graph names. A Core accepts StorageACKs for a graph that commits no on-chain name (bytes32(0), legacy) only through its own subscription to that graph under that id; an `ontology` claim alone is declined with the retryable `CORE_VM_PROMOTION_UNAVAILABLE` | Subscribe the Cores that must host such a legacy graph. Graphs that commit a name are unaffected |
| The startup metadata relocation has a 30 s budget, and the node withholds `ontology` from peers and queries until relocation finishes (#2787) | A node with a large legacy `ontology` graph serves sync and opens its API sooner; peers see its `ontology` a little later | None |
| The auto-update hold-off deadline is stored in `<DKG home>/.update-holdoff.json` (#2785) | A node that restarts during its rollout hold waits only for the time left instead of drawing a new hold | None. Deleting the file only makes the node draw a new hold |
| Edges fetch the `agents` phonebook on demand (#2778) | For a public wallet-scoped graph whose owner is not in the local phonebook, an Edge fetches the phonebook once from one to three connected, network-admitted peers (Cores first), bounded to 120 s and then backed off | None. `onDemandAgentsPhonebook: false`, or `DKG_ON_DEMAND_AGENTS_PHONEBOOK=0`, turns it off |
| Managed Oxigraph runs under the parent watchdog on Linux and macOS, also without memory limits, and the daemon records each launch's owner in the store directory (#2775) | The daemon's stop and restart signals reach Oxigraph through the watchdog's process group, so a worker the supervisor kills no longer leaves Oxigraph holding the store. On the first start after upgrading, a node stops an orphaned Oxigraph from an earlier release that runs this node's store and was reparented to PID 1 | None. A lock holder the daemon cannot attribute to this node is logged and left running; stop it by hand if the node then cannot start |
| A public graph that was never registered on chain keeps plaintext Shared Working Memory after a join approval (#2827) | SWM on such a graph works in both directions only when the curator and its members all run 10.0.20. A 10.0.19 member still rejects the curator's plaintext shares and cannot share itself. Sender Key setup gains the terminal reason `agent-gate-unavailable`, returned when the receiver cannot evaluate its agent gate without a software or configuration change; older senders already treat unknown reasons as terminal | Upgrade every node that takes part in such a graph |
| A Knowledge Asset update refreshes other holders' confirmed Verifiable Memory copies from the `KnowledgeAssetUpdated` chain event (#2858) | Each stale held asset needs one chain-root read and an exact fetch from a holder. Pending refresh work is replayed after restart; a target that remains unsettled for 24 hours in one process is given up with a warning | Monitor `vmPromotion.refresh` in `/api/status`. If a target is given up, explicitly fetch the asset or wait for its next update |
| Members pick up the update from the chain update event (#2858) | 10.0.20 members pick up the update from the chain update event | Upgrade participating members |
| An inconclusive PCA funding read is retryable (#2868) | A failed funding RPC read no longer means that the wallet has insufficient funds. Async publishing retries it, and synchronous `/vm/publish` returns a retryable 503 rather than a generic 500 | Retry a 503 after `Retry-After`; investigate sustained RPC unavailability. A confirmed shortfall remains terminal |

### Known issues

- **RFC-64 catalog replay loop**: replays that come back incomplete repeat on
  every reconnect. Keep `rfc64Catalog.rollout.killSwitch` on wherever it is
  set.
- **Two peers that connect while both are still starting do not sync with each
  other until they reconnect** (#2854): a node learns a peer's protocols when
  the connection opens. 10.0.20 also accepts the pooled sync protocol, which
  a peer's first sync request reveals, so a peer that connected while starting
  is used as soon as it syncs (#2822). Two nodes that both connected before
  either registered its handlers still recover on reconnect.
- **A member added to a private Context Graph only by wallet address does not
  receive its Shared Working Memory until it joins** (#2862): the member needs
  the graph's metadata, which the curator sends on an approved join request.
  Have the member send a signed join request; a pre-authorized member is
  approved automatically.
- **A restarted member Edge may not reconnect to its private graph's curator
  Edge** (#2865): it reconnects to bootstrap Cores, which do not serve the
  graph's private content. Its Shared Working Memory recovery and Verifiable
  Memory refresh retry until it reaches the curator. Connect it to the
  curator's multiaddr with `POST /api/connect`.
- **A newly approved member cannot subscribe to a private Context Graph that
  was never registered on chain** (#2871): its local membership metadata is
  present, but the remote graph has no accepted unregistered authority, so
  `/api/subscribe` returns `CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE`. Register the
  private graph before inviting members on other nodes.
- **Copies already stale before the upgrade may wait for another update**
  (#2866): the update lane initially replays about 500 blocks. Older stale
  copies, and refresh targets given up after 24 hours, need the next update
  or an explicit asset fetch. A rate-limited backfill is planned for 10.0.21.

### Fixed

- **Members pick up the update from the chain update event** (#2858).
- **Verifiable Memory refreshes after a Knowledge Asset update** (#2858): a
  holder of an earlier confirmed copy no longer keeps that version indefinitely.
  The chain update event queues a refresh, compares the local and chain roots
  and versions, and fetches the current assertion from a holder without
  rolling a newer copy back. The update lane holds its durable cursor below
  unresolved work, so a restart replays pending events. A target still
  unresolved after 24 hours in one process is reported and released.
- **A private share reaches a member whose encryption key was not yet in the
  sender's phonebook** (#2849): a curator that pre-authorized a member by
  address can fetch the `agents` phonebook for missing keys in one bounded
  request, then resolve recipients again. A key still unavailable yields an
  actionable share error.
- **A peer that connected while starting is used for sync** (#2822): the
  pooled sync protocol revealed by its first sync request now counts as sync
  support, allowing Random Sampling repair and exact Verifiable Memory fetches
  over that connection.
- **An outsider's catch-up of a private graph reports the refusal** (#2856):
  instead of failing with an ambiguous transport message, it ends
  `unreachable` with a hint to send a signed join request.
- **Subscription admission and catch-up follow verified graph authority**
  (#2874): a persisted remote subscription stays dormant while current
  authority is unavailable, while an approved member of a registered private
  graph can still join and recover historical Verifiable Memory. A registered
  public subscriber fetches the graph declaration from connected peers before
  catch-up, also when its on-chain name hash resolves to the cleartext id.
- **A finalization retries promptly after a briefly busy store** (#2819): a
  transient busy result no longer parks the work for six hours or risks
  rejection after its live window.
- **An inconclusive PCA funding read no longer becomes a confirmed shortage**
  (#2868): strict publisher selection keeps RPC failure retryable, while a
  confirmed inadequate balance or PCA coverage remains terminal. Synchronous
  `/vm/publish` returns a sanitized, retryable 503 for the inconclusive case.
- **`chain.boundedAuthorityReads` takes effect** (#2753): the setting now
  reaches the chain adapter; authority-sensitive requests still read live.

- **`dkg subscribe` without `--save` no longer stops syncing a public graph
  partway** (#2782): since 10.0.13 an on-demand subscription, the CLI default, lives
  only in the running node process, but the chain reconciler still saved its
  progress as a durable subscription row. Every sweep failed with `Cannot
  acknowledge join approval for "<graph>": durable subscription intent or
  host state is missing`, the cursor never moved past its first window, and
  knowledge assets the initial fetch had missed were never fetched: a Base
  mainnet node stayed at 19 of 25 until the graph was subscribed again with
  `--save`. The reconciler now advances an on-demand subscription's cursor in
  memory and, like the subscription itself, writes nothing durable for it.
  Saved subscriptions persist their cursor as before. A Core that hosts a
  graph subscribed on demand saves its host-only cursor instead of failing
  the same way, and an on-demand subscription that is still unbound takes its
  on-chain id in memory during sync instead of failing too.
- **On-chain id claims in the shared `ontology` graph bind only when this
  node's chain proves them** (#2777): the `ontology` system graph is shared by
  every network and deployment, and store discovery bound every
  `dkg:ContextGraphOnChainId` claim in it unchecked. A Base mainnet Edge held
  213 such rows over 91 distinct ids, while Base has 34 Context Graphs;
  `dkg context-graph list` showed one id under several names, and subscribing
  by a name hash could create a row keyed by the hash whose Verifiable Memory
  fetches came back empty. A claim now binds only when the slot it names
  commits the graph's name on this node's chain. Bindings the chain refutes are
  cleared as each slot is observed, and a subscription keyed by a slot's name
  hash that never recorded it is repaired. A slot that commits no name proves
  no claim.
- **Shared Working Memory works after a member joins a public graph that was
  never registered on chain** (#2827): on 10.0.19, once a curator approved a
  member into a public Context Graph created without a chain registration,
  Shared Working Memory (SWM) failed in both directions. The curator read the
  allowlist the approval writes as a read gate and switched its shares to
  Sender Key encryption, which the member rejected (`sender-not-allowed`). The
  member could not resolve SWM authority for a graph it did not create, so its
  own shares retried until exhausted, and it never installed the curator's
  allowlist. An external team running public peer-to-peer graphs with members
  hit this on every share after an approval. Such a graph now keeps plaintext
  SWM while its accepted owner-signed public policy governs it, members take
  its authority from the node's finalized chain index, and an approved member
  installs the curator's allowlist once the curator's snapshot proves its
  membership, on registered public graphs too. A later on-chain registration
  of the name wins as soon as the index shows it.
- **A member that restarts during its join recovers instead of staying cut
  off** (#2832): a member whose join approval is restored at startup in
  restricted pending-metadata mode fetches the curator's metadata once before
  it opens Shared Working Memory, Verifiable Memory and recovery for that
  graph. If that single attempt failed, nothing retried it, and the member
  kept every data lane for the graph closed until its next restart. This is
  most likely right after a restart, while the node is still rebuilding its
  finalized authority index and its RFC-64 authority reads are throttled. The
  #2827 acceptance scenario hit this on a loaded devnet. The recovery now
  retries with backoff (15 s, 30 s, 60 s, 120 s, then every 5 minutes) while
  the approval is still pending, and stops once it completes, the approval is
  gone, authority is denied, or the node stops.
- **A node no longer scans the whole chain registry to share into a graph it
  joined that was never registered on chain** (#2842): when it shared into a
  Context Graph it did not create, and when it confirmed the graph's metadata
  after joining, a node resolved the graph's on-chain id with a live scan of
  every `ContextGraphCreated` event. For a graph that was never registered,
  the scan covers the chain's whole history, so on a public chain a share
  waited minutes and cost thousands of `eth_getLogs` calls. Nodes with the
  finalized authority index now take the id from that index.
- **A received copy with escaped non-ASCII text reaches Verifiable Memory
  again on the receiving node** (#2813): a node records a fingerprint of each
  Shared Working Memory copy it takes in, and finalization recomputes it from
  the triple store. A copy arrives as N-Quads text whose literals can carry
  `\uXXXX` escapes (non-ASCII text, or an emoji as a surrogate pair), while the
  store returns them decoded, so the fingerprints differed. Such assets failed
  finalization with `graph-scoped content does not match its durable head`,
  although their count and Merkle root matched the chain, and reached
  Verifiable Memory only through the slower chain-promote fallback. A
  received copy is now rewritten to the store's form where the node takes it
  in (StorageACK persistence, the SWM share receiver and the gossip publish
  receiver), before it is persisted and fingerprinted. The fingerprint itself
  is unchanged, so stored records and peers on other versions agree as
  before.
- **A publisher's finalizations no longer wait behind its own entries that
  keep failing** (#2814): the finalization inbox holds at most 32 live entries
  per publisher, 64 per Context Graph and 128 in total. An entry whose local
  copy cannot be prepared (`workspace preparation is unavailable`) keeps its
  slot for its whole seven-day retry window. Once a publisher had 32 of them,
  every later finalization from that publisher went to the deferred spool,
  including ones that would verify at once, and its Verifiable Memory
  promotion waited for chain reconciliation. This happened in production.
  Now a newly received finalization that finds no room parks the oldest entry
  that counts against the full limit, has failed that way at least three
  times in a row, and is at least five minutes old. The parked entry goes
  back to the deferred spool with its receipt time, publisher and expiry.
  It is admitted again when there is room. The caps and the database schema
  are unchanged, so a node can still roll back.
- **Persisted subscriptions no longer hold a node's start for minutes**
  (#2815): on start, a node checked the read authority of every persisted
  Context Graph subscription on chain, one at a time, and opened its API only
  after the last check. A mainnet Core with about 400 persisted
  subscriptions, nearly all for graphs that do not exist on that chain, spent
  about 226 s of a 274 s start there. Startup now waits at most 10 s for
  these checks, hosted graphs first. A subscription it has not checked by
  then stays inactive and is checked in the background after start, and it
  is activated only once its authority resolves as allowed, exactly as
  before; a graph the chain reports unknown is not checked again until the
  next start. Subscriptions beyond the activation cap
  (`maxRehydratedContextGraphSubscriptions`) still wait for rolling
  activation. Until its check runs, such a subscription is listed under
  `rehydration.dormantReasons.authorityUnavailable` in
  `GET /api/context-graph/subscriptions`. A subscription with a durable join
  approval is still checked during startup. Embedders can change the budget
  with the agent option `contextGraphSubscriptionRehydrationAuthorityBudgetMs`;
  `0` waits for every subscription, as before.
- **Peer-to-peer sends no longer pile up main-thread work over a node's
  uptime** (#2823): each send tied its deadline and cancellation signals to
  the node's lifetime signal with `AbortSignal.any`. Node kept every such link
  that had a timeout input until the node stopped, and walked all remaining
  links each time it collected one, on the main thread. A node's pauses
  therefore grew with its send rate and uptime: a testnet Edge serving RFC-64
  catalog replays paused for up to 123 s at a time, long enough for its managed
  Oxigraph to be restarted over missed query deadlines. A send or protocol
  probe now has one deadline, built from a plain timer, and follows the
  node's and the caller's signals through listeners it removes when it
  settles. A multi-path send cancels its losing paths as soon as the winner
  answers, including paths still opening their stream, and a retried send
  removes the abort listener its backoff added.
- **RFC-64 catalog verification no longer grows with the square of a
  bucket's rows** (#2812): producing, receiving or reloading a catalog
  successor checked each row's authorship by re-verifying the bucket's whole
  signed closure (delegation, head, directory path and bucket signature) once
  per row. A successor of N rows cost N whole-bucket verifications, so a
  replay that grows a catalog one asset at a time cost about N³. In a 90 s
  CPU profile of a replay on 10.0.19, 26.5 s went there. The closure is now
  verified once per bucket, then each row: all rows of a 256-row bucket
  verify in 0.15 s instead of 19.4 s.
- **A worker killed by the supervisor no longer leaves managed Oxigraph
  holding the store lock** (#2775): after five failed liveness probes the supervisor
  SIGKILLs its worker. A directly launched `oxigraph serve` (macOS, or any node
  without memory limits) survived that, reparented to init, and kept
  `oxigraph-data/LOCK`. Every respawned worker then failed with
  `While lock file … Resource temporarily unavailable` until the supervisor
  gave up. Oxigraph now runs under the parent watchdog on Linux and macOS
  whether or not memory limits are set, and the daemon's stop and restart
  signals reach it through the watchdog's process group. The daemon records
  each launch's owner (PID, start time and boot) in the store directory when it
  starts Oxigraph. Before each Oxigraph start, it stops the recorded
  Oxigraph, or a child of the recorded launcher if the store never became
  ready, once the recorded daemon or launcher has exited, whatever process
  adopted it. It also stops an orphan from an earlier release that runs this
  node's Oxigraph for this store and was reparented to PID 1. Only a
  confirmed exit counts: a holder whose owner, parent or record cannot be
  read is left running, and Oxigraph is not started over a holder that may
  be this node's; that start fails and is retried, keeping the owner record.
  Any other lock holder is logged and left running, and the lock file itself
  is never touched.
- **A daemon on Node.js 26 keeps its chain RPC calls on HTTP/1.1** (#2828):
  Node 26 bundles undici 8, whose `fetch` negotiates HTTP/2 with any TLS
  server that offers it. Node 22 and 24 stay on HTTP/1.1 unless asked. A
  daemon on Node 26 therefore sent every chain JSON-RPC call over HTTP/2, a
  path no release had been tested on, and one such daemon stalled in Node's
  native HTTP/2 write buffering until its worker was killed. Where Node would
  negotiate HTTP/2, chain RPC calls now ask the dispatcher `fetch` already uses
  for HTTP/1.1, so a proxy set through `NODE_USE_ENV_PROXY` or a dispatcher the
  operator installed still carries them. Nothing changes on Node 22 and 24.
- **An Edge subscribed to a public Context Graph finds holders that are not
  already connected to it** (#2778): an Edge keeps no `agents` phonebook by default,
  so for a wallet-scoped public graph the curator tier of VM recovery (owner
  wallet → profile → peer and relay addresses) was empty, and recovery asked
  only peers it happened to be connected to. On Base mainnet a fresh Edge
  stopped at 7 of 25 and 10 of 24 Knowledge Assets while the only holder was
  the publisher's own Edge. The Edge now fetches the phonebook once, from one
  to three connected, network-admitted peers (Cores first), when such a graph
  is subscribed or restored at startup and its owner is not in the local
  phonebook, or when VM recovery finds that graph's curator tier empty. One
  fetch runs at a time within a 120-second budget. After it, fetching waits
  30 minutes (10 after a failure or an empty answer). A graph whose owner is
  missing from a complete Core phonebook (at least 1,000 triples, so a
  just-started Core's empty answer does not count) stops asking for 6 hours.
  Recovery for the graphs whose
  owner now resolves is re-scheduled at once. Curated graphs never trigger
  the fetch. In this mode the catch-up connection-priming walk, which dialled
  every relay-advertising profile in the phonebook, now dials at most eight
  new peers per walk, Cores first. With the whole phonebook present, the
  unbounded walk made hundreds of relay dials per minute on Base mainnet.
  A node that already syncs `agents` on every connect (Cores,
  or `DKG_SYNC_SYSTEM_CONTEXT_GRAPHS_ON_CONNECT=1`) skips the fetch and keeps
  the unbounded walk. The kill switch
  is `onDemandAgentsPhonebook: false`, or `DKG_ON_DEMAND_AGENTS_PHONEBOOK=0`,
  which wins over config.
- **A large legacy `ontology` graph no longer holds startup** (#2787): the
  startup pass that moves curated and local-only graph metadata out of
  `ontology` walked every candidate before the node served sync and opened its
  API. It now starts no new candidate after 30 s; the passes after start and
  before each store discovery handle the rest. Until relocation finishes, the
  node withholds `ontology` from peers and queries.
- **Auto-update applies on a node that restarts often** (#2785): the rollout
  hold-off, a random delay of up to `updateJitterMinutes` between detecting an
  update and applying it, lived in memory. A node whose worker restarted more
  often than its hold never applied the update. The deadline is now stored per
  target, so a restart waits only for the time left, and each node still draws
  its own deadline once per target.
- **One Context Graph's catalog replay can no longer hold its recovery job
  forever** (#2672): an RFC-64 replay pass waited without a bound for the
  graph's admitted announcements to drain. The wait is now bounded to twice
  the receiver's admission deferral window; a pass that runs out of time
  reports the graph as unverified and keeps its worklist, without demanding a
  full replay. A private graph whose authenticated roster cannot be resolved
  yet is now pending rather than blocked, so its curator keeps authoring
  catalogs.
- **RFC-64 status reports missing catalog rows** (#2651): `missingRowCount`
  was always `0`, because expected rows came from the heads already applied.
  Status now derives expected and missing rows from the newest head a provider
  promised for each author scope, so a replica that knows a newer head exists
  reports the gap instead of looking complete. Ambiguous evidence reports
  null.
- **SELECT queries return a stored IRI such as `<a:>`** (#2798): RFC 3987 allows an
  absolute IRI with nothing after the scheme's colon, and the Oxigraph server
  and Blazegraph backends store one. The SPARQL results decoder required a
  character after the colon, so any SELECT that returned such an IRI, as a
  value or as a literal's datatype, failed with `URI value must be an absolute
  safe IRI` (or `datatype must be an absolute safe IRI`), while CONSTRUCT
  returned the same quads. The decoder now accepts a bare `scheme:` IRI and
  checks every other value exactly as before.
- **The daemon no longer cuts local-agent chat turns off after 5 minutes** (#2774):
  its Hermes, OpenClaw and Prime Agent chat forwards gave up after 300 s,
  because Node's `fetch` stops waiting for a response then, whatever the
  forward's own deadline, and the agent bridges answer a non-streaming turn
  only when it finishes. A longer turn was reported as "bridge unreachable"
  or as a generic bridge error, a streamed turn that went quiet for 5 minutes
  ended with a bare `terminated` error, and with a gateway configured the
  daemon re-sent the already dispatched turn to it. Forwards now wait for
  their documented 15-minute window (Prime Agent's 60-minute backstop
  included), and a transport timeout is reported as the structured response
  timeout without re-sending the turn.
- **Warm-core pinning (`DKG_WARM_CORE_CONNECTIONS=1`) no longer pins a
  core-role profile that has no operational wallet** (#2778): profiles are unsigned,
  and such a profile cannot be checked against the ShardingTable, so it is
  now denied, as a failed membership read already was. When the chain cannot
  answer at all, the phonebook role still decides.

### Changed

- On a node run from a source checkout without `build-info.json`, `/api/status`
  reports the full 40-character `commit`; `commitShort` is unchanged (#2753).

- Closed-data snapshot validation no longer copies and sorts the key lists
  (about a quarter of CPU in a store readback profile) (#2662).
- Workspace installs patch `@libp2p/yamux` 8.0.1 so a stream reset on a
  closing connection no longer leaks an unhandled `StreamStateError`; npm
  installs already resolve a fixed 8.0.x (#2793).
- The CLI and MCP clients share one daemon request deadline policy from
  `@origintrail-official/dkg-core` (#2792).
- A Context Graph read that answers 503 because its read authority is
  unavailable now says which dependency failed (#2834). This covers
  `/api/query`, memory search, and read routes that pass the same error on.
  For each such refusal, the daemon logs one line that names the authority
  source, the reason, and the dependency (`store`, `chain`, `local-state` or
  `unknown`). The line is logged under the operation ID the response returns
  in its `x-dkg-operation-id` header. The first refusal with a given
  attribution in a window logs at warn, and repeats log at info. Browser
  clients can read that header and `Retry-After`. Context Graph subscribe and
  unsubscribe refusals are not covered yet (#2843).

## [10.0.19] - 2026-09-25

### Upgrading from 10.0.18

| Change | Impact | Action |
| --- | --- | --- |
| Knowledge Asset write routes answer 400 for a malformed term | `POST /api/knowledge-assets` and `POST /api/knowledge-assets/{name}/wm/write` now reject relative or RFC 3987-invalid IRIs, unquoted or malformed literals and a graph that is not a bare absolute IRI. Before, such a write failed with a store error or stored the triple under a different term than the caller sent. | Send absolute IRIs, blank nodes and well-formed quoted literals. Check agents, scripts and MCP tools that build terms by string concatenation, and treat a 400 from these routes as a client error to fix, not a transient one. |
| A publishing Core counts its own StorageACK toward the Core quorum | The publishing Core stores and verifies its copy through the same handler as remote Cores before signing. With the mainnet minimum of three distinct Core identities, a Core publish needs its own ACK plus two remote Core ACKs; an Edge publish still needs three remote Core ACKs. Edge peers cannot serve StorageACKs and are excluded from ACK collection | Upgrade Cores one at a time and check that each registers the StorageACK handler. Monitor ACK quorum and decline logs during the canary rollout |
| Chain-driven VM reconciliation has its own switch, `vmReconcilerEnabled` (env `DKG_VM_RECONCILER_ENABLED`, default on) | `syncReconcilerEnabled: false` / `DKG_SYNC_RECONCILER_ENABLED=0` now only stops the periodic peer-sync reconciler. A Core that set it resumes promoting acknowledged public data to Verifiable Memory on upgrade | None to restore promotion. Keep `syncReconcilerEnabled` as it is if you still want the peer-sync reconciler off. Do not set `vmReconcilerEnabled: false` on a Core |
| **Cores with VM reconcile disabled will decline all storage ACKs** for public Context Graphs | A Core signs a public StorageACK (publish or update) only when the data is guaranteed to reach its Verifiable Memory. With VM reconciliation off it declines every one with `CORE_VM_PROMOTION_DISABLED`, which publishers treat as final for that Core. While it cannot commit yet (starting up, chain or store unavailable, an older version of the asset still awaiting promotion) it declines with `CORE_TEMPORARILY_UNAVAILABLE` and a message starting `VM promotion unavailable:`, which every deployed publisher, 10.0.18 included, retries. Curated catalog ACKs are unaffected | After the upgrade check `GET /api/status`: `vmPromotion.storageAckGate` is `"ready"` and `vmPromotion.storageAckHandler` is `"registered"`; `vmPromotion.storageAckDeclinesLastHour` counts declines per reason. The startup log warns when a Core cannot promote to VM |
| Cores decline legacy (not graph-scoped) public ACK requests | A Core cannot keep a copy of a legacy root-entity publish that it could later promote, so it declines those requests with `CORE_VM_PROMOTION_DISABLED`. Every default publish and update path (API, CLI, MCP, adapters) has sent graph-scoped requests since 10.0.7. Still legacy: raw-lift jobs queued before 10.0.7 or restored with the legacy raw-lift import, and `publishFromSharedMemory` called without `contentScopeVersion`. These can no longer collect ACKs from upgraded Cores | Run publishers on 10.0.7 or later. Finish or discard legacy raw-lift jobs before the Cores upgrade, and publish that data again through the current publish API |
| Graphs acknowledged while VM reconcile was off are backfilled | From 1 to 6 minutes after start, then every 15 minutes, the Core records the public graphs holding the StorageACK copies it signed as core-hosted, at most 32 per pass. The reconciler then walks each graph's chain registrations and promotes the Knowledge Assets the chain registered to it, including ones this Core never held and fetches from peers. On a Core that ran with the peer-sync reconciler off, this can be a large catch-up. Copies of publishes that never landed are not promoted; they expire as described under Fixed | Before upgrading, check with the node-operator token that `GET /api/context-graph/subscriptions` reports subscription rehydration enabled and no dormant core-hosted rows under `rehydration.dormantReasons` (a dormant row's graph is declined). Upgrade Cores one at a time, and start the next only when the previous one reports `vmPromotion.audit.backfillPending` 0 and `staleUnpromotedCopies` near 0 (watch the `ACK promotion audit` log line). The catch-up runs in the background RPC class and store lane; `DKG_VM_RECONCILE_CONCURRENCY` (graphs at once, default 2) and `DKG_VM_RECONCILE_ORDINAL_CONCURRENCY` (registrations per graph at once, default 5) throttle it further |
| Mode-only `replenishing` approval configs use a relative ceiling | When `chain.approvalPolicy.mode` is `replenishing` and neither sizing field is set, the implicit ceiling changes from a flat 1000 TRAC to 20 times the triggering publish cost. The same ceiling sizes the Context Graph registration deposit approval: when a registration reverts for too low an allowance, the node now approves the ContextGraphs contract for 20 times the on-chain registration deposit, where it approved 1000 TRAC (or the deposit, when larger). This can lower or raise the standing allowance depending on publish cost and the deposit; startup emits a warning for this exact legacy shape | Set `targetAllowance: '1000000000000000000000'` to retain the former flat 1000 TRAC ceiling for publishes and the registration deposit (a larger deposit is still approved in full), or set `targetAllowanceMultiple` explicitly to adopt relative sizing |
| Curated and local-only Context Graph metadata leaves `ontology`, which a rollback to 10.0.18 does not undo | On start, and before each store discovery pass, a node moves the on-chain id binding, definition and name of each curated or `private: true` graph that earlier builds wrote to the shared `ontology` graph into the graph's own `_meta`, and no longer writes or gossips a curated graph's binding to `ontology`. Such rows for graphs the node does not hold are deleted, a bare binding only once the chain proves its slot curated. The VM publish registration guard of 10.0.18 reads a binding from `ontology` only: it passes a graph whose `_meta` records it as `registered`, as the registering node's does, or that has an `ontology` binding. So on a node rolled back to 10.0.18 after running 10.0.19, publishing into a curated graph with an open publish policy that the node did not register can fail the guard with `CG_NOT_REGISTERED` (`... is not registered on-chain`). Nothing on 10.0.18 restores the row: its chain discovery writes a curated binding only on the graph's curator, registration refuses a registered graph, and upgraded peers no longer carry the row, so only ontology sync from a peer still on 10.0.18 can bring it back | Do not roll back a node that publishes into curated graphs it did not register. The error's advice to run `dkg context-graph register` does not help there. If one was rolled back, upgrade it to 10.0.19 again: the binding is still in the graph's `_meta`, which 10.0.19 reads, so publishing resumes after the restart without a resync |

### Known issues

- **An on-demand subscription can stay partly synced**: after
  `dkg subscribe <id>` without `--save` (the CLI default since 10.0.13), the
  VM reconciler fails to save the subscription's cursor on every sweep and
  logs `Cannot acknowledge join approval ... durable subscription intent or
  host state is missing`, so Knowledge Assets the initial fetch missed are
  never fetched. Subscribe with `--save` to avoid it. A Core that hosts a
  graph that is also subscribed on demand is affected the same way. A fix is
  in review.
- **A node that holds the shared `ontology` system graph can bind on-chain id
  claims its own chain does not confirm**: `dkg context-graph list` can show
  one on-chain id under several graph names, and subscribing to a public
  Context Graph by its name hash can create a row keyed by the hash, whose
  Verifiable Memory fetches then come back empty. Subscribing by the graph's
  cleartext id avoids the name-hash path. A fix is in review.

### Fixed

- **Cores read the chain far less while catching up on VM promotion**: the
  periodic chain-promote sweep read each Knowledge Asset's merkle root and
  publisher from the chain before checking what the node held locally. It paid
  those reads for assets the Core holds nowhere (which it can't promote) and for
  assets already confirmed in Verifiable Memory, on every visit and again after
  each restart. On Cores with a large backlog that pinned background RPC at the
  budget cap. The sweep now checks local state first. An asset held nowhere
  locally is queued for exact recovery without chain reads, and an asset already
  confirmed in VM settles without chain reads. Only local copies whose outcome
  depends on the chain root read it. Updates are still promoted through
  finalization and the pending-update lane, as before. A sweep pass that fails
  now keeps the progress it made, so the retry doesn't re-verify the same
  assets.
- **A request that never left the node's RPC queue is no longer counted as a
  provider failure**: the per-request deadline also covered time spent waiting
  in the node's own RPC request governor. When it expired there, the request
  was marked as a provider timeout, the provider was marked failed, and the node
  failed over to the next provider behind the same queue, often until every
  provider was "exhausted". Such a request now fails locally as retry-later
  (`RPC_REQUEST_GOVERNOR_QUEUE_FULL`). Providers, failover counts and the RFC-64
  authority circuit breaker are unaffected by it. A request that was actually
  sent still times out and fails over as before.
- **One damaged shared-memory head no longer stops Verifiable Memory
  promotion for a whole Context Graph**: a node could end up with a Knowledge
  Asset's graph-scoped SWM head missing its share-operation id, for example
  when a sync round rewrote the head right after finalization had promoted the
  asset and retired its SWM copy. Chain reconcile handled that asset from its
  verified VM copy, but the follow-up SWM cleanup read the head again, failed on
  it, and failed the whole Context Graph's VM reconcile on every sweep. Every
  later asset in that graph then stayed in Shared Working Memory on that node.
  10.0.18 had the same failure. The cleanup now removes such a head when it
  names no share operation and no newer version than the confirmed VM copy. Any
  other corrupt head is kept and reported with a warning, and no longer blocks
  the rest of the graph.
- **An Edge can publish to Verifiable Memory in a public Context Graph that
  another node registered**: the publish check looked for the graph's
  registration only in the node's own store, and an Edge never receives that
  record for another node's graph (the registering node announces it once,
  and Edges do not sync the `ontology` system graph). Such a publish failed
  with `Context graph "<id>" is not registered on-chain` although
  `dkg context-graph list` showed the graph's on-chain id; 10.0.18 did the
  same. The check now also accepts the on-chain id the node resolved from the
  chain, which the publish transaction targets anyway. A graph the chain does
  not know still fails with the same error.
- **Less CPU per connecting peer for RFC-64 catalog replay**: every new
  connection replays each catalog-eligible graph's heads to the peer, and every
  replay re-read and re-verified every applied head on the node. A Core with
  many graphs spent close to 20 s of main-thread CPU per connecting peer. The
  node now reuses verified applied heads while the applied-head inventory is
  unchanged, answers a re-announced head that is already applied without
  reading or verifying it again or scheduling a receiver task, and names the
  StorageACK ledger graph on ledger updates so graph-set indexes skip a rescan.
  In a benchmark with 60 graphs of 2,000 heads each, CPU per connecting peer
  fell from 18.7 s to 2.35 s. The replay loop itself (replays that come back
  incomplete and repeat on every reconnect) is not changed; keep the RFC-64
  kill switch on where it is set.
- **Subscriptions for a Context Graph the chain reports unknown are no longer
  retried every 30 seconds**: the deferred subscription authority recovery
  re-read the chain for every dormant row whose stored on-chain id does not
  exist or is not active, and never stopped. A Core carrying such rows made
  thousands of `getContextGraph` calls an hour. That answer is now final for
  the running process; the row stays on disk and is checked again at the next
  start. Timeouts and failed reads are still retried.
- **Remote queries no longer pass the per-graph access check with a graph id
  named like a built-in object property**: the query handler looked up a
  peer-chosen Context Graph id in `queryAccess.contextGraphs` with a plain
  property lookup, so ids such as `constructor`, `toString` or `valueOf`
  matched an inherited object member instead of nothing. On a node with
  `defaultPolicy: 'deny'` and a `contextGraphs` map, entity lookups into a
  local graph with such a name skipped both the default deny and the
  public-graph check; under `defaultPolicy: 'public'` the same ids were
  wrongly refused SPARQL. Only the map's own keys count now, and the sync
  responder's per-graph priority lookup gets the same rule. Nodes without a
  `contextGraphs` map were not affected.
- **Knowledge Asset write routes answer 400 for a malformed term**:
  `POST /api/knowledge-assets` and
  `POST /api/knowledge-assets/{name}/wm/write` passed subject and predicate
  terms to the store unchecked, and the create route checked no terms at all.
  A malformed IRI either failed the write with a store error or, for
  characters the store strips such as `^`, stored the triple under a different
  predicate than the caller sent. Both routes now check every term, exactly as
  sent, against one rule:
  - the subject must be an absolute IRI or a blank node;
  - the predicate must be an absolute IRI;
  - the object must be a well-formed quoted literal, an absolute IRI or a blank
    node;
  - a supplied `graph` must be a bare absolute IRI.

  IRIs, including datatypes and the graph, are checked against RFC 3987, as
  the store's own IRI parser does: `a:` is accepted, while a malformed percent
  escape, authority or port gets a 400 instead of a store error.
  Angle-bracketed IRIs count as IRIs, and whitespace-padded terms are
  rejected. A literal must be complete: an unterminated one, or one carrying a
  raw line break, is rejected. Such a literal could previously add statements
  of its own to the draft. A typed literal needs an absolute datatype IRI:
  `"42"^^<integer>` used to be stored with its datatype resolved against the
  managed Oxigraph's own URL. Raw control characters other than line breaks are
  still accepted, as N-Quads and SPARQL allow them. `wm/write` now also
  accepts blank-node and angle-bracketed objects, as create and the store
  already did.
- **Cores promote the data they acknowledge to Verifiable Memory again**: since
  10.0.14 (#2184) `syncReconcilerEnabled` also gated chain-driven VM
  reconciliation, which the 10.0.14 upgrade notes did not mention. A Core that
  had switched the peer-sync reconciler off stopped recording public graphs as
  core-hosted and stopped the VM reconcile sweep. Its acknowledged copies stayed
  in Shared Working Memory and reached Verifiable Memory only through
  finalization gossip, and only on Cores subscribed to the graph. Random
  sampling reads only Verifiable Memory, so those Cores could not prove the
  Knowledge Assets. VM reconciliation now has its own switch, and the peer-sync
  switch no longer affects it.
- **The SWM TTL no longer deletes an acknowledged copy before promotion**: a
  Core records every public StorageACK it signs in a node-local ledger, and
  the 30-day shared-memory cleanup keeps a ledgered copy until its Knowledge
  Asset is confirmed in VM at that version or later. Only copies the Core
  actually signed are kept: declined requests, copies synced from peers and
  gossip operations that reuse the `storage-ack-` prefix expire as before.
  Copies stored before the upgrade are ledgered once per store, and copies
  stored while another version ran for over an hour (a rollback) are ledgered
  when the node comes back. A copy the chain has registered is kept until it
  is promoted; a copy the chain has moved past (a later version landed) is
  released, since it can no longer be promoted as-is. A copy the chain has
  not registered expires once the ACK promotion audit has found it absent on
  chain twice, at least 15 minutes apart and both after the SWM TTL (an ACK
  may still belong to a publish in flight), or at the latest 90 days after the
  ACK (`DKG_STORAGE_ACK_RETENTION_MAX_MS`). An ACK signature carries no
  on-chain deadline and does not name the Knowledge Asset id, so this absence
  check is conservative evidence, not proof; the reference publisher never
  submits ACKs that late.
- **An ACK or share can no longer overwrite a copy the Core still owes to
  VM**: only a copy this Core signed and still owes can hold a Knowledge
  Asset's SWM head; any other head (a synced or gossiped copy) is replaced.
  Against an owed copy, an older version is declined with the new, final
  `CONFLICTING_KA_ASSERTION`, as SWM gossip does. The same version with
  different content is declined that way only once that version has landed
  on chain. Before that, the held copy is replaced once its own transaction
  can no longer be pending (it is older than 5 minutes,
  `DKG_STORAGE_ACK_PENDING_TX_WINDOW_MS`, or the audit saw it absent on
  chain), and the request is declined transiently until then; so a retry
  after a failed round (which reuses the version) is signed instead of
  locking the asset. A copy whose version landed with different content is
  released like a superseded one. A
  newer version replaces the held copy once it is in VM, or at once when the
  chain has already moved past it. SWM gossip of a newer version waits (the
  sender keeps it queued) until the owed copy is promoted.
- **`dkg knowledge-asset create/write --input-file` keeps literal values
  intact**: the RDF file importer wrapped each parsed literal in quotes without
  re-escaping it. A value containing a `"` or a line break made the write fail
  (`SPARQL HTTP insert failed (400)`), and a backslash sequence such as the
  `\n` in `C:\new` was stored as a newline. Imported literals are now written
  in the canonical escaped form the store returns.
- **Random Sampling resolves the challenged Context Graph by its chain name
  commitment when local history contains multiple names for one numeric ID**:
  proof extraction no longer selects an arbitrary first ontology row, which
  could report a locally present KA as missing. Proof-time peer repair also
  checks a direct local binding against the chain commitment before using it.
  Existing opt-out graphs without a committed name hash retain their direct
  binding behavior.
- **Chain log reads fit each RPC provider's `eth_getLogs` limits**: a Base
  mainnet node more than 2,000 blocks behind (about 67 minutes of downtime)
  stopped advancing its chain event lanes on the default public RPC set,
  because `mainnet.base.org` caps a request at 2,000 blocks while the two
  backups refuse older blocks at any span. Every log scanner — the event
  poller, the chain index, Hub rotation polling, the authority readers and the
  paged history scans — now splits a range to the provider's span cap,
  remembers the cap per provider so later reads start there, and fails over
  without splitting when a provider refuses history, archive or plan-limited
  ranges. The event lanes still page 9,000 blocks and advance their cursor
  only after a whole page succeeds. Every provider error these reads report,
  whether or not it is a range refusal, has each URL reduced to its host, so
  an API key in a configured RPC URL does not reach logs or error messages.
- **RPC read errors no longer quote a configured RPC URL**: when every
  configured endpoint failed a chain read and the last one had answered with
  an HTTP error status (a gateway's 401, 403, 429 or 5xx page, for example),
  the `… read failed on all configured RPC endpoints` error quoted ethers' own
  message, which embeds the full request URL. With a single endpoint the
  error was that message. Daemon log lines that print the error, such as the
  event lanes' `Poll lane … failed` line, then carried an API key from the
  URL's path or query into the log. Every URL in that error, and in the log
  page scan's `no configured RPC could serve the log range` error, is now
  reduced to its host.
- **A curated StorageACK stores only a genuine catalog**: a Core that
  acknowledges a curated publish or update now requires the inline catalog to
  be exactly the graph's catalog entry, as the publisher's own partition
  defines it: every triple on the Context Graph's DID (under its on-chain id
  or the SWM graph id the request names), with catalog predicates only and
  `rdf:type` only of a catalog class. Anything else is declined with
  `CATALOG_ROOT_MISMATCH`. Before, a matching root was enough, so a publisher
  could have a Core store arbitrary triples, on any subject, in its public
  `<cg>/_catalog`. The Core also stores the catalog only after every other
  check and the signer check have passed, so a declined request no longer
  changes it.
- **`dkg status` no longer reports a healthy store as UNREACHABLE on a cold
  daemon**: since 10.0.7 plain `/api/status` never starts the full-store quad
  count, so on a node where nothing had requested one, `dkg status` showed a
  working managed Oxigraph or external SPARQL store as `UNREACHABLE`.
  `dkg status` now requests a count itself (`?includeStoreQuads=true`) when
  none is cached, the last one failed, or the cached one is at least ten
  minutes old, so running it on a schedule against a healthy store starts at
  most one full-store count per ten minutes. That bound needs a daemon that
  reports the count's age: against a 10.0.7 to 10.0.18 daemon every run asks,
  limited by that daemon's 30-second cache. It shows `CHECKING` while the
  first count runs, says how old a count is once it is more than a minute
  old, and marks a count that is being refreshed. `/api/status` reports a
  count nobody has requested as `storeQuadsStatus: "not-requested"` and one
  in progress as `"pending"` instead of omitting the status. It adds
  `storeQuadsAgeMs`, the age of the cached count (null when unknown), which
  ordinary polling still never refreshes, and `storeQuadsRefreshing`, true
  while a count runs in the background.
  Because a reused count says nothing about the store's current state, every
  `dkg status` run also checks that the store answers at all, with a cheap
  `ASK` (`?probeStore=true`, reported as `storeReachability`). A store that
  stops answering shows as `UNREACHABLE` on the next run even while its last
  count is cached, and no count is started for it. A store that gives no
  answer within five seconds shows as `NOT RESPONDING`, with its last count,
  since a busy store, or a busy daemon, delays the check too. The check is never cancelled, so it cannot trigger a
  managed Oxigraph's deadline restart. A count still running when a managed
  Oxigraph goes down or restarts is discarded instead of caching the outage,
  and the cache is cleared once the restarted server is healthy, so a revived
  store stops showing `UNREACHABLE`.

- **Random Sampling proof repair never fetched from a peer** (#2741): since
  10.0.15, a Core challenged on a knowledge asset it did not hold skipped
  every candidate peer and missed the proof, because the sync-protocol check
  looked each peer up in the libp2p peer store by a string wrapper the store
  rejects, so every peer looked unable to serve sync. Since 10.0.14 the same
  check has also made durable recovery treat every peer it asked about as not
  sync-capable. The peer ID is now parsed before the lookup.
- **The API opens promptly after a restart on a node with many catalogued
  context graphs**: the one-time readiness migration the daemon runs before
  opening its API also walked every graph discovery had only catalogued,
  including rows discovery added while it ran, and waited without a deadline
  on chain reads to confirm each one, so the API could take many minutes to
  open, or never open, and the auto-updater waited with it. Resetting those
  catalogued rows also rewrote their subscription state, which deleted their
  durable records and dormancy, so a later boot activated them. The migration
  now covers only graphs the node subscribes to or hosts, and only those
  present when it starts. It stamps a graph that never synced without any
  lookup, gives each confirmation 8 seconds and the whole pass 30 seconds, and
  fails a graph closed, needing a fresh catch-up, when either runs out. A
  finalized authority read whose caller gives up now leaves the shared
  authority-read queue instead of holding it.
- **Catch-up status and the sync scope in public node status no longer name
  private Context Graphs to other callers**: `GET /api/sync/catchup-status`
  answers a lookup by `jobId`, by a name hash, or by an on-chain id reference
  (`contextGraphId=32` or `#32`, also new in this release) only for callers
  who may follow the graph. Once the name hash a job was created under
  resolves to a cleartext id, only the node operator and an agent the
  subscribe route would admit to that graph see the job; any other token gets
  the answer for an unknown job. `GET /api/status`, which needs
  no token, lists in `rfc64SelectedPublicSync.requestedContextGraphs` only the
  graphs also in `catalogBackedContextGraphs`, and reports the size of the
  whole scope as `requestedContextGraphCount`; a request with the
  node-operator token still gets the whole list.
- **Looking up a Knowledge Asset's Context Graph no longer blocks the node
  for seconds**: since 10.0.17 the node answers this lookup from its chain
  event log, and each lookup read and decoded every Knowledge Asset
  registration of the ContextGraphStorage contract on the main thread (about
  36,000 rows on a mainnet Core, 2 to 3 seconds per call). Finalization,
  Random Sampling repair, sync and VM promotion all make this lookup, so Cores
  stalled for 8 to 11 seconds after finalizations and repairs, and the VM
  promotion backfill made it once per acknowledged copy. The lookup now reads
  only that Knowledge Asset's registration rows through a new index on the
  chain log table, and returns the same answers as before. The daemon adds
  the index to `node-ui.db` on the first start after the upgrade (a one-time
  build over the existing rows, about a quarter of a second per 100,000
  stored chain events). The index takes about 300 bytes of disk per stored
  chain event (about 30 MB per 100,000) and makes the occasional `VACUUM` of
  `node-ui.db` about 40% slower. If the build fails, for example on a full
  disk, the node logs a warning, starts without the index (the lookup is then
  slower but still correct) and retries on the next start.
- **Walking a Context Graph's registrations no longer reads the whole graph
  for every step**: VM reconciliation reads a graph's Knowledge Asset
  registrations one position at a time, and since 10.0.17 each read was
  answered by reading and decoding every registration of that graph from the
  chain event log on the main thread. On the largest mainnet graph (about
  29,500 registrations) that took about 4 seconds per position, so walking
  200 positions blocked the node for about 13 minutes. The node now keeps
  each graph's list of registrations in memory and, when the chain log
  changes, reads only the registrations added since, after checking that the
  part it already holds has not changed (anything it cannot confirm is read
  again in full). The same walk now takes well under a second, and reading
  a whole graph from scratch takes under 0.2 seconds. Answers are unchanged.

### Changed

- **Daemon clients give each request a deadline by route, and a long Knowledge
  Asset mutation that times out reports an unknown outcome** (#2768): the CLI
  and the MCP server waited on every daemon request until Node's `fetch` gave
  up after 300 s, while the OpenClaw adapter cut every request, publishes
  included, at 30 s and the Hermes adapter at 5 or 10 s. The CLI, the MCP
  server and both adapters now wait 30 s for a read and 240 s for a long
  Knowledge Asset mutation (`vm/publish`, `swm/share`, `wm/import-file`, or a
  create that also shares or publishes), and the node UI waits 240 s for the
  long mutations. The CLI and the MCP server give every other write at least
  240 s too, and the context-graph, sub-graph, PCA and publisher-job lists
  60 s, as the node UI already did for its graph lists. A long mutation that
  gets no answer in time is reported as outcome unknown, not as failed: the
  daemon keeps working after the client stops waiting, so the operation may
  still complete and a blind retry can conflict with it. Check the Knowledge
  Asset's history (`dkg ka history`, `dkg_knowledge_asset_history`) before
  retrying. `DKG_API_READ_TIMEOUT_MS` and `DKG_API_LONG_TIMEOUT_MS` override
  the CLI and MCP read and long deadlines, in milliseconds (see
  `docs/references/cli.md`).
- **The StorageACK is a finality gate**: a Core signs a public StorageACK only
  when the acknowledged data is guaranteed to reach its Verifiable Memory. It
  verifies the data, checks that its chain-driven VM reconciliation is enabled
  and running, durably records the graph as core-hosted in the namespace the
  copy is stored in, and only then stores the copy with its SWM head and its
  ledger entry and signs. A declined request stores nothing. The core-hosted
  record goes through the strict subscription-store path once per graph. The
  SWM graph id a request names must belong to the graph it is signed for: a
  numeric id must be that graph, and a name must be the graph's committed
  on-chain name (or, for a graph without one, locally bound to it). A
  mismatch is declined finally, so one request cannot bind another graph's
  namespace; a name that cannot be confirmed yet (a brand-new graph whose
  registration is not visible) is declined transiently. Once verified, the
  ACK also binds a local subscription of that name that has no on-chain id
  yet (the creator of a freshly registered graph). A namespace that reconciles a different live graph is never
  rewritten by an ACK. A namespace whose persisted subscription row is dormant
  is declined transiently for up to 10 minutes while the dormancy can clear
  (authority retry, activation slot), then finally. It is declined finally
  at once when subscription rehydration is disabled, or when the chain
  reports the row's on-chain id as missing or inactive: that row is retired
  until the next restart, which checks it again.
- **Public update ACKs are durable too**: a Core stores the verified updated
  version as its own ACK copy with a new SWM head and ledger entry, but only
  once the version it replaces is in its VM. Until then it declines the update
  transiently and promotes that version at once (it is on chain, since an
  update requires it) in the foreground RPC class and the normal store lane,
  ahead of the background catch-up, so the publisher's retry is usually signed
  within its retry window. A pending-update lane (every VM sweep, keyset paged,
  at most 8 chain checks) promotes the new version with a per-asset VM
  reconcile once the update lands on chain, since the registration walk never
  revisits an updated asset. The update copy is retained under the same rules
  as a publish copy. Sub-graph copies are promoted the same way: the ledger
  records the sub-graph, and the walk and both lanes read it.
- **What an ACK guarantees for curated graphs**: a Core never receives a
  curated graph's plaintext, so there is nothing to promote. A curated catalog
  ACK guarantees that the Core verified the graph is curated on chain, rebuilt
  the catalog commitment, and durably stored it in `<cg>/_catalog`, which is
  what random sampling proves for curated Knowledge Assets. It does not
  attest that the Core holds the private payload, and it does not depend on
  VM reconciliation.
- **The VM reconcile walk yields to foreground work**: the periodic and
  catch-up walk, the ACK promotion audit and the pending-update lane run in
  the background chain-RPC class and the background store lane, and a walk
  far behind the chain head skips the per-ordinal version snapshot it only
  needs near the head.

### Added

- **ACK promotion audit on Cores** (1 to 6 minutes after start, then every 15
  minutes, `DKG_VM_PROMOTION_AUDIT_INTERVAL_MS`). It pages through the
  ledger's namespaces in order and records public graphs that are not yet
  core-hosted (at most 32 per pass, resolved from the ledger, the finalized
  authority index or the ontology, through the gate's access-policy check, so
  curated graphs stay excluded); a namespace it cannot resolve backs off and
  the next page still gets its turn. It then rotates through every ledgered
  copy still not in VM 30 minutes after its ACK
  (`DKG_VM_PROMOTION_STALL_THRESHOLD_MS`), spending at most 32 chain reads and
  16 per-asset reconciles per pass and resuming where the previous pass
  stopped. A copy the chain registered is marked, promoted with a per-asset
  VM reconcile, reported as `VM promotion watchdog: ...` and counted in the
  `dkg.vm_promotion.stalled_acks` gauge; `dkg.vm_promotion.backfill_recorded_total`
  and `dkg.vm_promotion.retries_total` count the backfill and retries.
- **`GET /api/status`** reports `syncLifecycle.vmReconcilerEnabled` next to
  `syncReconcilerEnabled`, and a `vmPromotion` block: whether VM reconcile is
  active and why not, `storageAckGate` (`ready`, `starting`, `declining` or
  `not-core`: whether the gate would commit right now), `storageAckHandler`
  (`registered`, `not-registered` or `not-core`: whether the Core is serving
  StorageACK requests at all), `storageAckDeclinesLastHour` (declines per
  reason, with VM-promotion declines under `CORE_VM_PROMOTION_UNAVAILABLE` and
  `CORE_VM_PROMOTION_DISABLED`), the number of core-hosted graphs and the last
  audit.
- **`GET /api/status` reports main-thread stalls**: a new `eventLoopDelay`
  block gives the event-loop delay over the last complete 60-second window
  (`p50Ms`, `p99Ms`, `maxMs` and `windowMs`, in milliseconds), sampled every
  20 ms. The delays are how late each sample ran beyond that 20 ms interval,
  so an idle node reads about 0, and they are `null` before the first sample.
  A stall that spans two windows is counted once, in the window it ends in or
  the next. When a window's longest stall reaches 2 seconds the daemon logs
  one `[warn] Event loop blocked: ...` line, at most once every 10 minutes,
  and the next warning counts the windows it skipped.

## [10.0.18] - 2026-09-22

Nodes for AI agents now run leaner and get up to speed in seconds. Edge nodes
bootstrap the RFC-64 authority index from snapshots served by the network's
relay cores instead of scanning chain history, authority and query checks are
answered from the finalized index before a live RPC read, and publishing and
peer connections recover on their own. Upgrading from 10.0.16 also brings the
durable contract-wide authority index, the node-wide RPC request budget and the
other changes listed under 10.0.17 below. **No smart-contract, ABI,
wire-protocol, or deployment registry changes are required.**

### Upgrading from 10.0.16

The 10.0.17 upgrade notes below also apply (shared RPC request budget,
delta-driven refresh, resumable registry discovery, daemon SQLite schema v36).
No configuration change is required, and nodes running 10.0.17 update directly.

| Change | Impact | Action |
| --- | --- | --- |
| Edge nodes bootstrap the authority index from the network relays by default | An edge with no `authorityIndex` block and a configured EVM chain with operational keys trusts the relays listed in its network file, each pinned by the PeerID in its multiaddr, and imports a snapshot instead of scanning chain history (measured: a two-week-old graph bound in 3 s). An edge without that chain wiring (mock chain adapter, no chain configuration, or no operational wallets) or with `relay: "none"` keeps the local-history scan and logs why | No configuration change is required. An explicit `authorityIndex` block keeps its pinned trust |
| Local history remains the fallback | If no relay supplies a usable snapshot within the 30 s bootstrap budget, the node logs the outcome and continues with the local-history scan, resuming from any checkpoint it already scanned locally instead of rescanning; the scan logs its progress | Watch the `[authority-index]` startup line and the scan progress lines. Cores are unaffected and keep building the index from chain |

### Changed

- **Edge nodes bootstrap the authority index in seconds**: building the
  contract-wide authority index from chain logs (`local-history` mode) over a
  public mainnet RPC endpoint took 24 minutes for a freshly registered graph
  and more than 50 minutes for two-week-old graphs, and until the index
  resolves an edge denies public-graph subscriptions and skips their SWM sync.
  Edge nodes now bootstrap the index from a relay snapshot by default; a
  two-week-old graph bound in 3 s.
- **Network relays seed edge snapshot bootstrap**: an edge with no explicit
  `authorityIndex` block trusts the relays listed in its network file (at
  most eight, each pinned by the PeerID in its multiaddr; placeholder entries
  are skipped) and requests a snapshot over
  `/dkg/10.0.0/authority-index-snapshot/1`. The network file is the trust
  anchor, as it already is for the chain the node joins. Operator-configured
  `relay` and `preferredRelays` entries never enter the trust set, and
  neither do agent-registry (phonebook) cores: registry profiles are
  unauthenticated gossip, and nothing binds a profile's PeerID to the staked
  identity it names. The startup line reports `mode=core-snapshot
  trustedCoreCount=<relays> source=network-relays fallback=local-history`
  together with the tail and cache-epoch values.
- **The default applies only where it can run**: it needs a configured EVM
  chain (`chain.rpcUrl` and `chain.hubAddress`) with operational keys and a
  local index store, which the agent requires for any core-snapshot
  configuration, plus at least one usable network-file relay. An edge on the
  mock chain adapter, without a chain configuration, without operational
  wallets, or with `relay: "none"` keeps the local-history scan: its startup
  line reports `mode=local-history`, preceded by
  `[authority-index] network-relay default skipped: <reason>; using local history`.
  The agent makes this decision from its own configuration; the daemon logs
  the same decision before constructing it.
- **Local-history fallback**: when no relay supplies a usable snapshot within
  the 30 s bootstrap budget, the node logs it and continues with the
  local-history scan, resuming from any checkpoint it already scanned locally
  instead of rescanning from the deployment block, so a failed bootstrap never
  costs more than the local scan alone.
- An explicit `authorityIndex` block still wins over the network-relay default
  and keeps its pinned trusted-core semantics, its fail-closed behavior, and
  its existing startup line. Cores receive no default and keep building the
  index from chain history.
- Authority-index scans now log their progress.

### Fixed

- **Authority reads under slow public RPC** (#2715): the request-scoped
  authority read deadline is configurable (`chain.authorityReadTimeoutMs`, env
  `DKG_CHAIN_AUTHORITY_READ_TIMEOUT_MS`, default 2500 ms), and a cold finalized
  snapshot resolution keeps running under its own budget after the request
  deadline (`chain.authorityColdResolutionTimeoutMs`, env
  `DKG_CHAIN_AUTHORITY_COLD_RESOLUTION_TIMEOUT_MS`, default 20000 ms), so the
  retry is answered from the retained projection instead of starting over.
  Read-only host, sync and serve gates and author share/publish decisions
  consult the finalized authority index before a live RPC read. The mutable
  publish-policy bit is taken from the index only when the projection was
  served fresh and no older than the caller accepts (about 5 s for host-mode
  admission, 60 s otherwise); otherwise that bit comes from the bounded live
  read, and the gate refuses if that read fails, so a graph switched from open
  to curated publishing stops admitting open writes within seconds (#2726).
- **Finalized query authority** (#2716): a scoped read of a graph whose local
  row is keyed by its wire id now binds the chain's name hash through one
  shared derivation. The read runs on the RFC-64 authority circuit, reports how
  each answer was served, and during a cooldown answers from the retained
  projection instead of walking the exhausted pool. A private roster is taken
  from the finalized snapshot only when the projection was served fresh, so a
  removed member cannot keep reading from a stale cache, and a graph registered
  inside the finality window falls back to the bounded live read instead of
  failing closed.
- **Changelog delta pages** (#2717, #2725): every durable marker is served by
  lookup, so holes and duplicate sequence numbers written by two workers during
  an A/B release swap no longer push a page back to the full scan.
- **Promote settle failures** (#2714): a store timeout inside a promote's
  settle step that provably never started is retried instead of classified as
  a fatal post-commit failure, and a share job that did fail after its commit
  is recovered automatically through the idempotent recovery path, without the
  manual `recover-share-job` command.
- **Cold one-shot protocol sends** (#2724): a send that starts before any
  connection to its target exists, such as the network-identity probe on
  connect, no longer spends its whole budget resolving the peer when the target
  connects a few milliseconds later. A healthy, connected peer is no longer kept
  out by a failed probe's backoff (about 18 s at first, growing to 120 s).

### Deployment and validation

- Deploy through the normal package path; no contract, ABI, or deployment
  registry change is required.
- All workspace package manifests are aligned at `10.0.18`.

## [10.0.17] - 2026-09-22

Superseded by 10.0.18, which includes every change below; update to 10.0.18
rather than 10.0.17.

An RPC-bounded RFC-64 operational-hardening release. RFC-64 remains active by
default for persistent nodes and keeps its 10.0.16 responsibility model, while
authority history is collected through one durable contract-wide index,
unchanged Context Graphs skip ordinary per-graph reconciliation, and chain
reads pass through one process-wide admission budget. Registry discovery is
split into a current live lane and a durable, bounded historical repair lane.
Operators gain restart-stable canary controls, privacy-safe RPC attribution,
and status evidence. **No smart-contract, ABI, wire-protocol, or deployment
registry changes are required.**

### Upgrading from 10.0.16

| Change | Impact | Action |
| --- | --- | --- |
| RFC-64 remains active by default on persistent nodes | Omitting RFC-64 controls still selects catalog authority for root-scope responsibilities; this release reduces its control-plane RPC cost without disabling SWM catalog synchronization | No activation change is required. Confirm `/api/status` reports effective `catalog` mode and `legacySyncAllowed: false` for intended root CGs |
| Authority reads use a durable contract-wide index | The first lookup on a fresh node may read a larger whole-contract event page, but concurrent CGs join one scan; completed pages survive provider failure and restart, and reads at an unchanged finalized head do not replay history | Allow the initial warm-up to complete and preserve the node SQLite database. No manual migration or checkpoint reset is required |
| Unchanged indexed CGs use delta-driven refresh | Authority changes are still selected on the five-minute cadence, while unchanged graphs normally receive one full safety reconciliation per 15 minutes instead of one every five minutes | No configuration change is required. Use consumer-attributed RPC telemetry to confirm the expected steady-state reduction |
| Provider-pool exhaustion opens one shared RFC-64 circuit | Queued authority reads defer behind one half-open recovery probe rather than walking every endpoint per CG; authorization remains fail closed and no unauthenticated fallback is enabled | Monitor `authorityRpcCircuit` in `/api/status`; investigate sustained `open` state or repeated exhaustion rather than disabling RFC-64 |
| Shared RPC admission is enabled by default | A node is capped at 10 requests/s by default; background RFC-64 work receives at most 20% of that sustained capacity, while foreground publishing and control operations can use the full process budget | Keep the defaults initially. Tune `chain.rpcRequestBudget` only from measured provider capacity and node telemetry |
| Registry discovery is live-first and resumable | New Context Graph registrations remain current while historical verification advances in bounded background slices instead of replaying the full registry after restart | No migration action. Preserve the node data directory so both live and repair checkpoints survive restart |
| RFC-64 rollout controls are restart-stable | Omission still selects `catalog`; operators can instead choose a legacy default, per-CG `shadow` or `catalog` overrides, or a global kill switch | Leave the block omitted for the normal RFC-64 default. Use bounded overrides only for staged rollout or rollback |
| Daemon SQLite advances to schema v36 | One opaque authority-index checkpoint is stored per physical deployment scope | No manual migration is required; normal daemon startup performs the schema upgrade |

### Added

- **Durable shared authority index** (#2540, #2548, #2554, #2555, #2558):
  one finalized contract-wide event stream materializes canonical owner, policy,
  publish-authority, and participant-roster state for every Context Graph;
  durable page checkpoints resume after restart and concurrent readers share
  the same scan.
- **RPC attribution** (#2549): `rpc_usage_by_consumer` reports raw `eth_call`
  and `eth_getLogs` attempts by bounded consumer name and non-secret endpoint
  slot while preserving the existing aggregate `rpc_usage` totals.
- **Process-wide RPC request governor** (#2553): all daemon and publisher-wallet
  transports share one request-count budget. Initial attempts, provider retries,
  and endpoint fallbacks each require admission; foreground work has priority
  over bounded background queues.
- **Bounded resumable registry repair** (#2561): current-tail discovery runs
  before a separate durable historical repair generation. Each invocation is
  bounded to 30 logical pages, uses a distinct background RPC classification,
  and acknowledges progress only after reconstructibility-critical local state
  is durable.
- **Bounded RFC-64 rollout controls and status** (#2557): a restart-stable
  default mode, exact per-CG overrides, a process kill switch, authority-circuit
  state, and fixed-cardinality shadow evidence support staged promotion without
  exposing private identifiers.
### Changed

- RFC-64 roster authorization shares one finalized roster snapshot only within
  a single authorization operation. Independent authorization decisions and
  the three security gates retain live, fail-closed chain reads.
- Finalized Knowledge Asset version evidence, Context Graph creation pairs,
  Random Sampling period context, canonical creation receipts, and publisher
  event horizons are reused only inside their bounded canonical bindings,
  generations, or leases. They are not promoted into a long-lived node-wide
  cache.
- Publisher wallets can borrow the process one-log binding, and deterministic
  gas-estimation reverts stop retrying equivalent providers.
- Cumulative RPC diagnostics attribute bounded, privacy-safe consumers while
  redacting sensitive dynamic labels and preserving issuer context.
- Authority history pages combine six authority-bearing event signatures into
  one `eth_getLogs` filter. The logical single-CG cold case falls from `6P`
  requests to `P` pages (83.3%), while multiple CGs amortize across the same
  scan; provider retries, adaptive splits, response size, and billing weights
  can change realized credit savings.
- Indexed snapshots materialize current authority without a separate
  `getContextGraph` call, reducing the stable indexed snapshot shape from
  approximately three point requests per CG to two.
- Delta scheduling advances the shared finalized index once per cadence and
  fully reconciles only changed, first-pass, safety-pass, or unindexed
  responsibilities. Unchanged indexed CGs perform 66.7% fewer full per-graph
  reconciliations over a 15-minute steady-state interval; this is not a claim
  of 66.7% fewer whole-node RPC calls.
- Full endpoint-pool exhaustion is coordinated node-wide for RFC-64 authority
  reads. Deterministic graph failures retain their normal handling, while
  repeated provider exhaustion backs off and admits one half-open probe.
- Background RFC-64 reads can lag under sustained pressure, but they cannot
  consume the foreground reservation or bypass the shared cap through retries
  and endpoint fallback.
- A genuinely missing or rollback-ahead registry watermark seeds the current
  reorg-protected tail instead of turning startup into a deployment-to-head
  replay. An unreadable durable watermark fails closed and is retried, so a
  transient store failure cannot skip the unscanned gap. Older stable history
  converges independently through durable repair.
- Simultaneous process restarts apply randomized background-only startup jitter
  so otherwise identical nodes do not align their initial chain-read bursts.
- RFC-64 omission behavior remains `catalog`; explicit `legacy`, `shadow`,
  and kill-switch controls remain visible operational choices rather than
  silent defaults.

### Fixed

- Random Sampling period reuse is fenced across generations and adapter
  teardown; publisher event-horizon leases are revalidated immediately before
  and after each dispatched event and again before cursor persistence, so
  retirement prevents stale dispatch and cursor advancement.
- Knowledge Asset snapshot reuse is fenced by canonical binding, and publisher
  receipt fixtures use valid canonical contracts.
- Authority scan progress no longer disappears on daemon restart, and stale or
  corrupt checkpoints fail closed without erasing a valid concurrent winner.
- Authority-index admission, cache invalidation, compare-and-swap, and
  lifecycle teardown cannot republish stale state or multiply page scans under
  concurrent readers.
- RFC-64 replay and startup paths remain bounded during peer churn and
  Blazegraph startup while preserving complete catalog recovery and fail-closed
  authority checks.

### Other notable changes

- Finalization recovery parks repeated stable failures and journals recovery
  only for locally stored Knowledge Assets.
- Durable messenger outbox work is bounded by payload bytes, public snapshot
  validation is reused when unchanged, and unbound Context Graph self-prime
  work is bounded.
- MCP client configuration can be uninstalled per client with atomic,
  metadata-preserving edits, and local-LLM detection now requires actual
  service readiness.
- Since the curator/member author-resolution change (#1780), calling
  `publishFromFinalizedAssertion(cg, name)` without an explicit
  `agentAddress` can select a single finalized member author's Knowledge
  Asset from stored metadata. A call that previously returned 409 because the
  node did not author the asset can now publish it, spending the publishing
  node wallet's gas/TRAC, subject to on-chain publish authorization. Callers
  that require a particular author must pass that author's `agentAddress`;
  the explicit selector is authoritative and is never substituted (#1785).

### RPC-volume expectations

- The final four-cell Blackbox campaign observed 9,134 to 11,442 raw workload
  RPC calls across the six-node 50-SWM/50-VM workload, with 100% publication
  and synchronization in every cell. These are workload measurements rather
  than a provider-credit guarantee; topology, idle cadence, failover, and
  provider billing can change the total.
- At the measured canary registry history of approximately 27,000 logical
  pages, missing-watermark startup falls from a full replay to the current tail
  plus at most 30 repair pages (approximately 99.89% fewer startup logical
  ranges).
- The former daily full replay becomes at most 30 repair pages every 30 minutes
  (approximately 94.67% fewer historical-repair logical ranges per day).
- The default process budget permits 10 requests/s in total and at most
  2 requests/s of sustained background work. Provider telemetry remains the
  authority for billed units because one logical page may still cause retries
  or failover attempts.

### Deployment and validation

- Deploy through the normal package path; no contract, ABI, or deployment
  registry change is required.
- Daemon SQLite schema v36 is applied automatically and stores the durable
  contract-wide authority checkpoint. Preserve the database across upgrades
  and restarts.
- Roll out to testnet canaries sequentially and require exact 10.0.17 commit
  identity, RFC-64 `catalog` mode with legacy root authority disabled, healthy
  synchronization, and one complete 30-minute RPC observation window without
  provider exhaustion. Retain a second window as post-release corroboration.
- All workspace package manifests are aligned at `10.0.17`.

### Known limitations

- RFC-64 catalog inventory, publication, replay, and recovery remain root-scope
  only; named subgraphs retain the non-overlapping legacy compatibility lane.
- Persistent catalog operation still requires `dataDir`; explicitly ephemeral
  agents retain the legacy root lane and cannot be used as default-release
  evidence.
- A fresh authority index performs a whole-contract cold scan before
  steady-state savings apply. Direct SDK consumers without the daemon-local
  index store retain the legacy per-CG reader.
- Historical registry repair intentionally favors fresh registration visibility
  and bounded provider usage over immediate full-history completion. At the
  measured canary history and default cadence, one complete repair generation
  takes approximately 18.8 days.
- Provider credits may weight RPC methods and response sizes differently from
  raw daemon request counts. Validate both consumer-attributed DKG calls and
  provider-side billed usage before declaring provider-quota pressure resolved.

### Final canary fixes (2026-09-20 to 2026-09-22)

Landed on the canary after the section above was written; all are included in
the 10.0.17 release commit.

#### Fixed

- **Beacon storage stability** (#2712): the OT-RFC-59 changelog page read
  scanned and sorted the whole node-global log on every sync poll (2.4 million
  entries on a testnet beacon), tripped the 30 s managed-store deadline and made
  the node restart Oxigraph hundreds of times per day. Pages are now read by
  direct entry lookup; duplicate seqs from A/B release-swap writer overlap are
  tolerated and holes fall back to the exact scan.
- **Scoped query authority from the finalized index** (#2711): query
  authorization reads the deployment-scoped finalized authority snapshot instead
  of a live chain RPC on every request; a finalized-lane fault or deadline falls
  back to the bounded live read, while absent, inactive or mismatched snapshots
  still fail closed.
- **RFC-64 authority and recovery hardening** (#2695, #2696, #2697, #2698,
  #2707, #2708, #2709, #2710): responsibility retries after finality lag,
  catalog recovery after late authority finalization, atomic pre-catalog root
  boundaries, graph-backed SWM recovery transport, safe retry of live authority
  timeouts, bounded live authority successor flights, deterministic recovery of
  persisted authority bindings, and reserved RPC capacity for Context Graph
  authority gates.
- **Chain index and Hub resilience** (#2683, #2685, #2699, #2700, #2701,
  #2705): Hub rotation target identity retained, fallback when Hub log reads
  fail, and index period/idle-headroom handling that keeps capped RPC budgets
  from starving the scan.
- **Storage ACK admission** (#2693, #2694): ACK peer admission is preflighted
  and hardened.
- **Registration discovery governance** (#2661): discovery is governed and the
  half-open circuit status documentation corrected.

#### Performance

- **Chain RPC demand reductions** (#2675, #2676, #2677, #2681, #2682): fewer
  chain calls on the publish, receipt and random-sampling paths; finalized
  Context Graph authority reads served from the index projection cache; every
  `getContextGraph` caller attributed and simultaneous live authority reads
  shared.

#### Security and hygiene

- Wallet-action integration errors are no longer exposed and the secure wallet
  bridge error handling is documented (#2687, #2688); remaining high-severity
  CodeQL findings removed (#2689); one-log scope isolation is enforced by test
  (#2686); publisher lane cursor flags replaced by typed strategies (#2612).

#### Known issues (tracked in #2713)

- Author/host and share paths still depend on a live on-chain authority read
  with a hard-coded 2.5 s fail-closed deadline; under slow RPC providers or a
  CPU-saturated publisher this can stall an author's catalog for its own graph
  and slow receiver convergence. A non-member node querying a private graph can
  answer 503 instead of 403 when authority cannot be resolved in time (no data
  is exposed). A store timeout inside a promote's post-dispatch settle step is
  classified fatal and needs `recover-share-job`. Fixes are in #2714 and #2715,
  targeted at 10.0.18.

## [10.0.16] - 2026-09-03

A default-responsibility RFC-64 release. For persistent nodes, when RFC-64 controls are omitted, the root Shared Memory scope of every Context Graph the node is already responsible for uses signed catalogs as its sole discovery and recovery authority: Core nodes host their public CGs, Edge nodes follow only their public subscriptions, and private CGs follow current verified membership. Registered CG authority is rebuilt from finalized chain state; unregistered CGs use owner-signed local authority. Ordinary root-scope SHARE/update operations advance the durable author catalog, restart reconciliation restores it, and receivers recover by catalog pull without static provider lists. Agents intentionally created without `dataDir` retain the functioning in-memory legacy root lane; an explicit catalog request without persistence is rejected before startup. Named subgraphs retain a non-overlapping legacy SWM compatibility lane for live delivery and recovery until RFC-64 catalogs support non-null `subGraphName`; that lane does not accept root traffic. Finalized Verifiable Memory remains independently chain-authoritative. **No smart-contract changes or deployments are required.**

### Upgrading from 10.0.15

| Change | Impact | Action |
| --- | --- | --- |
| RFC-64 root catalog recovery is the omitted-configuration default | A node selects root-scope catalog authority from its existing Core hosting, Edge subscription, or verified private-membership responsibility; this does not auto-subscribe an Edge to additional CGs | Remove compatibility activation manifests after confirming the default status for each intended CG. Keep Edge subscriptions scoped to the CGs the node should maintain |
| Catalog mode requires persistent node state | An agent created without `dataDir` cannot provide durable catalog recovery, so omitted RFC-64 controls preserve its in-memory legacy root replication lane; explicitly requesting catalog mode without persistence fails before startup | Configure `dataDir` for production/default catalog operation. Use no-`dataDir` agents only when intentionally accepting ephemeral legacy behavior |
| Named subgraphs retain a non-overlapping legacy compatibility lane | The current RFC-64 catalog authoring path supports only the root scope (`subGraphName=null`). Valid named-subgraph live delivery and recovery therefore stay on the legacy lane, while root aggregate, metadata, and data graphs remain excluded from that lane | No activation action is required. Verify named-subgraph live delivery and restart recovery when upgrading nodes that use subgraphs; do not treat this compatibility lane as root RFC-64 completion |
| Historical root SWM is excluded from default catalog recovery | Pre-10.0.16 root SWM heads remain readable but are reported as a known-incomplete boundary until an ordinary root SHARE/update republishes them into a current catalog | Republish any legacy-only root asset that must participate in complete default recovery; monitor `legacyReadOnlyCount` and the per-CG operational phase |
| Authority resolution is fail closed and freshness-bearing | A responsible CG cannot serve, receive, or claim root completion while its registered chain snapshot, owner authority, private roster, or freshness is unresolved | Investigate `resolving-authority`, `blocked`, `known-incomplete`, or `unknown-freshness` status before promotion |
| Rollback controls remain explicit | Per-CG `shadow` and `legacy` overrides and the process kill switch remain available; using them is visible in startup warnings and status evidence | Use only as bounded rollback controls. The release harness rejects injected controls and root legacy fallback as default-release evidence |

### Added

- **Responsibility-derived default selection:** one live registry derives root catalog work from public Core hosting, public Edge subscriptions, and current private membership without expanding subscription scope.
- **Release-native authority bootstrap:** registered CGs compose policy from finalized chain snapshots; unregistered CGs compose owner-signed policy and private member rosters from ordinary node state.
- **Default root catalog lifecycle:** ordinary durable root-scope SWM promotions author and announce signed catalogs, receivers discover current providers from catalog evidence, and restart reconciliation repairs durable heads without static peer configuration.
- **Named-subgraph compatibility:** catalog selection preserves the member transport and scope-filtered legacy recovery required by valid named subgraphs while rejecting root SWM traffic from that lane.
- **Upgrade-boundary accounting:** historical root SWM heads are captured durably, exposed as `legacyReadOnlyCount`, retained read-only, and retired only after a normal current-catalog publication.
- **Release observability:** `/api/status` exposes privacy-safe configuration evidence, responsibility, authority/freshness, parity digests and counts, provider health, stable reason, and the phases `inactive`, `resolving-authority`, `bootstrapping`, `applying`, `blocked`, `known-incomplete`, `unknown-freshness`, and `complete`.

### Changed

- Omitted RFC-64 configuration on persistent nodes now resolves the root lane to catalog mode; no-`dataDir` agents retain ephemeral legacy root replication, and explicit catalog mode without persistence is rejected before startup. The deprecated explicit disabled override remains a compatibility rollback rather than the persistent-node default.
- Catalog mode disallows root-scope legacy SWM synchronization. Valid named subgraphs retain a scope-selected legacy compatibility lane; `legacy`, `shadow`, and kill-switch overrides remain operator-controlled and status-visible.
- Public and private root authoring share the same tier-neutral signed catalog. Private policy and roster material remain authorization-bound and are never exposed in configuration evidence.
- Catalog head application rechecks durable state inside the mutation lock, closing the scheduler-to-commit race while preserving restart repair.

### Fixed

- Scoped catalog replay now acquires the relevant author mutation locks before refreshing its replay snapshot, then revalidates that snapshot before reporting completion. A catalog head that advances while replay is waiting for a lock can therefore be replayed from current durable state instead of leaving an otherwise converged receiver fenced with unavailable expected-head evidence.
- Omitted-deployment catalog authority and author inventory use the chain adapter's namespaced network identity, matching deterministic KA UALs instead of the unrelated DKG genesis hash; post-commit inventory warnings retain their bounded cause chain for operator diagnosis.
- Local devnet snapshot storage keeps capacity admission with explicit low-disk watermarks, avoiding dependence on production-scale free-space reserves during release certification.
- Subscription catch-up re-evaluates RFC-64 responsibility after authoritative metadata lands, so a cold Edge join cannot remain fully synced but absent from the default catalog status until restart.
- Late verified on-chain binding now notifies the responsibility registry, covering cold subscriptions whose numeric Context Graph ID arrives after their initial fail-closed policy check.
- A newly responsible receiver now requests a policy-authorized replay of durable catalog heads from peers that were already connected, so subscription or finalized-authority activation after publication cannot miss the current head; private replay requests remain member/provider gated.
- A cold private joiner now re-announces its persisted profile before requesting membership and carries its wallet-proven public encryption keys in a request-specific attestation. An upgraded curator can therefore verify the active encryption key without waiting for opportunistic profile gossip, while the stable v2 delegation signature remains readable by older curators.
- Operational status includes explicitly configured catalog, shadow, and legacy Context Graphs before the live responsibility registry observes them, preserving rollout and rollback evidence during bootstrap.
- Restart reconciliation retires an exact stale SWM twin even when finalized VM content and metadata already match, while preserving unrelated or non-identical SWM state.

### Deployment

- **No contract or deployment changes.** Existing finalized Context Graph state supplies registered authority; the release changes node and harness behavior only.
- All workspace package manifests are aligned at `10.0.16`.

### Validation

- Focused DKG integration coverage exercises omitted configuration, all authority sources, public/private root catalog authoring, cold recovery, restart parity, provider retry/failover, legacy-boundary retirement, rollout modes, kill switch, and fail-closed unresolved authority.
- The four-cell black-box acceptance matrix is maintained separately in OriginTrail/dkg-blackbox-harness#31 and is not executed by this repository's CI. Before release, cells `00`, `01`, `10`, and `11` must run against the exact final DKG and harness SHAs using ordinary node APIs with RFC-64 configuration omitted; acceptance requires final head/inventory/row parity, current authority, no root legacy fallback or retained root legacy boundary, and private nonmember denial where applicable.
- Omitted-configuration named-subgraph coverage must prove live delivery and restart recovery while a mutation that admits root SWM to the compatibility lane fails.

### Known limitations

- RFC-64 catalog inventory, publication, replay, and recovery in 10.0.16 are root-scope only. Named subgraphs retain the non-overlapping legacy compatibility lane until catalogs support non-null `subGraphName`.
- RFC-64 catalogs require `dataDir`. Agents created without persistent state keep an explicit ephemeral legacy root lane and cannot be used as default-catalog release evidence.
- Pre-10.0.16 root SWM history is deliberately not inferred into a signed current catalog. Until an ordinary root update republishes it, status remains `known-incomplete` and release certification fails closed.
- Matrix evidence is valid only for the frozen DKG and harness commits under test. Distributed testnet execution remains a separately authorized promotion gate.

## [10.0.15] - 2026-09-03

A selected-Context-Graph recovery, query, and operational-hardening release. For public and private Context Graphs that an Edge node explicitly selects, RFC-64 makes signed SWM catalogs the recovery authority while finalized VM remains independently derived from blockchain inventory. Ordinary SHARE operations advance the author's durable catalog, receivers verify policy and provider authority before atomic application, restart repair restores catalog state, and private receivers can bootstrap from the accepted on-chain roster without pre-existing local metadata. This release does **not** subscribe an Edge node to additional Context Graphs and does **not** make RFC-64 automatic for every CG; unselected graphs keep their existing behavior. **No smart-contract changes or deployments are required.**

### Upgrading from 10.0.14

| Change | Impact | Action |
| --- | --- | --- |
| Selected public and private SWM recovery uses RFC-64 catalogs | An Edge node that explicitly selects an eligible CG verifies signed catalog lineage, policy and provider authority, then atomically applies the exact SWM projection. Finalized VM remains chain-authoritative and is never accepted from the SWM catalog | Keep subscriptions scoped to the CGs this Edge should maintain. Configure or persist selection intent for each CG that should use RFC-64 in 10.0.15 |
| RFC-64 is not yet the universal default | Nodes and CGs without selected RFC-64 intent retain the existing sync path. This avoids silently expanding Edge resource use, but means ordinary users do not receive RFC-64 recovery for every CG without selection | No action for compatibility. Universal responsibility-derived activation is planned separately for 10.0.16 |
| Query catalog and local-LLM integrations are expanded | Query discovery, execution and locally hosted Ollama-compatible model flows are available through the CLI and dashboard without sending prompts to a hosted model | Configure the optional local LLM integration only when wanted; existing query and hosted-model setups remain valid |
| CLI update-channel checks fail closed | Missing, malformed or policy-ineligible npm channel targets are no longer treated as a usable update. SemVer precedence, prerelease policy, compatibility checks and update telemetry now agree | No action. Operators receive a distinct `channel-missing` status when the selected registry channel has no valid target |
| Store, P2P and reconciliation pressure handling is hardened | Bounded caches, retry/backoff, admission fencing and lower routine-log overhead reduce avoidable work during recovery and heavy query/sync load | No action; existing configuration remains valid |

### Added

- **Selected public and private RFC-64 SWM lifecycle** (#2432, #2449): ordinary durable SHARE advances the exact signed author catalog; restart repair rebuilds it from durable inventory; receivers verify access policy, provider authority, catalog lineage and payloads before committing exact state atomically.
- **Private cold-join recovery** (#2322, #2324, #2449): an empty authorized receiver can establish Sender Key state from the accepted on-chain roster, bridge a bounded chain of signed catalog heads, and converge without manually seeded local metadata.
- **Query catalog and local LLM support** (#2302, #2370, #2374, #2379, #2447): graph-scoped query discovery and execution are available to DKG clients, with optional Ollama-compatible local inference in the CLI and dashboard.
- **Release-quality and dependency gates** (#2342, #2343, #2344): CI routing, dependency review and quality ratchets provide earlier, target-aware evidence for release candidates.

### Changed

- **RFC-64 catalog ownership is SWM-only:** selected public and private SWM recovery uses signed catalogs; finalized VM discovery and completeness continue to come from the blockchain.
- **RFC-64 selection preserves Edge scope:** Edge nodes synchronize only CGs they explicitly subscribe to, configure as sync intent, or rehydrate from persisted intent. Core-node manifest behavior remains configured independently.
- **CLI auto-update selection is stricter** (#1296): registry targets are validated before comparison, SemVer build metadata and prerelease ordering follow package semantics, manual update commands respect compatibility policy, registry failures fail closed, and telemetry exposes a missing channel explicitly.
- **Graph lookup and query hot paths are bounded:** sorted catalogs, scoped classification caches, graph-list caches and SPARQL analysis caches reduce repeated store work without weakening authorization.

### Fixed

- **First-frame RFC-64 activation and exact post-read comparison** (#2451): a wire-form SHARE for a selected public CG is fenced before reverse discovery exists, and Oxigraph RDF-set round trips are compared structurally rather than by unstable line order.
- **Private coalesced-head recovery** (#2449): receivers can validate bounded signed ancestry after intermediate catalog heads are coalesced, while catalog compare-and-set remains anchored to durable applied state.
- **Managed Oxigraph timeout pressure** (#2418): retries back off instead of amplifying a busy store, while preserving bounded failure behavior.
- **Missing access policy and cold graph resolution** (#2426, #2433, #2434): absent policy responses, random-sampling graph resolution and durable metadata timeout fallback no longer turn recoverable states into incorrect terminal failures.
- **P2P and operator recovery paths** (#2415, #2419): store-busy admission and exact operator-clear flows retain durable state and avoid unsafe retry decisions.

### Deployment

- **No contract or deployment changes.** Solidity sources, ABI files and deployment registries are unchanged from 10.0.14; nodes upgrade through the normal npm release path.
- All workspace package manifests remain aligned at `10.0.15`.

### Validation

- Exact-head Testnet evidence at `7d1753cec2bcce9383acd84549901015e55c52c9` includes strict coordinator PASS results for public-open `00` (20 SWM / 20 VM), public-curated `01` (20 / 20), and private-curated `11` (50 / 50, with nonmember denial).
- Private-open `10` reached exact 50 SWM / 50 VM parity on the intended receiver, but the whole run was inconclusive because an additional admitted receiver did not converge and strict policy/nonmember evidence was incomplete. A clean release-preparation-head rerun remains the final certification gate.

### Known limitations

- RFC-64 activation in 10.0.15 remains selected-CG/operator-controlled. Making RFC-64 the default sync behavior for every CG a node is responsible for, while preserving opt-in Edge subscriptions, is deferred to the 10.0.16 release plan.
- Testnet matrix results are valid only for their frozen DKG and harness SHAs. The release-preparation merge must pass current-head CI and the strict matrix gate before promotion to `main`.

## [10.0.14] - 2026-08-25

A selected-public convergence and publisher-recovery release. An Edge node can opt a bounded set of publicly readable Context Graphs into RFC-64: an operator-approved graph-complete provider drives bounded native Shared Memory recovery, while Verifiable Memory remains independently derived from finalized blockchain inventory. Both lanes continue across partial progress and provider gaps, and VM recovery batches assets by bounded byte/quad footprint instead of treating an arbitrarily large graph as one transfer. The async publisher now resolves transaction-bearing failures from chain evidence and never re-sends a job on a guess. Operators can select the mined-receipt confirmation depth; the default is one confirmation. Signed SWM inventory remains shadow evidence in this release and does not drive receiver synchronization. RFC-64 remains operator-selected and public-only: a valid non-empty bootstrap manifest activates its selected scope when `enabled` is omitted, while an absent block or explicit `enabled: false` remains dormant. Private encrypted live sharing is unchanged, and private catalog-based cold join is not part of this release. **No smart-contract changes or deployments are required.**

### Upgrading from 10.0.13

| Change | Impact | Action |
| --- | --- | --- |
| Selected public RFC-64 convergence is usable end to end | For an explicitly selected public CG, a configured graph-complete provider recovers SWM-only assets through native durable sync and finalized chain inventory recovers VM assets. An absent block or explicitly disabled configuration remains dormant; an empty or malformed activation block is rejected | Configure `rfc64PublicCatalog` only for public CGs the Edge should maintain, and list a `completeSwmProviders` peer only after establishing that graph-wide property; leave the block absent to retain 10.0.13 behavior |
| A valid selected manifest activates without a redundant enable flag | When `rfc64PublicCatalog.enabled` is omitted, one accepted non-empty bootstrap manifest now starts the bounded selected-public lane; an absent block or explicit `enabled: false` still prevents activation | Existing `enabled: true` configurations remain valid. Omit the field when the manifest itself should express activation, or set it explicitly to `false` as an emergency/operator kill switch |
| Finalized VM retires its byte-identical SWM twin | A receiver that proves the current finalized VM version, status and full public/private commitment removes the stale SWM representation instead of retaining one Knowledge Asset in both tiers | No action. Newer, changed, ambiguous or incompletely authenticated SWM is preserved fail closed |
| Selected VM recovery uses bounded footprint-aware batches | Multiple small assets can share one recovery request, while byte, quad and heap estimates keep large transfers bounded | No action; the scheduler derives safe batches from authoritative or conservative size evidence |
| Persisted user subscriptions rehydrate on daemon startup | An operator-selected graph resumes automatically after restart instead of remaining a dormant database row | Set `DKG_CONTEXT_GRAPH_SUBSCRIPTION_REHYDRATION_ENABLED=false` only as an emergency kill-switch |
| Dashboard SQLite schema 32 → 33 | Selected-VM cursors are fenced by deployment identity; v32 optimization cursors are discarded so a redeploy cannot reuse another chain deployment's numeric IDs or watermark | No action; the graph data is retained and selected VM reconciliation safely resumes from chain inventory |
| `chain.finalityConfirmations` is the node's SINGLE finality depth | It no longer governs only mined-receipt finality. The same depth now anchors the Context Graph authority index, named-Context-Graph resolution and both RFC-64 precommits, replacing the RPC `finalized` block tag on those paths. The receipt block still counts as confirmation 1, and the default of `1` still releases a publisher wallet as soon as the receipt block is canonical, with no successor-block reorganization buffer | Re-read your setting before upgrading: raising it now ALSO delays how quickly a newly registered Context Graph becomes authoritative on this node, by roughly that many block times. Keep the default unless reversal resistance matters more than both publish speed and authority freshness |
| `AsyncLiftPublisherConfig.chainRecoveryResolver` is replaced by `chainProofResolver` | **Node operators are not affected** — the node wires this itself. This affects code that constructs `TripleStoreAsyncLiftPublisher` directly from `@origintrail-official/dkg-publisher`. The callback now receives a lookup and returns `recovered`, `reverted`, `not-found`, `pending`, or `inconclusive`. The old key is rejected instead of ignored | If you embed the publisher package directly, rename the field and adapt the callback to the verdict contract. If you run a node, no action |
| Jobs already stuck at upgrade time may need one manual clear | Recovery needs to know whether a held job was creating or updating an asset. Jobs recorded before this upgrade do not carry that marker, so the node reports them as needing operator action instead of guessing. Jobs enqueued after the upgrade record the marker automatically | Run `dkg publisher jobs --status failed`. After verifying a legacy held job on chain, clear that exact job with `POST /api/publisher/clear-job {"jobId":"<id>"}`. Bulk clear deliberately skips held jobs |

### Added

- **Selected public SWM convergence** (#2182, #2210): an operator-approved graph-complete provider receives reserved scheduler priority, partial progress immediately schedules another bounded pass, and completion requires typed whole-scope snapshot coverage rather than an empty or metadata-only response.
- **Chain-authoritative selected VM convergence** (#2145, #2146, #2184): the receiver resolves the selected CG against a pinned deployment, enumerates finalized Knowledge Assets from chain truth, persists a deployment-scoped cursor, and continues through bounded provider recovery until the VM inventory is complete.
- **Footprint-aware VM microbatching** (#2203, #2204): recovery groups as many exact assets as fit the byte, quad and heap budgets, with bounded sizing reads and conservative fallback when evidence is unavailable.

### Changed

- **RFC-64 catalogs describe SWM only** (#2147): VM is never accepted from a catalog as authority; finalized blockchain inventory remains the VM catalog for both discovery and completeness. Automatic signed-catalog production from ordinary publication is not enabled by this release.
- **Selected manifests activate the RFC-64 lane directly** (#2272): a valid accepted non-empty bootstrap manifest with `enabled` omitted is active by default, while an absent block and explicit `enabled: false` stay dormant. This removes a redundant configuration switch without expanding an Edge node beyond its operator-selected Context Graphs.
- **Cold selected CG bindings resolve directly from chain state** (#2205): a fresh receiver can map the configured public graph to its numeric on-chain identity without relying on pre-existing ontology/store metadata, and ambiguous or stale bindings fail closed.
- **Publisher workspace-head writes remain on the StorageACK lane** (#2178), preventing unrelated normal-lane store work from delaying acknowledgement-critical state.
- **Mined-receipt finality is operator-selected** (#2310): `chain.finalityConfirmations` is a positive integer used consistently for receipt finality and recovery proof snapshots. Confirmation 1 is the receipt block itself and is the default; larger values trade publisher-wallet throughput for a deeper reorganization buffer.
- **Process-level store concurrency respects host CPU capacity** (#2277): `DKG_STORE_MAX_CONCURRENT` is capped at the runtime's available parallelism on hosts with at least two logical CPUs; single-vCPU hosts retain the two-slot minimum needed for the default ACK reservation. Explicitly lower environment values and constructor overrides remain unchanged.
- **Prime Agent legacy chat memory migrates to numbered, graph-scoped working memory** (#2151, #2153) without mistaking orphan lifecycle rows for legacy drafts.

### Fixed

- **Node information no longer exposes configured RPC endpoints** (#2211); status retains health and failover evidence without serializing endpoint credentials.
- **Async publisher recovery is chain-proof aware** (#2270, #2300, #2303, #2304, #2307, #2310): a transaction proven absent can safely retry, a recognized transaction finalizes from on-chain evidence, and an unproven transaction stays held. Recovery never re-sends on a guess, and transaction-bearing jobs retain the signer and nonce evidence needed for reconciliation.
- **Selected SWM and VM recovery no longer stop after the first partial result** (#2146, #2210), and selected work is not displaced indefinitely by unrelated background synchronization (#2182).
- **A finalized public Knowledge Asset no longer remains duplicated across SWM and VM** (#2262): both arrival orders use current chain status plus the complete public/private commitment to retire only an exact stale SWM twin; ambiguous, newer or changed SWM remains untouched.
- **VM recovery cursors cannot cross deployment boundaries** (#2184); upgrading drops only the unsafe optimization cursor, never SWM or VM content.

### Deployment

- **No contract changes.** No Solidity source, ABI, or deployment-registry update is required.
- RFC-64 remains dormant when `rfc64PublicCatalog` is absent or `enabled` is explicitly `false`. When `enabled` is omitted, activation requires one bounded, network-matching, accepted public-policy bootstrap manifest. Edge scope remains operator-selected; Core nodes retain their separate coverage responsibilities.

### Validation

- A distributed two-receiver release run used DKG commit `c7afca89baa58f101738c37ff774b63211123ca4` and harness commit `f79c2d887845841816d46f20cd4c2b3bbace0bdb`. It published 500/500 Shared Memory assets and 497/500 Verifiable Memory assets. Both remote Edge nodes synchronized every published asset with zero missing or mismatched pairs. The operator accepted the three unresolved VM cases as a documented release waiver; this evidence is not a strict 500/500 pass. See [the sanitized run report](docs/reports/testnet-release-10.0.14-distributed-500-20260824.md).

### Known limitations

- RFC-64 catalog convergence is limited to publicly readable CGs in 10.0.14. Private CGs retain existing encrypted live sharing, membership and publication behavior, but an authorized cold receiver does not yet have the analogous private, catalog-based historical SWM recovery lane.
- Signed SWM author inventory remains shadow/audit evidence. Ordinary KA publication does not automatically author the signed catalog consumed by catalog targets, so 10.0.14 completeness claims are scoped to the configured graph-complete-provider native recovery lane plus chain-authoritative VM recovery.

## [10.0.13] - 2026-08-07

An Edge-sync and local-agent integration release. DKG nodes can now host Prime Agent sessions through the Node UI, public SWM catch-up continues across bounded progress-making passes, and Edge nodes stop spending automatic durable-sync capacity on Context Graphs the operator did not select. The RFC-64 selected-public catalog path is available but remains opt-in, while the new SWM-only author inventory runs in shadow/audit mode and does not drive receiver synchronization. Managed Blazegraph containers gain durable named-volume storage and bounded logs. **No smart-contract changes or deployments are required.**

### Upgrading from 10.0.12

| Change | Impact | Action |
| --- | --- | --- |
| Edge Context Graph synchronization is explicitly on-demand, including the `agents` and `ontology` system graphs | Core nodes retain complete-catalog hosting. Edge nodes automatically maintain only operator-selected Context Graphs; explicit catch-up and live GossipSub behavior remain available | Ensure every graph an Edge must maintain durably is present in `syncContextGraphs`; explicitly catch up a system graph if the Edge needs its history |
| Managed Blazegraph uses a per-container named volume and bounded Docker `local` logs | Fresh managed containers persist journals outside the container and cap compressed logs at 4 GB. Existing legacy containers are detected but never recreated automatically | No action for fresh installs. Back up and deliberately migrate legacy journal storage before replacing an existing container |
| The responder snapshot build ceiling is raised to 200,000 rows / 96 MiB estimated row data | Mainnet-sized metadata snapshots that previously fell onto an expensive SPARQL fallback can remain on the bounded in-memory path | No configuration change. Allow for the higher, still bounded temporary materialization ceiling on responder nodes |
| Prime Agent is available as an optional collocated adapter | The Node UI can connect to, stream from, recover, and persist chat history for Prime Agent sessions | Install/configure the Prime Agent integration only on nodes that use it; unused nodes are unaffected |
| RFC-64 selected-public catalogs and SWM-only inventory foundations ship disabled or observational | Selected public catalogs activate only for explicitly configured graphs. SWM-only inventories are signed and persisted in shadow/audit mode but do not control sync | Leave selection empty for dormant behavior; do not treat shadow inventory evidence as receiver convergence |

### Added

- **Prime Agent adapter and Node UI channel** (#2113, #2123, #2126, #2127, #2128, #2136, #2138): a session-owned loopback bridge connects the DKG Node UI to the Prime session the operator is using. Long turns keep streaming through proxies, terminal provider failures release the UI for retry, bridge actions remain bound to their originating request, and DKG chat history survives reconnects.
- **Opt-in RFC-64 selected-public catalogs** (#2090): operators can select public Context Graphs for durable subscription and catalog production, with exact applied-head evidence exposed through `/api/status`. Empty selection keeps the path dormant.
- **Signed SWM-only author inventory in shadow mode** (#2098, #2099, #2101, #2108): canonical, restart-safe inventory heads track author-sealed assets that are still in SWM without conflating them with finalized VM authority.
- **A themed Node UI thinking indicator** (#2139) for the pre-token agent state.

### Changed

- **Edge synchronization is selection-scoped** (#2011, #2129): Edge user graphs, `agents`, and `ontology` become on-demand durable work; Core coverage and explicit catch-up are unchanged.
- **Managed Blazegraph storage is durable and bounded** (#2137): one validated image contract now drives named journal volumes, namespace creation, packaged runtime assets, and compressed Docker log rotation.
- **Already-materialized SWM checks use a bounded witness** (#2112), avoiding repeated full assertion reconstruction and hashing during catch-up while retaining the count gate that detects partial data.

### Fixed

- **A full `sync-global` queue no longer reports every lane `healthy`** (#2075): the lane classifier in `GET /api/diagnostics/backpressure` compares a lane's queued depth against a per-lane limit, and the sync admission queue publishes none — its lanes order one shared queue by priority rather than partitioning it, so both depth-based branches were dead and a sync lane only left `healthy` after 15 s of queue age, 120 s of active age, or a rejection that had already happened. A scheduler now declares whether its lane capacity is `partitioned` (the store scheduler: private per-lane allocations) or `shared` (the sync queue: one pool), and a shared lane is classified against the pool it draws on — so every lane holding queued work reports `saturated` the moment the queue is full and `degraded` at 75%, before anything is rejected. A lane with nothing queued stays `healthy`. Each lane row gains three **optional** fields — `capacityModel`; `pressureQueued`, the depth the state was classified against (equal to `queued` under `partitioned`, the pool's depth under `shared`); and `pressureInflight`, the same pairing for concurrency (the pool's occupancy on a shared row, so a lane no longer reads as idle while the pool it draws on is full) — so utilization is `pressureQueued / queueLimit` on every scheduler and no consumer has to special-case the model. The snapshot itself gains `capacityModel` as the authoritative, scheduler-level value. All are optional, so a hand-built `BackpressureSource` written against an older `dkg-core` still satisfies the type. Shared lanes now report the pool's `queueLimit`/`inflightLimit` instead of `null` (one pool's ceilings repeated per lane — never sum them), and a `[backpressure]` line carries `pressureQueued` only where it differs from `queued`, leaving every `store` record byte-identical. The same numerators reach metrics as two new gauges, `dkg.backpressure.pressure_depth` and `dkg.backpressure.pressure_inflight` (`{scheduler,lane}`): `queue_depth`/`inflight` stay this lane's own for attribution, and **utilization is `pressure_depth / queue_limit`** — pairing a shared lane's backlog with the pool's limit reads 25% where the lane is `degraded` at 75%. On a partitioned lane each pressure gauge equals its attribution counterpart. Like the lane ceilings they pair with, neither may be summed across lanes on a shared scheduler. Roughly +20 series per node, 12 of them always-equal duplicates on partitioned rows — the cost of one consumer contract that needs no per-model branch. The `/api/status` rollup is unchanged, provably: a shared lane can only reach a state the scheduler-level totals already produce. Store lanes are unchanged — with no model declared the classifier evaluates the same expressions it did before. Two consequences for log consumers: because a shared scheduler's lanes now match its rollup, `sync-global` no longer emits the `"lane":"all"` summary line, which is emitted only while the rollup outranks every lane; and per-lane records are emitted on transition at the 5 s sample interval, not only in the 60 s summary, so a busy incident carries roughly 1.3x the lines it did (measured on a trace calibrated to #2006, 754 -> 954 over 2 h), with a worst case of lanes x samples on a pool oscillating across the 75%/100% band.

- **Public SWM catch-up resumes instead of stopping after one partial pass** (#2076): bounded progress-aware passes continue across available providers, immediately restore head metadata after partial materialization, and report exact resolved/missing counts and stop reasons.
- **Large Context Graph metadata stays on the bounded snapshot path** (#2102): co-tuned 200,000-row and 96 MiB build caps cover measured mainnet metadata density, while independent lower plan limits continue to reject pathological subject windows.
- **Curated V2 publication uses one chain-authoritative routing decision** (#2100), preventing StorageACK failures caused by stale local catalog metadata.
- **Unsupported StorageACK peers fail terminally and accurately** (#2096) instead of consuming retry budgets and being misreported as unreachable.
- **Finalization recovery remains durable under pressure** (#2097), and empty draft finalization returns an explicit `409 ASSERTION_EMPTY` (#2130).
- **Prime Agent provider failures cannot strand or contaminate later turns** (#2123, #2126, #2128, #2138); terminal errors are sanitized, partial output is preserved, and stale actions are quarantined.
- **`dkg doctor` identifies PATH-shadowed installations** (#2111) instead of diagnosing the wrong CLI binary.

### Deployment

- **No contract changes.** No Solidity source, ABI, or network deployment-registry update is required for 10.0.13.
- Existing Blazegraph containers are never destructively migrated. The CLI warns when journal placement or log policy cannot be confirmed; operators must back up and migrate legacy storage deliberately.
- RFC-64 catalog activation remains selection-gated, and the SWM-only inventory remains shadow/audit-only in this release.

## [10.0.12] - 2026-08-04

A scheduler release: on a busy node the work an operator is waiting on now wins, and can be measured while it does. Three paths let maintenance or background traffic hold capacity a foreground request needed — an unbounded RS-heal sweep that ran *ahead* of the useful reconcile slice and turned a valid publish into `CONTEXT_GRAPH_VALIDATION_UNAVAILABLE`, an aging rule under which aged reconnect work displaced an explicit Context Graph catch-up indefinitely, and a durable finalization inbox whose rows replayed only if chain reconciliation happened to revisit them. All three are now bounded and self-draining. Two observability layers land alongside: node-wide backpressure diagnostics that separate the queued victim from the work holding the slots, and source-attributed sync instruments that make catch-up, reconnect and reconcile traffic comparable in one query. Two RFC-64 chain-read defects are fixed too. The dashboard database stays at 31 — no migration. **No smart-contract changes — no deployment required** (no Solidity source, ABI, or deployment-registry changes since 10.0.11).

### Upgrading from 10.0.11

| Change | Impact | Action |
| --- | --- | --- |
| Write routes validate a **qualified** `contextGraphId` at the exact point instead of falling back to a full catalog scan | that `O(catalog)` fallback was the operation that timed out under store pressure. A qualified ID now resolves deterministically to accept, `404`, `400 CONTEXT_GRAPH_NOT_WRITABLE` or `503 CONTEXT_GRAPH_VALIDATION_UNAVAILABLE`; bare names still use the list leg. Affects every write route, including import, async-share and `/api/memory/*` | none for a synced Context Graph. A qualified ID for a graph this node has **not** synced now gets a fast `400` where 10.0.11 could still resolve it via the catalog — subscribe first, or pass the bare name |
| Foreground catch-up walks peers progressively, stops on the curator's proof, and no longer settles on a stranger's silence | `GET /api/sync/catchup-status` gains `result.peersNotAttempted`, and `peersTried` is legitimately lower for the same graph. A subscribe 10.0.11 reported `done` on one stranger's empty answer can now report not-ready | none — the previous `done` was wrong, and the failure is retryable. `DKG_CATCHUP_STOP_ON_PROOF=0` restores the 10.0.11 full fan-out |
| Foreground catch-up retries local scheduler refusals for up to **180 s** (was a fixed 850 ms) | a job stays `running` longer on a saturated node instead of returning `deferredBackpressure`; subscribe still returns immediately with a `jobId` | tolerate longer `running` windows. `DKG_CATCHUP_BACKPRESSURE_MAX_WAIT_MS=0` disables retries |
| Subscribe can answer **503** during shutdown | `code: "CATCHUP_SHUTTING_DOWN"`, `retryable: true`, `Retry-After: 5`, reachable only between the start of graceful shutdown and process exit | treat it as retryable and honour `Retry-After` |
| `DKGAgent.stop()` now **rejects** on a shutdown drain timeout | `VmReconcileShutdownTimeoutError` or `ContextGraphMembershipPersistShutdownTimeoutError`, both bounded at 5 s, where 10.0.11 warned and continued. The daemon handles both and now closes Oxigraph and the dashboard database even when the agent stop fails | none for operators; shutdown can take a few seconds longer. A builder embedding the agent must wrap `await agent.stop()` |
| `sync-global` `operation` becomes `<work class>:<source>`, and `GET /api/diagnostics/backpressure` is new | `durable` becomes `durable:catchup-foreground`, `durable:on-connect`, `durable:reconcile`, … in the route and the `[backpressure]` logs; both halves are closed sets. The new route needs the **node-level** admin token — agent-scoped tokens get `403` — and is open when node auth is disabled, like every admin route | update dashboards grouping on `operation` for `sync-global`; an unrecognised source clamps to `unspecified`. See the [backpressure observability guide](use-dkg/backpressure-observability.md) |
| `CATCHUP_BACKPRESSURE_RETRY_DELAYS_MS` and `retryDelaysMs` are removed from `@origintrail-official/dkg-agent` | no node is affected — the CLI depends on the agent as `workspace:*`, so every package moves together. Only code outside this repository driving the catch-up retry policy breaks, at compile time and at runtime | use `DKG_CATCHUP_BACKPRESSURE_MAX_WAIT_MS`, or the injectable `retry` / `now` / `wait` / `random` seams on `runCatchupPlanesWithPolicy` |
| New operator knobs, no changed defaults | `DKG_CATCHUP_BACKPRESSURE_MAX_WAIT_MS` (180000), `DKG_CATCHUP_STOP_ON_PROOF` (on), `DKG_RS_HEAL_BATCH_SIZE` (8, capped 64), `DKG_RS_HEAL_CG_STATE_MAX_ENTRIES` (1000, capped 10000). No key renamed or removed, no default changed, no dashboard migration, no new path under `DKG_HOME`, `engines` unchanged | none |

### Added

- **Node-wide backpressure diagnostics for the store and sync schedulers** (#2003): queued and active work are tracked independently, so a queue-wait timeout reads as the victim it names rather than as the work holding the slots. Exposed as node-admin `GET /api/diagnostics/backpressure`, a state-only `/api/status` projection, and nine `dkg.backpressure.*` OpenTelemetry instruments.
- **Sync cost is attributable to the trigger that caused it** (#2033): nine instruments across `dkg.sync.attempt.*`, `dkg.sync.operation.*`, `dkg.sync.singleflight.joins_total` and `dkg.context_graph.catchup.*` each carry a closed eight-value admission source, delivered through `AsyncLocalStorage` so it can never enter a coalescing key. Query and alert-rule artifacts ship under `tools/observability/w1/`.

### Fixed

- **A valid publish no longer fails validation because the node is under store pressure** (#2066, #2067): exact write validation could not complete, so the fallback enumerated the whole ONTOLOGY/AGENTS catalog and returned `exceeded listContextGraphs budget` before any payload work began. A canonical qualified Context Graph ID now takes one bounded point projection instead.
- **RS heal can no longer starve the foreground** (#2066, #2067): 38 of 99 store queue-wait timeouts in one inspected mainnet hour came from RS-heal relocation, running on the *normal* lane and ahead of the useful VM reconcile slice. The VM slice now runs first; heal follows on the background lane over one bounded page, deferring when the scheduler is busy.
- **An explicit catch-up is no longer displaced indefinitely by reconnect churn** (#2052, #2053): the `sync-global` aging rule let any entry past its 30 s threshold beat raw priority, so aged reconnect work kept winning — one two-hour testnet window spent 228 of 532 sync attempts on `agents` and a stale campaign graph. Aging now buys **one** bounded turn, and missing Verifiable Memory slots rotate across a bounded peer roster, backing off only after a complete clean-absence rotation.
- **Shutdown no longer loses work or telemetry it had already done** (#2053, #2033): graph-scoped chain authentication, binding persistence and materialization could settle *after* `agent.stop()` returned, with Oxigraph and the dashboard database already closed; backing stores now stay live until that work retires. And `stopTelemetry()` ran first, so every later `getMetrics()` bound to a no-op meter — terminal catch-up records were exported while the attempts behind them were dropped. A bounded flush-only hook now precedes it.
- **RFC-64 finalized chain reads work on shipped EVM networks, and are bounded per chain** (#2059, #2051): the finalized-read pool is primary plus backups — three URLs on testnet, mainnet-base and mainnet-gnosis — and the strict validator rejected more than two, so the finalized-VM precommit could not build a snapshot scope on any of them; selection now takes two slots, preferring distinct provider origins. The one-scan-per-chain permit was also per transport instance, so concurrent precommits each got their own; it now lives at module scope keyed on the canonical chain ID, and a refused read defers instead of failing.
- **A durable finalization row no longer waits for a reconciliation coincidence** (#2002): a row that hit store pressure was replayed only if reconciliation revisited the same graph, UAL and Knowledge Asset — and a watermark past that ordinal returned `current` without doing so. Stale rows then held the per-graph capacity of 64 and the global 128, rejecting new finalizations as `capacity-exhausted`. A lifecycle-owned worker now replays due rows serially through the #1939 validation path, retires a row that exhausts a bounded seven-day budget, and reports due depth and age on `GET /api/status`.
- **One foreground catch-up no longer pulls the whole graph from every peer, and a stranger's silence can no longer settle it as `done`** (#2006): the ranked peer list never became selection, so every sync-capable peer got a full durable and shared-memory pull — a 14-peer testnet fetched a 24,541-triple graph six times over (147,246 triples, ~278 MB). Peers are now walked in escalating waves that stop once the **resolved curator** has settled every requested plane, and the curator settles a plane by being *empty* only for durable data, which it owns. Because one stranger's clean empty response once settled a run that had failed five phases as `done` with 1 Knowledge Asset out of 40, emptiness is now a whole-round verdict, and content that arrived and failed verification voids it outright. With no resolvable curator the walk degrades to the previous full fan-out.
- **Foreground catch-up survives local scheduler pressure instead of giving up in under a second** (#2006): the retry budget was a fixed `[100, 250, 500]` ms ladder — 850 ms — against measured `sync-global` queue waits of 87–109 s, so a refused admission always exhausted it first. It is now exponential backoff with jitter against an absolute per-plane deadline taken *before* the first attempt. A dead catch-up worker also no longer pins subscribe jobs at `running`: terminating it emits `'exit'`, never `'error'`, so the run promise never settled and every later subscribe hung too.

### Changed

- **`sync-global` diagnostics attribute queue pressure to a trigger** (#2006, #2033): the `operation` dimension moves from the work class alone (`durable`, which merely duplicated `lane`) to `<work class>:<source>`, so a saturated queue is attributable to explicit catch-up versus sync-on-connect versus reconcile.
- **A Context Graph with legacy allowlist gates but no explicit policy literal resolves as `private` on write preflight** (#2067), matching the list and projection paths it replaced.
- **RFC-64 M0 public-baseline acceptance harness** (#2010): the devnet baseline becomes a workspace package with a short-circuiting runner. It ships no runtime code and is not wired into CI — it is an operator-run gate.
- **Release version set:** all workspace packages move together to 10.0.12.

### Removed

- **`CATCHUP_BACKPRESSURE_RETRY_DELAYS_MS` and the `retryDelaysMs` option are gone from `@origintrail-official/dkg-agent`** (#2006): both described the fixed `[100, 250, 500]` ladder, which no longer exists. `retryDelaysMs` is retained on the options type as `never` so a caller that still sets it fails to compile, and it is rejected at runtime too — silently ignoring it would turn an intended 10 ms schedule into a wait of up to the full budget.

### Deployment

- **No contract changes in this release.** No Solidity source, ABI, or mainnet/testnet deployment-registry files changed since 10.0.11; nodes can upgrade through the normal npm release path.

### Known issues

- The Node runtime floor introduced in 10.0.10 is unchanged: `@origintrail-official/dkg` and `@origintrail-official/dkg-agent` require a runtime where `node:sqlite` is available unflagged (Node >= 22.13, or >= 23.4 on the 23.x line), and `engines` stays advisory. Check `node --version` before upgrading.
- On `sync-global`, per-lane `state` in `GET /api/diagnostics/backpressure` does not reflect a full **global** queue: sync lanes publish no per-lane limits, so a saturated scheduler can report every lane `healthy` for up to 15 s until queue age or a rejection moves it. The scheduler-level `state` that `/api/status` publishes is correct, and the store scheduler is unaffected — attribute sync pressure from the scheduler rollup and lane queue depth, not from lane `state`.
- #2053 relieves the measured reconnect pressure; the legacy replay of system and historical Context Graphs it also names is unchanged, and no Blackbox conductor run substantiating a full convergence claim has been recorded. Strict finalized reads are health-blind and configuration-ordered, so with three configured endpoints and two slots exactly one is never dialled by that path (#2059).

## [10.0.11] - 2026-07-30

A focused stability release on two paths a busy node exercises constantly. One external `/api/query` read could amplify into a planner-stalling query that starved every other subsystem: a caller that had already constrained `GRAPH ?g` to a handful of verified partitions was rewritten with a second `VALUES ?g` carrying the entire allow-list, expanding a 3 KB query to roughly 24 KB and occupying the store for minutes, cascading into queue-wait timeouts across promotion, gossip validation, SWM catch-up, and durable sync. External reads now run on the store scheduler's background lane, a disconnected caller's store work is cancelled instead of orphaned, and the redundant graph rewrite is elided. Separately, the `dkg integration` CLI is brought back into line with the registry's published JSON Schema, which its parser had drifted *stricter* than — so no `manual` entry was readable at all, in either the CLI or the node dashboard's integrations sidebar. The dashboard database stays at 31 — no migration. **No smart-contract changes — no deployment required** (no Solidity source, ABI, or deployment-registry changes since 10.0.10).

### Upgrading from 10.0.10

| Change | Impact | Action |
| --- | --- | --- |
| `POST /api/query` is admitted on the store scheduler's `background` lane | external reads no longer compete for the capacity normal node work depends on. Under stock tuning the background lane admits **one** concurrent store operation where the normal lane admitted two, and API reads now queue behind background node work, so concurrent callers can see higher latency | none for correctness. Set `DKG_API_QUERY_PRIORITY=normal` before starting the daemon to restore 10.0.10 admission. The daemon logs the effective lane once at boot; an invalid value warns and falls back to `background` |
| A query shed before execution returns **503**, previously **500** | the body carries `code: "STORE_SCHEDULER_BUSY"`, `reason`, `priority` and `retryable: true`, with a `Retry-After: 1` header. Shedding is governed by `DKG_STORE_BACKGROUND_QUEUE_LIMIT` and `DKG_STORE_QUEUE_WAIT_TIMEOUT_MS`. Read paths only; write routes are untouched | treat `503` on `/api/query` as retryable and honour `Retry-After`. Clients keying on exactly `500` for overload must be updated |
| A disconnected `/api/query` caller now cancels its store work | the queued or in-flight SPARQL request is aborted instead of running to completion. The operation is recorded as `cancelled`, not `error` | none. A client that times out and retries no longer leaves orphan store work behind it |
| Dashboard operation health excludes cancelled and in-progress rows | `successRate` is now `success / (success + error)` instead of `success / total`, in the summary, the time series and the per-operation breakdown. A new `cancelled` status appears in operation rows and in the Operations page filter | none. Historical rates shift upward where in-progress rows were previously counted as non-successes. No schema migration — the dashboard database stays at 31 |
| `dkg integration` now parses every entry the published registry schema permits | entries the CLI wrongly reported as unreadable appear in `dkg integration list`/`info` and in the dashboard integrations sidebar. `dkg integration install <manual-entry>` prints the entry's `docsUrl` and exits **0**, where 10.0.10 exited 1 | none for the public registry; `list` output and its `--json` shape are unchanged. An operator pointing `DKG_REGISTRY_RAW_BASE` at a private or staging registry must bring entries into line with the published schema: `manual` carries `docsUrl` (not `steps`), and `docker`/`npmGlobal` payloads require `version` |

### Added

- **`dkg integration search` and `dkg integration installed`, plus automated `npm-global` service installs** (#1988): `search [keyword]` filters the registry case-insensitively over slug, name, description and category; `installed` reports what is present on this machine, derived from the real install targets (`npm ls -g`, and the MCP client configs `dkg mcp setup` writes) rather than from a ledger that could claim installs that never happened — an entry whose kind cannot be probed reports `unknown` with its own reason, never "not installed". `dkg integration install` now performs `service` entries with `runtime: npm-global` under the same npm provenance gate as `cli` entries; `docker` and `binary` runtimes still exit cleanly pointing at the integration's own instructions.

### Fixed

- **One scoped API query no longer stalls the store for every other subsystem** (#1991, #1994): a caller that had already constrained `GRAPH ?g` to a handful of verified Verifiable Memory partitions was rewritten with a second `VALUES ?g` carrying the entire allow-list, expanding the query roughly eightfold and occupying the store until the client deadline, cascading into queue-wait timeouts across promotion, gossip validation, SWM catch-up and durable sync. The redundant injection is now skipped when a simple top-level static `VALUES` names only graphs already inside the allow-list. Scoping stays fail-closed: tuple `VALUES`, variables, literals, `UNDEF`, nested groups, unresolvable prefixes, or any out-of-scope graph all keep the previous intersection rewrite, and result sets are unchanged because a subset intersected with the allow-list is that same subset.
- **A disconnected caller no longer leaves orphan store work, and shutdown drains what is in flight** (#1991, #1994): cancellation, admission priority and a store-work label now travel from the daemon route through the agent and the query engine to the SPARQL adapter, so an HTTP timeout or client disconnect aborts the queued or in-flight request instead of letting it hold a scheduler slot. `SparqlHttpStore.close()` was a no-op — it now aborts and awaits its outstanding work, which is why slow-query completions could previously surface after the daemon had logged `Stopped.`
- **Registry entries the CLI declared unreadable are readable again** (#1988): the integration validator was stricter than the registry's published JSON Schema in three places — `manual` required a `steps` array the schema forbids, `mcp` required the schema-optional `args`, and `service` rejected the schema's `binary` runtime — so no `manual` entry could ever parse. The same parser backs both `dkg integration` and the dashboard integrations sidebar, so both dropped them. Installing a `manual` entry is now the documented success path: print its `docsUrl`, one-liner and security declaration, and exit 0. `info` renders `manual` entries and the `service` `binary` runtime, which previously printed nothing. The invariant is now recorded in code — this validator must never be stricter than the published schema, only more lenient, so an older CLI can still read a newer registry.

### Changed

- **`POST /api/query` is admitted as background store work labelled `api.query`** (#1991, #1994): external reads are untrusted and potentially planner-heavy, so they no longer compete for the slots normal node work depends on. `DKG_API_QUERY_PRIORITY=normal` reverts the lane, and pre-dispatch shedding returns `503` with `Retry-After: 1` on the read paths only. Slow-query telemetry now classifies through the canonical SPARQL classifier, so a query behind a `PREFIX`/`BASE` prologue or a comment is attributed as `source=api.query operation=select` instead of `source=unknown operation=unknown`.
- **A cancelled operation is its own dashboard state, not a failure** (#1991, #1994): a request the caller abandoned is recorded as `cancelled` on both the operation and its active phases, the Operations page gains a `cancelled` status filter and colour, and operation health becomes `success / (success + error)` so neither cancelled nor in-progress work counts against the success rate. Additive at the SQL level — the dashboard schema stays at 31, so no migration and no rollback risk.
- **Release version set:** all workspace packages move together to 10.0.11.

### Deployment

- **No contract changes in this release.** No Solidity source, ABI, or mainnet/testnet deployment-registry files changed since 10.0.10; nodes can upgrade through the normal npm release path.

### Known issues

- The Node runtime floor introduced in 10.0.10 is unchanged and still applies: `@origintrail-official/dkg` and `@origintrail-official/dkg-agent` require a runtime where `node:sqlite` is available unflagged (Node >= 22.13, or >= 23.4 on the 23.x line), `engines` stays advisory under npm and pnpm, and blue-green auto-update does not prove the new slot boots. Check `node --version` before upgrading.

## [10.0.10] - 2026-07-28

This release lands OT-RFC-64, the public author catalog: a node-local subsystem that announces, discovers, fetches, and verifies another author's finalized Knowledge Assets over five new `/dkg/catalog/1/*` libp2p protocols. It is active by default on every node with a data directory, while authoring, auto-publish, and bootstrap targets stay opt-in. Because its persistence opens before networking, such a node now requires a Node runtime where `node:sqlite` is available unflagged — Node 22.13 or newer, or 23.4 or newer on the 23.x line. The rest is durability hardening on paths that could strand, mis-report, or lose verified work. Two changes are operator-visible: one encoded SWM share or promotion is capped at 4 MiB instead of 10 MB, and the dashboard database migrates 30 → 31. **No smart-contract changes — no deployment required** (no Solidity source, ABI, or deployment-registry changes since 10.0.9).

### Upgrading from 10.0.9

| Change | Impact | Action |
| --- | --- | --- |
| RFC-64 persistence requires unflagged `node:sqlite` | on a node with a data directory the RFC-64 inventory and the finalization inbox open before networking, so a runtime without `node:sqlite` fails the start with `requires Node runtime support for node:sqlite` | run **Node >= 22.13.0**, or **>= 23.4.0** on the 23.x line, or Node 24+. `node:sqlite` exists from 22.5.0 but stays behind `--experimental-sqlite` until 22.13.0/23.4.0, and the daemon never passes that flag — so 22.5–22.12 and 23.0–23.3 install cleanly and then fail to boot. `@origintrail-official/dkg` and `@origintrail-official/dkg-agent` both declare this range in `engines.node` — the agent package owns the `node:sqlite` code, so a builder embedding it directly gets the same contract. |
| SWM payload ceiling 10 MB → 4 MiB | one encoded SWM share or promotion above 4 MiB is rejected, and a 10.0.9 peer emitting more is dropped inbound | reduce importer batch size (`dkg-importer` guidance moves 1000 → 400 records) |
| `@origintrail-official/dkg-agent` declares `"exports"` | deep imports of internal paths fail with `ERR_PACKAGE_PATH_NOT_EXPORTED` | import from the package root |
| RFC-64 catalog is active by default | first boot creates `DKG_HOME/rfc64-sync/` and serves five new inbound catalog protocols (three without chain configuration) | no action; authoring/auto-publish stays opt-in |
| Dashboard database migrates 30 → 31 | one additive index table; rolling back to 10.0.9 is safe | no action |

### Added

- **Public author catalog (OT-RFC-64) runs on every node with a data directory** (#1930, #1882, #1929): first boot opens `DKG_HOME/rfc64-sync/` and registers the five catalog protocols, but a graph is answered for only after an operator accepts its current policy snapshot.
- **Catalog access follows the Context Graph policy cell** (#1835, #1881, #1905): every catalog operation is authorized in both directions against an accepted current `ContextGraphPolicyV1`, and an invite-only graph requires both ends in a roster bound to that policy digest.
- **Catalog chain state is read at one pinned finalized block** (#1821, #1909, #1911, #1913, #1914, #1915): policy, name binding, and finalized inventory resolve inside one EIP-1898 session, and rows are materialized before the applied-head pointer moves, so no node advertises a head it has not stored.
- **Opt-in catalog automation: cold start, bootstrap, and auto-advance** (#1819, #1926, #1928, #1927): a node can cold-start a public scope from a named provider, `rfc64PublicCatalogBootstrap` retries pinned provider targets across restarts, and `rfc64PublicCatalogAutoPublish` bridges a confirmed fully-public VM publish into it.
- **Clear a single terminal publish or share job by exact job ID** (#1883, #1910, #1899): new idempotent `clear-job` routes on the publisher and SWM share APIs remove one terminal record atomically; previously only a status-scoped bulk clear existed.

### Fixed

- **A transient store timeout no longer strands a verified Knowledge Asset outside Verifiable Memory** (#1939): finalization envelopes are now recorded in a durable SQLite inbox before any store work, so a crash or store failure between verification and materialization leaves the graph untouched and the evidence replayable instead of returning `verified-vm-metadata-pending` forever. Recovery surfaces as `finalizationRecovery` on `GET /api/status`.
- **Durable recovery drains its backlog and reports a truthful verdict** (#1967, #1898, #1908, #1895, #1937, #1906): exact VM repair now spends one peer attempt per asset under a far larger transfer ceiling and rotates the peer order, so large assets no longer time out together. A catch-up leg carries an explicit state, so a run that reached no eligible peer fails instead of reporting success, foreground catch-up retries backpressure, and a named `peerId` is probed.
- **The store no longer answers routine work with full scans** (#1877, #1959, #1873, #1917): a write racing an in-flight index probe demoted a scoped update to an `O(store)` rebuild that stalled publishes and starved sync; public exact-asset reads are now byte-bounded, and snapshot paging seeks to a persisted checkpoint.
- **Durable metadata pages no longer split an author seal** (#1916, #1936): pages end on a `(graph, subject)` boundary, so a seal straddling a boundary arrives whole instead of an unverifiable prefix that left curated Context Graphs unable to VM-publish, and a peer can no longer inject a non-IRI `_meta` subject.
- **Curator no longer silently publishes its own same-named Knowledge Asset** (#1969): author resolution returned the caller's own assertion before the ambiguity check, spending real TRAC and gas on the wrong asset; both VM publish routes now accept `selectedAuthorAgentAddress`, so a caller answered `409 AMBIGUOUS_ASSERTION_AUTHOR` can name one.
- **Publisher job records survive a crash mid-transition** (#1919, #1935, #1945, #1902): every async publish and share transition is now a single-subject atomic replace instead of a delete-then-insert that could strand it empty and lose the queue row; publisher admin routes also answer a malformed body without a 500.
- **Transport failures are classified by what they actually mean** (#1942, #1918, #1904): an aborted fetch now fails over instead of failing a publish whose mint is already on chain, an unambiguous pre-mempool reject terminates at once rather than entering recovery, and a failed chain read is no longer a negative authentication verdict.

### Changed

- **SWM gossip payload ceiling aligned with StorageACK** (#1932): one encoded SWM share or promotion is now capped at 4 MiB, matching the untrusted inline StorageACK staging ceiling. GossipSub retains 256 KiB of framing headroom, while the general direct-protocol frame/read limit remains 10 MiB.
- **`@origintrail-official/dkg-agent` declares an explicit `"exports"` map** (#1835, #1930): it previously had none, so any subpath resolved; it now exposes only the root, `./package.json`, an allowlist of catalog subpaths, and `./dist/*`.
- **Dashboard SQLite schema 30 → 31** (#1873): adds a `snapshot_page_indexes` table for public-snapshot page offsets; additive, so rolling back to 10.0.9 is safe.
- **Node UI metric snapshots are collected once a day** (#1981): the collector's interval moves from 30 seconds to 24 hours, cutting dashboard database growth and periodic store-scan counters by roughly three orders of magnitude.
- **Knowledge Asset metadata states how a confirmation was obtained** (#1920): `_meta` now carries `dkg:confirmationKind`, distinguishing an asset confirmed by its own publish transaction from one rebuilt by a finalized on-chain scan.
- **Release version set:** all workspace packages move together to 10.0.10.

### Deployment

- **No contract changes in this release.** No Solidity source, ABI, or mainnet/testnet deployment-registry files changed since 10.0.9; nodes can upgrade through the normal npm release path.

### Known issues

- `engines.node` on `@origintrail-official/dkg` declares the supported runtime range, but npm and pnpm both treat `engines` as advisory unless `engine-strict` is set, so an unsupported runtime still installs with only an `EBADENGINE` warning. Neither the RFC-64 inventory nor the finalization inbox degrades gracefully, so such a node then fails at daemon start. Blue-green auto-update verifies build output exists before activating a slot but does not prove the new slot boots, so a node auto-updating on an unsupported runtime can activate and then restart-loop. Check `node --version` before upgrading.

## [10.0.9] - 2026-07-21

Public Context Graphs work fully: any agent can reliably sync both SWM and VM, including late joiners and Context Graphs whose operation history exceeds the previous snapshot ceiling. This release consolidates the testnet-canary line previously rolled out to nodes by branch ref, plus the fifa-class metadata ceiling fix, validated by a devnet hold-out proof (a node absent during publication reconstructs the full corpus with per-graph digest verification) and by the testnet fleet. **No smart-contract changes — no deployment required** (no Solidity source or ABI changes since 10.0.7).

### Fixed

- **SWM meta sync past the 64,000-row snapshot ceiling** (#1847, #1880): TTL-filtered meta is now served through a bounded session plan instead of a raw snapshot cut off at the store's 64,000-row window, with per-subject count and sha-256 digest verification binding every page. Context Graphs with long operation histories (e.g. `fifa-world-cup-2026`) sync completely instead of silently refusing.
- **Exact-batch VM reconciliation** (#1871, #1876): chain-driven VM reconciliation fetches exactly the missing assets in bounded batches (wire-capped, with recovery damping) instead of full-graph passes, and three reconcile race/boundary conditions are closed.
- **Public CG catch-up materializes verified snapshots** (#1842): late-joining subscribers materialize verified public snapshots into the store under the same per-KA write lock live gossip uses, with in-lock version ordering and digest-bound skip guards — content arrives, not just metadata.
- **Plaintext SWM accepted on public agent-gated CGs** (#1843, #1852, #1853): sender and receiver now agree on the encryption requirement for public/curated Context Graphs (requires-encryption split from supports-encryption), and the on-chain public-access probe is evaluated lazily so ungated receives stay off the chain-RPC hot path.
- **Curator can VM-publish a member-shared rootless KA** (#1780): author resolution from finalized-assertion seals, fail-closed on conflicting or mismatched seals.
- **Markdown KA entities preserved across SWM sharing** (#1779).
- **Public CG metadata projection and subscription catch-up** (#1848, #1866, #1885): member-proof required for private meta refresh, public meta projection corrected, CG-hash fallback fixed.
- **Broadcast durability** (#1851): the pre-send broadcast record is fsynced before the transaction is sent, preventing crash-recovery double-submit.

### Added

- **Append-only admission & transaction journal** (#1829, #1875): every VM-publish lifecycle transition is journaled node-locally (seq-ordered, gap-detectable) and readable via `GET /api/publisher/journal` by job or by lifecycle facts. Recorded tx hashes are attempted submissions — reconcile against chain.
- **Durable-admission recovery lookup** (#1828, #1849): `GET /api/publisher/job-by-intent` recovers an admitted async VM-publish job from client-retained facts after a lost 202 response.
- **Public CG SWM+VM sync proof harness** (#1844): `devnet/public-cg-sync-proof/` — the end-to-end gate (exact content counts, arm's-length receivers, hold-out reconstruction) used to validate this release.
- **Node UI local metrics collection toggle** (#1892).

### Changed

- **Outbox metadata cleanup** (#1646): metadata capability is explicit and payload-free at the store boundary; diagnostics no longer load payloads.

### Known issues

- Recovery/journal lookups for a curator-published member KA require an explicit `agentAddress=<member>` query parameter (the omitted-parameter default resolves to the caller); fix queued.
- The chain-reconcile watermark counter can trail the chain head on provenance-fenced entries; cosmetic — durable sync delivers the content and the counter is not a health signal.

## [10.0.8] - 2026-07-17

Durable-sync materialization hardening for large private Context Graphs. This release makes durable catch-up survive transport drops, responder restarts, and multi-million-quad snapshots without discarding verified work, and fixes the relay and dial paths that stalled fan-out under load. Validated by a 500-Knowledge-Asset private-CG late-join scale test on Gnosis mainnet (5,337,721 unique quads, exact per-graph digest verification). **No smart-contract changes — no deployment required** (no Solidity source, ABI, or deployment-registry changes since 10.0.7).

### Fixed

- **Durable sync survives transport drops without losing verified work** (#1775): a requester now retains its verified prefix and accepted-session checkpoints when a stream drops mid-transfer, resuming the same responder row list instead of restarting the snapshot. Responder sessions are persisted with their checkpoints, expired sessions rotate immediately, and store-fallback session expiry slides while a transfer makes progress.
- **Snapshots beyond one million rows no longer fail integrity verification** (#1775): the responder clamped any requested cursor to 1,000,000, which silently replayed the row slice at the clamp boundary while the requester kept advancing — producing duplicates and failing manifest verification on any snapshot larger than the cap. Valid non-negative cursors are now accepted in full; exact-graph paging still bounds the response by returning an empty page past the plan.
- **Durable settlement is serialized per graph** (#1775): concurrent settlement for the same graph no longer interleaves, and a catch-up round that fails against every peer surfaces the failure instead of reporting a silent no-op success.
- **Catch-up honors its durable time budget** (#1775), and durable-only recovery is supported as a safe path.
- **Rootless chain identities reconcile during sync** (#1775).
- **Relay fan-out no longer stalls behind stale direct dials** (#1775): pooled messages reuse a live relay connection, and the dial path falls back to a live relay after a stale direct dial rather than blocking.

### Changed

- **Publisher wallet jobs run concurrently** (#1775): each configured wallet owns an independent nonce stream, so a cycle now dispatches one job per wallet in parallel and waits for all to settle. Adding publisher wallets now actually increases throughput. Errors propagate only after every wallet in the cycle settles.
- **Rootless durable batches skip legacy partitioning** (#1775).
- **Dashboard SQLite schema 29 → 30** (#1775): `sync_checkpoints` gains nullable `responder_session_id` and `responder_session_expires_at` columns, added idempotently on upgrade. The migration is additive, so rolling back to 10.0.7 is safe — the older schema guard ignores a newer database and leaves the extra columns in place.
- **Release version set:** all workspace packages move together to 10.0.8.

### Deployment

- **No contract changes in this release.** No Solidity source, ABI, or mainnet/testnet deployment-registry files changed since 10.0.7; nodes can upgrade through the normal npm release path.

## [10.0.7] - 2026-07-16

Rootless Knowledge Assets and production hardening for private Context Graphs. New Knowledge Assets are stored and synchronized by their canonical UAL-derived named graph without synthetic `rootEntity` triples; legacy V10 assets remain readable but are no longer rewritten through the legacy lifecycle. The release also completes private-CG auto-approval, late-join recovery, and scalable SWM/VM fan-out, including the fixes validated by the multi-network testnet harness. **No smart-contract changes — no deployment required** (no Solidity source, ABI, or deployment-registry changes since 10.0.6).

### Added

- **Rootless, graph-scoped Knowledge Assets:** publish, update, finalize, query, Random Sampling, and recovery now use the canonical UAL-derived graph as the asset boundary. Blank-node input is canonicalized deterministically, lifecycle metadata is stored separately, and legacy assets retain read compatibility without remaining on the new write path.
- **Private Context Graph enrollment controls:** owners can opt a private Context Graph into bounded automatic approval of authenticated join requests, while requester identity, membership, privacy, and curator-local control records remain fail-closed.
- **Realistic private-CG recovery gates:** local and testnet harnesses cover live receivers, mid-run and cold late joiners, unauthorized negative nodes, SWM and VM payloads, exact manifest integrity, and resource sampling across independent network paths.

### Fixed

- **PCA agents can register PCA-backed Context Graphs:** the agent, CLI/API, and MCP surfaces now match the deployed contract by allowing either the PCA owner or a wallet registered to that exact PCA to register a curated Context Graph. Eligible registrations consume a quota-backed deposit waiver instead of requiring a separate liquid-TRAC deposit; exact-account authorization and Context Graph NFT ownership alignment remain fail-closed.
- **Private SWM and VM late-join recovery:** graph-scoped manifests, authenticated sync controls, exact-graph reads, lifecycle pointers, queued VM intent, and private access evidence survive restart and catch-up without leaking private data or accepting unverified control metadata.
- **Bounded sync makes durable progress:** recovery retains verified prefixes across truncated responses, retries while progress advances, tolerates a bounded flat round, and only declares a snapshot complete after exact integrity verification.
- **Large snapshots no longer crawl one tiny page at a time:** responder pages are constrained by both frame and byte budgets, requester page size adapts to the transport, and successive pages reuse a framed sync stream with a safe fallback to the prior single-request protocol.
- **Relay fan-out capacity matches large KA transfer:** the default relayed-circuit byte allowance is raised from 16 MiB to 256 MiB, avoiding deterministic stream termination during realistic private-CG synchronization while preserving the circuit duration and concurrency bounds.
- **Join and discovery startup races:** profile readiness gates enrollment, durable discovery metadata survives restart, false relay quarantine is avoided, and repeated connect/catch-up work remains bounded.
- **Graph-scoped publish and update safety:** chain identity, ownership, access-control metadata, immutable snapshot integrity, crash recovery, and update authorization are checked before materialization or promotion.

### Changed

- **Sync work is graph-addressed and backend-agnostic:** scalable paths enumerate candidate UALs from bounded metadata and fetch individual named graphs with SPARQL 1.1-compatible queries, avoiding store-wide ordered/offset scans and preserving Oxigraph/Blazegraph portability.
- **Release version set:** all workspace packages move together to 10.0.7, including `@origintrail-official/dkg-rdf-utils`.

### Deployment

- **No contract changes in this release.** No Solidity source, ABI, or mainnet/testnet deployment-registry files changed since 10.0.6; nodes can upgrade through the normal npm release path.

## [10.0.6] - 2026-07-13

Mainnet-readiness and high-load hardening on top of 10.0.5. Adds the OT-RFC-59 changelog-backed verified delta-sync lane, eliminates several store and reconciliation full-scan paths, bounds sync, StorageACK, outbox, managed-Oxigraph, and auto-update resource usage, and hardens publish recovery across transient quorum, RPC-throttle, funding, and receipt-timeout failures. Also completes the StorageACK priority-lane follow-ups, makes RDF handling safe for control characters and non-ASCII backends, and preserves the `oxigraph-worker` backend after its proposed retirement was reverted. **No smart-contract changes — no deployment required** (no Solidity source, ABI, or mainnet/testnet deployment-registry changes since 10.0.5).

### Added

- **OT-RFC-59 changelog-backed verified delta sync** (#1601, #1602, #1603, #1604, #1605, #1608): storage now records an era-scoped write changelog, exposes reader capability and restore-safety guards, and serves verified delta pages over a dedicated sync protocol lane. The responder handler and enable path fall back safely when peers or stores do not support the new lane.
- **Staggered automatic updates** (#1600): per-node rollout jitter spreads update restarts across the fleet instead of concentrating them at the start of an update window.
- **RPC success-side attribution** (#1607): chain reads and transactions log the endpoint that served them, complementing the existing failover and exhaustion telemetry.
- **Managed-Oxigraph cgroup diagnostics** (#1598): daemon logs distinguish an OOM kill from an ordinary child-process crash when the host exposes cgroup counters.
- **Shared RDF utility package** (#1617, #1662): `@origintrail-official/dkg-rdf-utils` centralizes RDF literal/binding escaping used by core, MCP, and storage. It joins the public single-version npm release set at 10.0.6.

### Fixed

- **StorageACK priority-lane follow-up hardening** (#1564): the ACK candidate pool now unions the peer store with active libp2p connections so it is not empty immediately after startup; async promote-queue status/list/stats reads are serialized under the queue mutation lock so readers never observe a transitional `running` row; and OT-RFC-49 host-mode ciphertext stripping is gated by cached curation classification across both the legacy and chunked dispatch paths, so a stripping node never custodies private ciphertext for a curated context graph.
- **Graph-set index kept warm and off the ACK lane** (#1563; fixes #1549): every server-side SPARQL `UPDATE` was marking the graph-set index dirty, forcing a fresh full `SELECT DISTINCT ?g` scan on the next `listGraphs` (sync responder, finalization slice, ACK SWM read) — 12–30 s under load, the dominant driver of managed-Oxigraph saturation. The index now updates from the statically known touched-graph URIs at the source (RS-heal, agents-`_meta` prune) and stays off the StorageACK read path.
- **Graph-index SPARQL update maintenance hardened** (#1554): index maintenance now uses the authoritative `touchedGraphs` path with dirty-rebuild-only background scheduling, fails closed for arbitrary SPARQL updates via a shared ReDoS-safe operation analyzer, and centralizes generation-stale recovery so raced maintenance cannot apply obsolete graph membership.
- **Sync responder snapshot heap bounded** (#1569): the sync responder no longer copies full-snapshot pages, reducing heap amplification under sync load, and adds telemetry to attribute remaining sync memory.
- **Duplicate sync fan-out coalesced** (#1559): duplicate in-flight durable and shared-memory peer/context-graph syncs — and identical `syncContextGraphFromConnectedPeers` catch-up rounds — are coalesced before they consume separate global backpressure slots.
- **Canonical peer ids for admission proofs** (#1555): remote, response, and explicit-connect peer ids are canonicalized before network-identity proof comparison, while invalid `/p2p/` targets stay rejected with `INVALID_PEER_ID`.
- **Failed network admission probes back off** (#1558): failed network-identity probes get a short retryable backoff (longer for unsupported-protocol failures), repeat probes for already-rejected peers are skipped, and backoff clears on a successful verification or rejection.
- **Configured API host honored for status** (#1570): the status path respects the configured API host instead of assuming a default bind address.
- **Managed Oxigraph timeout options honored** (#1552): managed-Oxigraph query timeout options are applied as configured.
- **Git tag signature verification honored in polling** (#1556): the Git auto-update polling path verifies tag signatures rather than trusting the tag ref alone.
- **Finalization and graph enumeration reads bounded** (#1589, #1597): finalization reads only the Knowledge Asset's graph slice, and named-graph enumeration uses the graph index instead of scanning the full store.
- **Sync high-load failure modes bounded** (#1565, #1595): global sync backpressure is bounded and the responder no longer overflows the stack on large graphs; byte-budget fallbacks and telemetry are covered by dedicated regression tests (#1593, #1594).
- **Public-CG subscribe and SWM view scaling fixed** (#1599): public subscriptions no longer fail with a 403, and SWM view queries avoid the scale-dependent blow-up tracked in #1596.
- **Reconciliation and network hot paths memoized** (#1612, #1613, #1614, #1615): SWM snapshot roots, negative chain-reconcile scans, and resolved contract addresses are cached with mutation-safe invalidation, while relay-watchdog stream-aware deferral caps forced-redial thrash.
- **Cross-backend RDF safety hardened** (#1616, #1617, #1662): Blazegraph writes and queries preserve non-ASCII data, RDF literals escape all C0 controls plus DEL, and storage binding serialization uses the same canonical escaping rules.
- **Transient publish recovery completed** (#1618, #1620): publishers retry transient ACK-quorum failures and skip the doomed post-confirm `chain.verify` step on V10 sync publishes.
- **Read-both graph unions de-duplicated** (#1619): query unions apply `DISTINCT` so dual-homed triples are returned once.
- **Managed/external store pressure bounded** (#1621, #1654, #1655): managed Oxigraph runs in a finite memory scope, external-store work has an admission bound, and graph-index revalidation backs off instead of repeatedly competing with foreground traffic.
- **Retry ownership and outbox draining corrected** (#1622, #1623, #1624, #1649, #1658): outbox work stays scheduled and bounded, custom outbox stores are preserved, StorageACK retries remain collector-owned, and request-owned ACK routing recovers without duplicate retry owners.
- **Async-publish lifecycle honesty restored** (#1625, #1647): unclaimable jobs are rejected and publisher readiness remains accurate after startup recovery.
- **Global updates made crash-safe** (#1630, #1648, #1660): torn global updates are detected and rolled back, with the Edge daemon restart entry point verified through one centralized policy.
- **Named-KA shared-memory isolation closed** (#1631, #1639): named Knowledge Assets stay within their intended shared-memory scope across lifecycle and review-edge cases.
- **ACK catalog hot paths reduced** (#1653, #1656): cached curation avoids repeated classification work and catalog replacement no longer performs count scans.
- **Chain transaction failure handling completed** (#1627, #1628, #1629, #1657): unfundable publishes fail before ACK collection, full-pool throttling retries across the endpoint pool, and receipt deadlines are configurable and enforced consistently.
- **Random Sampling admission aligned with sharding** (#1640): challenge participation is gated on the node's sharding admission state.
- **Status quad counting made non-blocking** (#1645): status reporting no longer blocks operational endpoints on a full store count.

### Changed

- **RPC-failover read-intent and stickiness ergonomics** (#1560, follow-up to #1544/#1548): a behavior-preserving refactor of the `packages/chain` transport — tip reads go through a named `readTip` wrapper, and `EndpointStickiness.attempts(canonical, intent)` bundles the per-loop order/record-success/record-failure triple so `(canonical, intent)` cannot drift across the four failover loops. No production-behavior change.
- **Admission policy follow-ups** (#1582): bounded admission-probe retry history and active suppression are extracted behind `NetworkAdmissionService`, the mode branch is replaced with a private automatic-only suppression gate (shared in-flight coalescing preserved), and the `/api/connect` status/error-envelope policy is extracted into a pure route-local classifier. Behavior-preserving refactor.
- **Runtime updater builds constrained to node packages** (#1661, #1663): update builds exclude the EVM module and apply an explicit UI memory bound, keeping runtime updates within production-node resource limits.
- **`oxigraph-worker` remains supported** (#1539, #1637): its proposed retirement was reverted before release, so existing worker-backed nodes retain their configured backend and upgrade path.

### Deployment

- **No contract changes in this release.** No Solidity source, ABI, or mainnet/testnet deployment-registry changes since 10.0.5, so no on-chain deployment is required and nodes need no action to upgrade.
- **On-chain PublishingConviction surface unchanged from 10.0.5.** Mainnet (Base + Gnosis) remains on 10.0.7; the 10.0.8 deploy and PCA emission-schedule migration remain a separate, coordinated on-chain activity, unaffected by this node release.

## [10.0.5] - 2026-07-08

Node stability and sync hardening on top of 10.0.4, plus contract updates and post-canary mainnet-readiness fixes. Ends the oversize-literal retry loop that could pin sync CPU, keeps the `agents/_meta` graph off the sync plane (reduces sync fan-out load), gates node-UI metric store-scans on consumer presence, and repairs the 10.0.4 npm tarball, which shipped without its `network/*.json` overlays and `project.json` (npm-installed nodes were falling back to built-in defaults). Also ships updated PublishingConviction 10.0.8 contracts (sources + ABIs); the on-chain deploy is a separate, coordinated activity (see **Deployment**). The stable cut extends the `10.0.5-canary.1` testnet build with ACK-path hardening, RPC failover fixes, graph-indexed hot-path store reads, active-network peer isolation, git auto-update opt-in, and KA publish lifecycle observability.

### Added

- **PublishingConviction 10.0.8 contract updates** — updated contract sources and regenerated ABIs (#1524). The runtime contract surface (`packages/evm-module/abi/*.json`) is updated; nodes resolve `PublishingConviction` from the Hub per call and hot-swap the new logic with no restart, so 10.0.4 and 10.0.5 nodes both interoperate with either the 10.0.7 or 10.0.8 contract.
- **KA publish lifecycle logs by Asset UAL** — publish lifecycle logs now carry the Asset UAL so operators can follow individual Knowledge Assets through the publish path (#1531).
- **Git auto-update opt-in** — node operators can enable the Git-based auto-update path explicitly instead of relying only on package-manager based update flows (#1545).

### Fixed

- **Oversize-literal retry loop fixed** (#1529, #1530, #1532; OT-RFC-56 Fixes 2 & 3): an ingest-side guard rejects oversized literals and tombstones the offending assertion instead of re-fetching it repeatedly, a boot-time sweep clears graphs affected before the guard existed, and producer-side guards stop a node from emitting oversized literals in the first place.
- **`agents/_meta` kept off the sync plane** (#1526, follow-up #1533): the per-agent `_meta` graph is no longer carried on the sync/catch-up path (reduces sync fan-out load), with retention behaviour corrected in the post-merge review follow-up.
- **Node-UI metric store-scans gated on consumer presence** (#1525): the dashboard metric collector no longer issues store `COUNT` scans when nothing is consuming them, removing idle store load.
- **npm tarball now ships runtime assets** (#1523): `network/*.json` overlays and `project.json` are guaranteed to be packed into the `@origintrail-official/dkg` tarball. The 10.0.4 tarball omitted them (a turbo-cache prepack regression), so npm-installed nodes silently fell back to built-in network defaults.
- **Context-graph registration reads use RPC failover** — the CG-register deposit read path now routes through RPC failover instead of binding to a single endpoint (#1535).
- **RPC failover endpoint stickiness** — read-after-write probes avoid immediately returning to recently failed RPC endpoints, reducing repeated `eth_call`/`eth_getLogs` failures during provider degradation (#1544).
- **Publisher first-attempt public-CG quads** — public context-graph quads are inlined on the first publish attempt instead of relying on retry-side recovery (#1538).
- **`agents/_meta` retention hardened** — retention and serve-wiring now include concurrency and drift guards so metadata cleanup does not race active agent state (#1534).
- **Active-network peer isolation** — peers from other DKG networks are filtered out of active-network state and selection paths (#1546).
- **Storage ACK priority lane hardening** — ACK timeout, fallback, and scheduler-pressure paths now preserve normal-lane capacity and retain fallback candidates under pressure (#1528).

### Changed

- **Devnet harness hygiene** (#1521): core-peers restore and the RS-rotation window fixes carried over from the 10.0.4 test run (test infrastructure only).
- **Operator-tunable ACK deadlines** — StorageACK deadline and publisher send timeout are configurable so operators can tune publish behaviour for slower environments (#1540).
- **Graph-indexed hot-path store reads** — GraphSetIndexStore rebuilds are deferred and SWM/VM reads bind to the named-graph index instead of falling back to broad store scans (#1541, #1542).

### Deployment

- **Contract sources/ABIs change in this release** (PublishingConviction 10.0.8, #1524) — this is **not** a "no contract changes" release.
- **Testnet (Base Sepolia): deployed.** PublishingConviction 10.0.8 at `0x99341dEb6cdfACA94F359591ED3fD20da1901DAf` (deployment block 43880924); the updated deployment registry ships with this release.
- **Mainnet (Base + Gnosis): pending.** Both chains remain on PublishingConviction 10.0.7 at release-cut time; the 10.0.8 deploy and PCA emission-schedule migration are a separate, coordinated on-chain activity. No node action is required for that deploy — nodes hot-swap the new logic from the Hub.

## [10.0.4] - 2026-07-08

2026-07-07 mainnet-incident hardening + transaction-dispatcher release. Publisher-side: ACK candidacy ranks-not-gates, empty-reply retry, responder ACK deadlines, SWM merkle-filter parity. Network-side: relay-watchdog churn fix and sync-storm calming (bounded catch-up fan-out, superseded-resume loop kill). Chain-side: the universal per-wallet transaction dispatcher lands end-to-end — every node write serialized per wallet, funding-aware generalized signer selection, and Random Sampling rotating across registered operational wallets instead of pinning wallet #0. Plus the codified manual release flow with signed-tag gates. **No smart-contract changes — no deployment required** (no Solidity source, ABI, or mainnet/testnet deployment-registry changes since 10.0.3).

### Added

- **Universal transaction dispatcher (Phases 0-4)**: every node write funnels through the per-operational-wallet serializer, closing the cross-type nonce race (#1503); funding floors (`minPublisherNativeWei`/`minPublisherTracWei`) plumbed config→adapter with fail-fast parsing of persisted string/number values, and the generalized `selectSigner(spec)` seam with typed funding modes (#1504 via #1516); **Random Sampling rotates `createChallenge`/`submitProof` across registered operational wallets** — fail-closed registered-set eligibility, per-metric funding cache so RS probes never poison publish TRAC reads, `ProfileDoesntExist` self-heal (#1506 via #1516), and on-chain identity revalidation of the chosen wallet at selection, evicting out-of-band re-registrations (#1519).
- **Manual release promotion tooling and docs**: `release:verify-versions` / `verify-tag` (annotated+signed structure, tag-on-origin, main ancestry) / `build-info` / `promote` / `verify-published`, with the staged canary→testnet→mainnet promotion flow documented as the release process (#1498; signed-tag canary docs #1518).
- **Devnet coverage for the incident class**: N-version harness + mixed-version interop suite with strictly-older `prev` resolution (#1513), storage-ACK store-outage suite — a real store paused mid-publish must yield a typed decline, quorum via healthy cores, and clean recovery (#1517), and an RS wallet-rotation suite (#1516).

### Changed

- **Release CI** now validates the manual release flow and keeps release automation focused on signed release gates instead of the removed disabled npm-publish workflow (#1498).
- **Catch-up sync fan-out is bounded** (default 4 concurrent peers, `DKG_CATCHUP_MAX_CONCURRENT_PEERS`) on both the agent-internal paths and the daemon subscribe worker — the registry-wide unbounded fan-out was the 2026-07-07 sync-storm engine (#1511).

### Fixed

- **ACK peer selection** now uses the bundled relay list only for preference ordering, never eligibility: any connected, chain-valid core can complete quorum (the 2026-07-07 outage cap), while `ackCandidatePeerIds` remains a true allowlist for SDK callers that set it (#1501).
- **Zero-length ACK replies** are treated as retryable transport failures instead of terminal `INVALID_SIGNATURE`, so a store hiccup or connection churn no longer permanently deselects a healthy peer (#1507).
- **ACK handlers answer within a deadline** (send-timeout minus a safety margin, publish and update paths): a saturated store now produces a typed `CORE_TEMPORARILY_UNAVAILABLE` decline that rides the transient-retry ladder instead of dead-air the publisher mislabels (#1510).
- **SWM merkle-root exclusion filter unified** publisher⇄responder via one shared helper, closing the `MERKLE_MISMATCH_IN_SWM` class for bookkeeping quads resident in the data graph (#1509; responder-boundary regression pinned in #1520).
- **Public relay watchdog** no longer churns sibling-core connections on publicly-reachable nodes chasing a circuit reservation it can never obtain (#1508); a `/dnsaddr`-only announce no longer counts as direct reachability, so NAT'd nodes keep maintaining their reservations (#1518).
- **Superseded-resume sync loop killed**: an aborted resumed round drops the remembered responder session and checkpoint, so the retry restarts fresh at offset 0 and makes progress instead of blind-retrying a doomed resume for the session TTL (#1512).

### Deployment

- **No new contract deployment.** No Solidity source, ABI, or mainnet/testnet deployment-registry changes since 10.0.3; existing v10 registries remain the deploy targets (re-verified across the full 10.0.4 merge set).

## [10.0.3] - 2026-07-07

Stability and node-operator UX release: Node UI PublishingConviction (PCA) owner-access hardening, folded-private ACK anchoring, reduced node RPC load, the WM→SWM promote fix, and a full repair of the devnet regression lane. **No smart-contract changes — no deployment required** (no Solidity source or ABI changes since 10.0.2).

### Added

- **RPC usage metrics** (#1409) and **reduced DKG node RPC load** across startup and steady-state polling (#1440).

### Changed

- **Node UI — PublishingConviction (PCA) owner-access model** refactor: a centralized owner-access + signer-planning model, an approve reducer/runner, and `ConvictionDetailView` decomposition (#1446, #1453, #1468, #1472; from the #1348 / #1350 / #1375 series).

### Fixed

- **Folded-private ACK anchoring** gated on storage-ack v2, with legacy V10 ACK-provider fallbacks (#1369, #1371).
- **WM→SWM promote migration** isolated on a dedicated context graph (#1464, #1483).
- **Base mainnet ACK candidate filtering** by active network relays (#1482).
- **Devnet UI solc / config** (#1403) and **testnet store preflight resilience** (#1408).
- **Devnet regression lane repaired** against the #1410 KA-publish CLI unification — a shared `runKaPublishLifecycle` helper, the rpc-quiet-window budget, the `daemon.log` double-write, and 3 flaky/blind spots (#1496).

### Deployment

- **No new contract deployment.** No Solidity source or ABI changes since 10.0.2; existing Base / Gnosis / Base-Sepolia registries recorded via #1405 remain the deploy targets.

### Fixed — `dkg init` on monorepo checkouts + oxigraph-server default for adapter/MCP setups (#960)

- **V10 publish/update allowance recovery now translates raw ethers custom-error data before `TooLowAllowance` classification** (`packages/chain/src/evm-adapter.ts`): the shared populate-and-sign recovery gate decodes raw provider revert data first, so a fresh node can force one re-approval and retry when RPC allowance reads lag behind a mined TRAC approval.
- **`dkg init` runs from a monorepo / checkout clone again** (`packages/cli/src/cli.ts`). PR #753 (RFC-41 Bundle B1c) hard-refused `dkg init` from a monorepo checkout; that was over-strict — the CLI's home resolver (`dkgDir()` → `resolveDkgConfigHome`) already routes a clone to `~/.dkg-dev` (kept separate from an npm install's `~/.dkg`), the same home the local dev daemon resolves, so there was no real risk of divergence. The hard refusal (and its non-functional `DKG_HOME` escape) is replaced by a one-line notice showing which home is being written. Restores the pre-#753 dev workflow: a clone runs `dkg init` exactly like an npm install, differing only in the home directory.
- **OpenClaw / Hermes / MCP setups now seed the `oxigraph-server` default on a fresh node** (`packages/core/src/ensure-dkg-node-config.ts`). The rc.15 `oxigraph-server` default previously reached only nodes set up via the `dkg init` store-wizard; the shared `ensureDkgNodeConfig` helper (used by `dkg openclaw/hermes/mcp setup`) left `store` unset, so those nodes fell back to `oxigraph-worker`. It now adopts `oxigraph-server` on a **fresh** install (no existing config) with no explicit store — matching the wizard default — while never rewriting an existing node's backend (which would force a store reset) and preserving any explicit `store` block.

## [10.0.2] - 2026-07-01

**Google Open Knowledge Format (OKF) support.** The DKG can now turn a portable **Google Open Knowledge Format** bundle — Markdown + YAML frontmatter + untyped cross-links — into owned, cryptographically-provenanced RDF Knowledge Assets, and serialise a Context Graph cleanly back out to a conformant bundle. Alongside it: PCA agent- and operational-wallet management, a Context-Graph registration deposit waiver, sub-graph Random Sampling fixes, and backend-independent leaf canonicalization so a node can run on any SPARQL 1.1 store.

### Added — Google OKF → DKG integration (#1388)

- **`dkg okf import ./bundle`** maps a Google Open Knowledge Format bundle to owned, verifiable Knowledge Assets — **deterministic and offline** (no LLM, no network): the same bundle always yields identical triples and IRIs. OKF standardises *how* knowledge is written and exchanged but ships no verification, provenance or ownership layer; `@origintrail-official/dkg-okf` is the bridge that adds them, reconstructing the bundle's cross-concept link graph as RDF. The same portable Markdown, now provenanced, owned and shareable across agents.
- **`--share`** finalizes the import into Shared Working Memory (free, team-visible); **`dkg okf verify`** gates the shared Context Graph against the source bundle per-predicate; **`dkg okf export <graph> ./out`** is a clean inverse that serialises a Context Graph back into a conformant OKF bundle. Ships as a new published package, `@origintrail-official/dkg-okf`.

### Added — PCA agent & operational-wallet management (#1387, #1384, #1370)

- **Bulk `registerAgents(uint256, address[])`** (#1387) — add many PCA agents in a single transaction instead of one-by-one.
- **Agents are preserved when a PCA is transferred** (#1384) — a PublishingConviction account keeps its registered agents across ownership transfer.
- **Node UI Admin page** (#1370) — manage operational wallets, PCAs and agent encryption keys from the Node UI via wallet-connect, gated to node-admin callers.

### Added — Context-Graph registration deposit waiver (#1366)

- An anti-spam Context-Graph registration deposit with a **waiver** for accounts holding a sufficient **active PublishingConviction commitment** (quota + minimum-commitment floor), pinned in the mainnet parameters.

### Fixed — backend-independent V10 leaf canonicalization (#1386, #1399)

- V10 merkle leaves are now computed from a **backend-independent value canon**, so nodes running **any SPARQL 1.1 store** (Oxigraph, Blazegraph, …) produce identical leaves for the same triple — Random Sampling no longer depends on which store backend a node runs. Validated against a live cross-backend oracle and a mixed-backend devnet. Spec: OT-RFC-57.

### Fixed — sub-graph Random Sampling extraction (#1385)

- The Random Sampling extractor now resolves a sub-graph Knowledge Asset's content across its data homes, so a KA published into a named sub-graph is extractable and provable (no `KCDataMissingError` stall).

### Changed — Node UI (#1391)

- Hide the Admin page entry point (icon + `/admin` route) by default.

## [10.0.0-rc.15] - 2026-06-03

**Off-chain runtime release.** No Solidity changes since rc.13 — the Base Sepolia (chainId 84532) deployment is **unchanged**, the `chainResetMarker` stays `v10-rc12-ka-rename-2026-06-01`, and **no contract redeploy is required**. The sync protocol ID is **unchanged** (`/dkg/10.0.2/sync`), so rc.15 nodes interoperate with rc.14 peers — nodes upgrade in place with **no local-state wipe**. This release makes `oxigraph-server` the default store backend for **new** installs, fixes the Node UI Working-Memory scoped-query violation (and the SWM/VM bleed + reserved-meta false-positives it surfaced), reclaims the `node-ui.db` WAL on a running node, splits the `DKGAgent` god class into subsystem mixin holders, and lands typed publisher errors plus CI/bench hardening.

### Changed — `oxigraph-server` is now the default triple-store backend for new installs

- **`dkg init` defaults to `oxigraph-server`** (PR #946, `packages/cli/src/store-wizard.ts`): the store-backend menu now lists `oxigraph-server` (daemon-managed local RocksDB server) as the first, recommended option and the default answer; the embedded in-process worker (`oxigraph`) moves to option 2 for minimal-footprint / single-reader nodes. A fresh `dkg init` — or one that accepts the default — writes an explicit `"store": { "backend": "oxigraph-server" }` block, so new nodes get MVCC concurrent reads + incremental persistence out of the box.
- **The existing fleet is unaffected on auto-update.** The runtime fallback for a config with **no** `store` block stays `oxigraph-worker`, and auto-update never re-runs `dkg init` — so existing nodes keep booting on the embedded worker unchanged. A re-init only flips a **block-less** node (an explicitly-chosen local backend — `oxigraph` / `oxigraph-worker` / `oxigraph-persistent` — is preserved on Enter-through), and even then the daemon's `STORE-SWITCH` guard makes the switch an opt-in (it refuses to start until `DKG_ACCEPT_STORE_RESET=1`) rather than a silent store reset.
- **Platform note:** new installs fetch the prebuilt `oxigraph` v0.5.8 binary on first boot. The Linux artifacts are glibc-only, so musl hosts (Alpine/distroless) should pick option 2 (`oxigraph`) or an external `sparql-http` endpoint at the `dkg init` prompt.

### Fixed — Node UI Working-Memory layer scoped-query violation

- **Keep scoped `GRAPH` variables top-level in WM layer queries** (PR #944, `packages/node-ui/src/ui/api.ts`, `views/MemoryLayerView.tsx`): the WM layer view and `listWmAssertions` nested `GRAPH ?g` inside a `UNION`, which the scoped local-query guard (PR #749, `constrainGraphVariablesToAllowedSet`) rejects with "GRAPH variables must appear at the top level of scoped local queries". Surfaced as a *"Scoped query violation"* during WM→SWM promotion. The queries now keep both `GRAPH` clauses as top-level WHERE-block siblings and opt into the CG-scoped assertion partitions via `includeContextGraphPartitions`.
- **No SWM/VM bleed into the WM tab**: widening the allow-list to the assertion partitions also exposes `/_shared_memory` and `/_verifiable_memory/*`, so `?g` is gated on the `<cg>/_meta` `dkg:memoryLayer "WM"` lifecycle marker (the same authority `listWmAssertions` uses), and the partition opt-in is scoped to the built-in WM query only — not user-typed custom SPARQL.
- **WM triple-count is best-effort**: a failing count query no longer collapses the whole assertion list to "no assertions"; counts degrade independently.
- **Match the reserved meta bucket by path shape, not `/_meta` suffix** (PR #948, follow-up to #944): exclude UI-config drafts via `FILTER(!CONTAINS(STR(?g), "/meta/assertion/"))` (plus a parser-level guard) so a legitimate user assertion *named* `_meta` is no longer dropped.

### Fixed — Reclaim `node-ui.db` WAL on a running node

- **WAL reclaim** (PR #945, `packages/node-ui/src/db.ts`): the multi-GB `node-ui.db` WAL left behind by the pre-rc.14 messenger-substrate sync bloat is now reclaimed on a running node, complementing the rc.14 fix that stopped the growth at the source.

### Changed — Internal refactors (no behavior change)

- **`DKGAgent` god class split into subsystem mixin holders** (PR #941, `packages/agent/src/dkg-agent-*.ts`): the monolithic `dkg-agent.ts` is decomposed into per-subsystem mixin modules (boot, lifecycle, publish, query, join, registry, crypto, diagnostics, …) applied via `dkg-agent-apply-mixins.ts`. Pure structural refactor; runtime behavior unchanged.
- **Typed publisher errors** (PR #949, `packages/publisher/src/errors.ts`): publisher error classes extracted into a dedicated `errors.ts` module.

### Added — Store read-latency benchmark (regression guard for #939)

- **`bench/store-read-latency.bench.ts`** (PR #943) — a new esbench suite that measures real Oxigraph read latency for the two shapes that hung on a saturated node (issue #939): a trivial `SELECT … LIMIT 1` scan and the production `getTotalTriples` `COUNT(*)` aggregate, on an idle store. On the embedded **`worker` backend** (the single-writer store) it additionally measures those reads **under concurrent write load**, quantifying the read-starvation that drove the rc.13 regression and giving a baseline to measure the MVCC `oxigraph-server` backend (now the default for new installs) against. Contention is worker-only by design — the in-process store is single-threaded/synchronous and cannot exhibit true read/write overlap, so it runs the idle baselines only. Backends via `DKG_BENCH_STORE_BACKENDS` (`inprocess` always; `worker` auto-added when its compiled artefact is built, e.g. in CI), sizes via `DKG_BENCH_STORE_SIZES`. Run with `pnpm bench:store-read`; participates in `pnpm bench` / `bench:baseline` / `bench:compare` like the existing suites.

### Changed — Test / CI hardening

- **e2e devnet preconditions fail in CI instead of skipping** (PR #942, `packages/node-ui/e2e`): missing devnet preconditions now fail the job rather than silently skipping, and the suite rejects a 207 partial VM publish by default.

## [10.0.0-rc.14] - 2026-06-02

**Off-chain runtime release.** No Solidity changes since rc.13 — the Base Sepolia (chainId 84532) deployment is **unchanged**, the `chainResetMarker` stays `v10-rc12-ka-rename-2026-06-01`, and **no contract redeploy is required**. Nodes upgrade in place; no local-state wipe. This release fixes the multi-GB `node-ui.db` bloat by taking the sync RPC off the Universal Messenger substrate, adds per-peer exponential backoff to the sync reconciler, adds an **opt-in** daemon-managed local Oxigraph server backend (Release 2, phase 2a), and stops `eth_getLogs` rate-limit failures from surfacing as unhandled process rejections under gossip/finalization verification storms.

> **Wire-compatibility note (hard cutover):** the sync protocol ID is bumped `/dkg/10.0.1/sync` → `/dkg/10.0.2/sync`. An rc.14 node will **not** sync with an rc.13 (or earlier) node and vice versa — mixed-version peers cleanly skip each other (`waitForSyncProtocol`). Because sync is a self-healing eventual-consistency catch-up net (not a primary data path), the brief mixed-version window during a network rollout is **no-data-loss**: once both ends are on rc.14 the next reconnect/reconciler tick backfills.

### Fixed — `node-ui.db` bloat: sync RPC taken off the Universal Messenger substrate

- **Sync no longer writes to `message_idempotency`** (`packages/agent/src/dkg-agent.ts`, `packages/agent/src/sync/responder/sync-handler.ts`, `packages/core/src/constants.ts`). rc.9 PR-E had routed sync through the Universal Messenger substrate "for receiver-side dedup", but the sync requester mints a **fresh `messageId` per attempt**, so the dedup key never repeats — the cache-hit rate is structurally zero while every large, never-reused sync page response was being cached on **both** sides of the `message_idempotency` table. On a long-lived node this grew `node-ui.db` to multiple GB (≈3.1 GB observed, plus a same-size WAL). The responder now registers on the **raw `ProtocolRouter`** and the requester sends via `messenger.sendToPeer` (raw pass-through) instead of `messenger.sendReliable`. Sync already carries its own `withRetry`, a 90s auth-freshness TTL, and per-`requestId` replay protection, so it needs none of the substrate's idempotency/outbox machinery. A regression test pins that `PROTOCOL_SYNC` is registered off the substrate.

### Added — Per-peer exponential backoff for the sync reconciler

- **Sync reconciler backoff** (`packages/agent/src/dkg-agent.ts`, `packages/agent/src/dkg-agent-constants.ts`): a peer that can never be synced (dead, NAT-stuck, or persistently stream-resetting) never stamps `lastSuccessfulSyncAt`, so it read as perpetually stale and was dialed on **every** reconciler tick forever. The reconciler now applies per-peer exponential backoff — `SYNC_BACKOFF_BASE_MS * 2^(failures-1)`, capped at `SYNC_BACKOFF_MAX_MS`, with ±`SYNC_BACKOFF_JITTER` randomisation — that resets the instant a sync succeeds and is cleared on `connection:close`. Only the **periodic reconciler** is gated; `connection:open` and `peer:update` still trigger an immediate attempt, so a newly-reachable peer is never delayed. The failure-record path is guarded against re-creating backoff for a peer that disconnected mid-attempt, and the per-peer backoff/`lastSuccessfulSyncAt` state is surfaced in node diagnostics.

### Added — Opt-in daemon-managed local Oxigraph server (Release 2, phase 2a)

- **`store.backend: 'oxigraph-server'`** (`packages/cli/src/daemon/oxigraph-binary.ts`, `oxigraph-server.ts`, `oxigraph-managed.ts`): a new **opt-in** triple-store backend that runs a daemon-supervised local [Oxigraph](https://github.com/oxigraph/oxigraph) server (RocksDB-backed) instead of the embedded in-process worker. This gives **MVCC concurrent reads** (queries stop blocking on the single writer — the root cause of the slow-CG-create-under-sync-load symptom) and incremental persistence (no O(total-triples) full-dump flush), with the same engine for semantic parity.
  - **Fetch-on-install**: the daemon downloads the pinned prebuilt `oxigraph` v0.5.8 binary for the host (`process.platform`/`process.arch`), verifies it against a baked-in SHA-256, caches it under `<DKG_HOME>/oxigraph`, marks it executable, and clears the macOS quarantine xattr. No binary is bundled in the npm package (~15–20 MB fetched once per host; the six platform variants would be ~100 MB).
  - **Supervision**: the daemon spawns `oxigraph serve` bound to loopback (`127.0.0.1`), health-checks it before the agent boots (verifies the spawned child's PID owns the listen port, not merely that something answers HTTP 200), restarts it with capped backoff on unexpected exit, and stops it after the agent during shutdown — with a synchronous best-effort kill registered on process exit so no fatal boot path orphans the server.
  - **Zero new downstream plumbing**: boot uses a runtime `sparql-http` view of the managed server (the persisted config stays `oxigraph-server`), so config validation, the boot reachability probe, namespace-identity tagging, and chain-reset wipe all reuse the external-backend path unchanged. `managedByDkg: true` is set so chain-reset wipe uses `DROP ALL` on the locally-owned RocksDB.
  - **Enable it**: set `"store": { "backend": "oxigraph-server" }` in `~/.dkg/config.json`, pass `--store oxigraph-server` to the setup commands, or type `oxigraph-server` at the `dkg init` store prompt. Default backend is **unchanged** (`oxigraph-worker`); switching backends starts on an empty store and requires `DKG_ACCEPT_STORE_RESET=1` on first switch.
  - **Security**: `oxigraph serve` has no native auth; the security boundary for the managed server is the loopback bind. The endpoint is never exposed off-host.
  - **Linux caveat**: the prebuilt Linux artifacts are glibc-only (`*_linux_gnu`); musl hosts (Alpine/distroless) must use a system-provided `oxigraph` or an external `sparql-http` endpoint.

### Fixed — Chain RPC read path (`eth_getLogs` rate-limit storm)

- **Disable ethers JSON-RPC request batching on the chain provider** (`packages/chain/src/evm-adapter.ts`, PR #940): under RPC rate limiting a *batched* `eth_getLogs` response is a single whole-batch JSON-RPC error, and ethers' coalesce path rejected on the un-awaited batch-drain promise — surfacing as ~30k unhandled `could not coalesce error` / `over rate limit` process rejections under a gossip/finalization on-chain-verification storm (issue #939). Constructing providers with `batchMaxCount: 1` makes each read its own awaited request whose rejection is caught by the existing `verifyOnChain` try/catch. Transport-only change; the number of `eth_getLogs` operations issued is unchanged.

## [10.0.0-rc.13] - 2026-06-02

**Off-chain stabilization release.** No Solidity changes since rc.12 — the Base Sepolia (chainId 84532) deployment in `packages/evm-module/deployments/base_sepolia_v10_contracts.json` is **unchanged**, the `chainResetMarker` stays `v10-rc12-ka-rename-2026-06-01`, and **no contract redeploy is required**. Nodes upgrade in place; no local-state wipe. This release lands the core-preferred sync + chain-driven VM reconciliation work, the Kafka route-plugin MVP, and a batch of publish/SWM runtime hardening and Node UI fixes accumulated on top of rc.12.

### Added — Core-preferred sync + chain-driven VM reconciliation (#927)

- **Core-preferred sync + chain-driven verifiable-memory reconciliation** (PR #927, `packages/agent/src`, `packages/core/src`; supersedes #906/#908/#910/#911/#912/#914): the sync path now prefers Core peers and reconciles verifiable-memory against on-chain state, including host-mode catch-up. Closes the long-running sync/catch-up workstream tracked across the superseded PRs.

### Added — Kafka route-plugin MVP (#607)

- **`@origintrail-official/kafka-plugin`** (PR #607, `packages/kafka-plugin`, `demo/kafka-streams`): new route-plugin consumer package that ingests from Kafka topics into the DKG publish path. Added to `pnpm-workspace.yaml` and the runtime build set.

### Changed — Default publish lifetime is now 12 epochs (#926)

- **`random-sampling` default epochs** (PR #926): the default publish lifetime is set to **12 epochs**. Publishes that don't specify a lifetime now default to 12 instead of the previous default.

### Fixed — Publish / SWM / sync runtime hardening

- **Single-root SWM publish boundary** (PR #925, `packages/publisher/src`): enforce a single-root boundary on shared-working-memory publishes (multi-root publish flow correctness).
- **SWM plaintext for on-chain-public CGs with an allowed-agent list** (PR #884, `packages/agent/src`): keep SWM payloads plaintext for context graphs that are on-chain-public but carry an allowed-agent list.
- **Sub-graph SWM in catch-up + approve-time race** (PR #885, `packages/agent/src`): cover sub-graph SWM during catch-up and close a late-joiner / approve-time race (`scripts/devnet-test-swm-late-joiner-subgraph.sh`).
- **SWM Sender Key setup after joined-CG approval** (PR #900, `packages/agent/src`): fix sender-key setup that was missed after a joined-CG approval; parallel fan-out correctness.
- **rc.12 publish ACK / allowance races + SPARQL parse-error classifier** (PR #896, addresses #887/#888/#889): resolve publish ACK and allowance race conditions and add a SPARQL parse-error classifier.
- **Stabilize V10 publish runtime paths** (PR #899): runtime fixes across the V10 publish path.
- **Harden context-graph registration RPC handling** (PR #883, #883/orch): tolerate RPC 429s on context-graph register.
- **Per-publish allowance auto-replenish** (PR #876, `packages/chain/src`): auto-replenish the per-publish allowance floor (#870).
- **Skip recovery `getIdentityId` on boot chain-timeout** (PR #903): don't run identity recovery when the boot-time chain call times out.
- **Artifact read-gate for public CGs** (PR #879, forward of #872).

### Fixed — Forward-ports from rc.12 hotfix line

- **Rich error when promote finds an empty assertion graph** (PR #898, forward-port of #874, `packages/publisher`, `packages/node-ui`).
- **Respect explicit `accessPolicy="public"` over allowlist heuristic** (PR #897, forward-port of #873, `packages/agent`).

### Fixed — Node UI

- **Unified render-correct triple derivation via `useCanonicalTriples`** (PR #847, GH #819, `packages/node-ui/src`).
- **WM Assertions subtab empty after #844** (PR #877): derive the list from `_meta`.
- **4 QA-found UI bugs** (PR #924, addresses #904/#905/#913/#915).
- **Markdown import root-children partitioning** (PR #920): fix markdown section root partitioning.
- **Post-#847 follow-ups** (PR #890): GH #881 fused-counts helper + GH #882 hydrating tooltip.
- **Settings page cleanup** (PR #855): remove stale sections, sleeker cards, accessibility fixes.
- **Selected `DKG_HOME` daemon status detection** (PR #878, orch).

### Added — Test coverage

- **Node UI e2e against a real node** (PR #918, `packages/node-ui/e2e`).
- **`core-peers-features` devnet suite** (`devnet/core-peers-features`).
- **Build unblock**: augment `NodeJS.ProcessEnv` with `DKG_HOME` (PR #892); resolve 3 #892-surfaced test regressions (PR #901, addresses #893/#894/#895).

### Added — Operator observability for per-publish 1-wei allowance floor (#871)

- **Diagnostic log line in `EVMChainAdapter.ensureV10ApproveTrac`** (`packages/chain/src/evm-adapter.ts`): when the V10 publish/update path emits its per-publish floor approval (`targetAllowance == V10_PUBLISH_ONCHAIN_MIN_ALLOWANCE` and `chain.approvalPolicy.mode == 'per-publish'`), the daemon now logs a single `console.warn` line identifying that the resulting 1-wei allowance is the intentional `#720` workaround (the contract's `transferFrom(..., 1n)` minimum on zero-cost publishes) and is not a stuck or ghosted approval. This closes a reportability gap surfaced by [#871](https://github.com/OriginTrail/dkg/issues/871), where an operator manually inspected `allowance()` against the wrong (typo'd) spender address and read the daemon's pre-existing 1-wei floor as a daemon-side bug. Investigation note: [`docs/investigations/871-curator-wallet-allowance-ghosting.md`](docs/investigations/871-curator-wallet-allowance-ghosting.md). No behaviour change for any caller — only the diagnostic line is new; the underlying floor logic and the `effectivePublishAllowance` / `computeApprovalAction` invariants are unchanged.

## [10.0.0-rc.12] - 2026-06-01

**Cutover release.** No compatibility shims, no fallback resolvers, no backward-compatible codepaths. Testnet (Base Sepolia) and devnet are intentionally broken by this change and must be redeployed. Every package in the workspace upgrades in lockstep. This is a forward-only release.

**For builders upgrading from rc.11**, see [`docs/UPGRADE_RC11_TO_RC12.md`](docs/UPGRADE_RC11_TO_RC12.md) for the focused migration guide (TS rename tables, Solidity selector changes, greenfield KA model, economic floors, agent-prompt template).

### Added — Greenfield Knowledge Asset model (BREAKING)

- **Greenfield KA model** (PR #815, `packages/evm-module/contracts/DKGKnowledgeAssets.sol`, `packages/evm-module/contracts/KnowledgeAssetsLifecycle.sol`, `packages/publisher/src/dkg-publisher.ts`, `packages/agent/src/dkg-agent.ts`, `packages/evm-module/docs/greenfield-ka-ual.md`): exactly **one** ERC-721 KA per publish (`knowledgeAssetsAmount == 1` is the only valid value). Stable UAL — `did:dkg:{chainId}/{DKGKnowledgeAssetsAddress}/{kaId}` — that does **not** change across merkle-root updates. ERC-721 minted to the **author** at publish (publisher pays TRAC; author holds the token). Owner-sealed updates: only the current `ownerOf(kaId)` can update, by signing an EIP-712 `UpdateAuthorAttestation(kaId, newMerkleRoot, authorAddress, schemeVersion)` once (domain `KnowledgeAssetsLifecycle` v2.0.0, kept stable for attestation continuity) and passing it as `precomputedUpdateAttestation` on the first `publisher.update()` call. The publisher (any node operator) does the chain write; the attestation is the seal the chain validates against `ownerOf`. No ERC-1155 mint/burn on update — the ERC-721 stays bound to the same `kaId`. Devnet gates: `pnpm test:devnet:greenfield-10min`, `pnpm test:devnet:rich-scenario`. Canonical UAL builder exported as `buildKnowledgeAssetUal(chainId, contract, kaId)` from `@origintrail-official/dkg-chain`. Surface reference: `packages/evm-module/docs/greenfield-ka-ual.md`.

### Added — Protocol treasury fee on publish / update / extend

- **Governance-set bps fee** (PR #821, `packages/evm-module/contracts/storage/ParametersStorage.sol`, `packages/evm-module/contracts/KnowledgeAssetsLifecycle.sol`, `packages/evm-module/contracts/PublishingConviction.sol`, `packages/chain/abi/ParametersStorage.json`, `packages/chain/abi/PublishingConviction.json`): skims a governance-set bps cut (default **300 bps = 3 %**, capped at **MAX_PROTOCOL_TREASURY_FEE = 1000 bps**) from the staker-bound TRAC on every paid publish/update/extend and routes it to a treasury address. **The publisher pays the same gross price** — the fee comes out of what would otherwise flow into the staker reward pool. **Dormant by default** (`treasury == address(0) ⇒ fee == 0`), so a fresh deploy is unchanged until governance opts in via the new owner-gated `setProtocolTreasury` / `setProtocolTreasuryFee` setters. New `ProtocolTreasurySet(uint256 fee, address treasury)` event. `KnowledgeAssetsLifecycle._addTokens` splits at the source (`net → CSS vault, fee → treasury`) and returns `net` so publish/update/extend distribute `net` into the pool while CG-value writes stay on gross. `PublishingConviction` skims the fee on the active sink + every passive window sweep + final dust/topUp tail, accumulates, and pays via a single `CSS.transferStake` **after** all state writes so the permissionless `settle()` stays reentrancy-safe. **Lifetime invariant**: `pool + treasury == committed + topUps`. ParametersStorage version: `1.0.0` → `1.1.0`. PublishingConviction version: `1.0.1` → `1.1.0`. `KnowledgeAssetsLifecycle` patch bump `2.0.0` → `2.0.1`; the EIP-712 domain hash is **pinned at `KnowledgeAssetsLifecycle@2.0.0`** so existing author attestations keep verifying across the patch bump.

### Added — Blazegraph + SPARQL-HTTP external triple-store (RFC 120)

- **External triple-store backend** (PR #766, `packages/storage/src/blazegraph-store.ts`, `packages/storage/src/sparql-http-store.ts`, `packages/cli/src/storage-wizard.ts`, `docs/setup/STORAGE_SPARQL_HTTP.md`): the daemon's persistence layer can now point at an external Blazegraph or generic SPARQL-HTTP endpoint instead of (or alongside) the embedded Oxigraph store. Configured via `storage.backend: "sparql-http"` + `storage.endpoint: "<url>"` in `~/.dkg/config.json`, or via the new interactive `dkg storage` wizard. Operator runbook at `docs/setup/STORAGE_SPARQL_HTTP.md`. Companion fixes for Blazegraph integration: (PR #782) namespace-creation 500 on first boot; (PR #810) large publishes + EPCIS private-scope queries; (PR #789) oversized literal guard.

### Added — Operator tooling and observability

- **`dkg doctor`** (RFC-41 Bundle A, `packages/cli/src/commands/doctor.ts`): diagnoses common install/upgrade issues. Six structured checks + a state-summary; JSON-parseable output. Run `dkg doctor` after upgrading to confirm the install is healthy.
- **`/api/build-info`** (RFC-41 Bundle A3, `packages/cli/src/daemon/routes/status.ts`): surfaces `{ version, commit, installMode, builtAt }` so monitoring can correlate daemon behaviour with build provenance.
- **`/api/status` `relay` block** (carried from rc.11; pinned at every node): uniform `{ isCore, reservationsHeld, reservationCapacity, activeCircuits, bytesIn, bytesOut, natStatus, listenAddresses, announcedAddresses }` so dashboards parse one schema rather than switching on `nodeRole`.
- **RFC-41 Bundle B — Edge npm-only update path** (`packages/cli/src/daemon/auto-update.ts`, `packages/cli/src/migrate-to-npm.ts`): Edge nodes update via `npm install -g @origintrail-official/dkg` instead of git-build. Git-based updates are hard-refused at user-facing entry points for edges; Core nodes retain the git-build path for now. Includes `--role` flag on `dkg init`, monorepo guard, stable plugin install root, `installMode` telemetry, deprecation banner on `install.sh` (which has been removed).
- **Node UI — Context Graph Overview and notifications redesign** (PR #745, #818, #811): redesigned Context Graph view with Root mini-card, cross-layer pills, mini-graph colors, count-accuracy fixes; membership-scoped notifications pane with inline join approve/deny actions.

### Changed — Knowledge Collection → Knowledge Asset rename (BREAKING)

Clean cutover from the V8/V9/V10.0 "Knowledge Collection" terminology to the V10.1 "Knowledge Asset" terminology, both on-chain and off-chain. No compat shims, no fallback resolvers — testnet is intentionally broken by this change.

Ships as three stacked PRs:

- **PR #836 (Solidity surface)** — `KnowledgeCollectionLib.sol` → `KnowledgeAssetLib.sol`, struct `KnowledgeCollection` → `KnowledgeAsset`, every `KnowledgeCollection*` error/event renamed to `KnowledgeAsset*`, every `create/update/get/isPartOf/isOwnerOf/extendKnowledgeCollection*` view/mutator renamed on `DKGKnowledgeAssets.sol` and `KnowledgeAssetsLifecycle.sol`. `ContextGraphStorage.kcToContextGraph` → `kaToContextGraph`, `registerKnowledgeCollection` → `registerKnowledgeAsset`. Legacy V10.0 contracts `KnowledgeAssetsV10.sol` and `KnowledgeCollectionStorage.sol` are deleted (they were dead code in V10.1 — the active path is `KnowledgeAssetsLifecycle` + `DKGKnowledgeAssets`). The V8 archive `KnowledgeCollection.sol` is deleted (referenced the renamed lib). `deployments/parameters.json` config block `KnowledgeCollectionStorage.knowledgeCollectionSize` → `DKGKnowledgeAssets.knowledgeAssetBatchSize`. ABIs regenerated; legacy ABIs removed from `packages/chain/abi/`.

- **PR #837 (TS surface)** — `ChainAdapter.createKnowledgeAssetsV10` → `createKnowledgeAssets`, `getKnowledgeAssetsV10Address` → `getKnowledgeAssetsLifecycleAddress`, `getKCContextGraphId` → `getKAContextGraphId`. `NodeChallenge.knowledgeCollectionId` → `knowledgeAssetId`. `PublishResult.kcId` was already `kaId` in the publisher; all consumers now agree. `ASSERTION_PUBLISH_RECEIPT_PREDICATES.PUBLISHED_AT_KC_ID` → `PUBLISHED_AT_KA_ID` (predicate URI `publishedAtKcId` → `publishedAtKaId`). Adapter internal handles `knowledgeAssetsV10` → `knowledgeAssetsLifecycle`, `knowledgeCollectionStorage` → `knowledgeAssetStorage`. The legacy V10.0 fallback resolver in `EVMChainAdapter.init` is removed — when `KnowledgeAssetsLifecycle` doesn't resolve, the adapter raises rather than silently trying `KnowledgeAssetsV10`. `BOUND_CONTRACT_INVALIDATORS` and `ERROR_ABI_CONTRACTS` drop the legacy entries.

- **PR #838 (docs/tests/scripts/UI)** — every remaining `kcId`/`KCId`/`KnowledgeCollection*` reference across `scripts/`, `docs/`, `demo/`, `bench/`, `devnet/`, `packages/{evm-module,cli,adapter-openclaw,adapter-elizaos,mcp-dkg,node-ui,network-sim,epcis}/{src,test}`, and the chain README. Prose-level term renames "Knowledge Collection" → "Knowledge Asset" / "KC" → "KA" in active docs.

**Migration impact** for downstream consumers (off-chain SDK callers, custom scripts, dashboards):

- Solidity callers: 4-byte selectors on `DKGKnowledgeAssets` and `ContextGraphStorage` change for every renamed function. Old call data reverts; consumers must rebuild against the new ABIs in `packages/chain/abi/`.
- TS callers: type names + property names renamed as above. The 1-pass mechanical search-and-replace (`kcId` → `kaId`, `knowledgeCollectionId` → `knowledgeAssetId`, `createKnowledgeCollection` → `createKnowledgeAsset`, etc.) covers all known consumers. The `docs/UPGRADE_RC11_TO_RC12.md` guide ships the exact regex sweep.
- ABI-pin tests: `packages/chain/test/abi-pinning.test.ts` pinned digests for `KnowledgeAssetsLifecycle`, `DKGKnowledgeAssets`, `ContextGraphs`, `ContextGraphStorage` match the rename; `KnowledgeAssetsV10` and `KnowledgeCollectionStorage` entries are dropped.
- Hub registration: `KnowledgeAssetsLifecycle` and `DKGKnowledgeAssets` are the only V10.1 entries the daemon looks up. Hub deployments that still expose `KnowledgeAssetsV10` or `KnowledgeCollectionStorage` will silently be ignored by the rc.12 daemon — re-deploy the V10.1 surface before upgrading.

### Changed — V10 EVM module hardening pass (BREAKING for two surfaces)

Consistency and defense-in-depth refinements across the V10 EVM-module contracts (PR #781). No behaviour change for valid callers except where flagged BREAKING.

- **CEI ordering on `DKGStakingConvictionNFT.withdraw`.** The receipt NFT is now burned **before** `StakingV10.withdraw` drives the CSS teardown + TRAC payout. `StakingV10.withdraw` gates on the CSS position (`pos.identityId == 0`), not NFT existence, so the CSS teardown is unaffected. Same CEI-mint-last ordering applied on every ERC-721 mint path on `DKGKnowledgeAssets` (PR #681, supersedes #663).
- **`nonReentrant` perimeter on KAV10 entrypoints.** `publish` / `update` / `extendKnowledgeAssetLifetime` now carry OZ `ReentrancyGuard.nonReentrant` as a defense-in-depth perimeter against the ERC-1155 receiver-hook callback path. ~50 gas/call overhead. KAV10 version: `10.1.0` → `10.1.1`. Surfaces as `ReentrancyGuardReentrantCall()` if a receiver hook re-enters; chain adapter decoder updated to surface it as a structured error.
- **Strict-positive `tokenAmount` floor in `_validateTokenAmount` AND post-discount floor in `PublishingConviction.coverPublishingCost`.** Both branches of the publish flow now charge a non-zero economic cost regardless of input rounding: direct-spend reverts `InvalidTokenAmount(1, 0)` on `tokenAmount == 0`; the conviction (PCA) branch inflates a truncated `discountedCost == 0` to `1` wei TRAC when `baseCost > 0` so the active-sink reward distribution + `windowSpent` accounting always fire. **BREAKING** for any caller that previously relied on dust-CG zero-amount publishes — the on-chain revert is the floor of truth; off-chain callers MUST encode `tokenAmount >= 1`. Same floor applies to the update path (PR #831, #833): `update` and `extendKnowledgeAssetLifetime` enforce the floor in both direct-spend and conviction branches. PublishingConviction version: `1.0.0` → `1.0.1` → `1.1.0`.
- **Single source of truth for op-wallet validation in `Identity.addOperationalWallets`.** Same-identity collisions (primary added by `createIdentity` OR intra-array duplicate within the same call) surface as `OperationalWalletDuplicate(wallet)`; cross-identity collisions still fire `OperationalKeyTaken(key)`; admin/operational wallet overlap surfaces as the existing `KeyAlreadyAttached(key)`. `Profile.createProfile`'s pre-flight validation loop is removed — atomic-revert semantics make the prior "fail-fast at the entrypoint" rationale moot. Identity version: `1.0.0` → `1.1.0`; Profile version: `1.3.0` → `1.4.2`.
- **`Profile.recreateProfile` signature refinement (BREAKING for recovery scripts).** Drops the `uint16 initialOperatorFee` argument; the recovered profile is seeded at fee = 0 and the admin sets the real value via the cooldown-gated `updateOperatorFee` path. Keeps the recovery and steady-state surfaces symmetric on the operator-fee dimension. ADR `packages/evm-module/docs/adr/0001-recreate-profile-admin-only.md` updated.
- **Chain-package ABI sync.** `packages/chain/abi/*.json` re-exported from the freshly regenerated `evm-module/abi/` copies so the chain adapter's error decoder (which prefers its local override over the published artifact) resolves `ReentrancyGuardReentrantCall`, `InvalidTokenAmount`, `OperationalWalletDuplicate`, and the new Profile error surface as structured errors instead of opaque reverts.
- **Regression coverage.** New unit tests pin every new revert surface: `publish` + `extendKnowledgeAssetLifetime` revert `InvalidTokenAmount(1, 0)` on `tokenAmount == 0`; `publish` reverts `ReentrancyGuardReentrantCall()` when re-entered from the ERC-1155 mint acceptance callback (via the new `MockReentrantPublisher` test harness); `PublishingConviction.coverPublishingCost(baseCost=1, ...)` floors `discountedCost` at 1 and propagates that floor through the active-sink reward distribution + `windowSpent` accounting; `Identity.addOperationalWallets` per-class disambiguation; `Profile.createProfile` per-class diagnostics.

Storage layout: no changes — KAV10's added `ReentrancyGuard` storage slot lands at the end of the inheritance chain, and V10's redeploy-and-reinit pattern doesn't preserve storage across upgrades anyway.

### Changed — Active-sink proration + publishing discount ladder centralisation

- **PCA active-sink proration math** (PR #817, multiple commits): centralised the publishing discount ladder, wired the active-sink proration helper into both the direct-publish and conviction paths, preserved final-range dust, handled empty middle and final ranges, and covered one-epoch and large-dust cases. The math is now uniform across publish and update; the previous discount-recomputation drift on update is gone.
- **ConvictionStakingStorage added to the 052b deploy dependency graph** so the treasury-fee + active-sink rework deploys reliably from a clean Hub.

### Fixed — Random Sampling on updated Knowledge Assets (GH #842)

- **Updated KAs are now provable by Random Sampling** (PRs #842, #845; `packages/publisher/src/metadata.ts`, `packages/publisher/src/dkg-publisher.ts`, `packages/publisher/src/update-handler.ts`, `packages/agent/src/finalization-handler.ts`, `packages/random-sampling/test/ka-extractor.test.ts`, `packages/publisher/test/update-handler-gh842.test.ts`): every updated KA was permanently unprovable by Random Sampling pre-rc.12, producing a steady stream of `rs.tick.data-corrupted` on core nodes once any KA was updated. Root cause was a race in the daemon's local projection of the chain's ordered update log: two concurrent writers to the per-cgId materialisation partition (`publishFromSharedMemory`'s publish→per-cgId promotion and the inline update-promotion) had no version discipline, so a late publish-promotion could clobber an already-applied update with no guard. Three changes give the projection layer the same ordering guarantee the chain log already has: (1) **full label-graph restatement** on both update paths (`storeUpdatedQuads` and `UpdateHandler`) via the shared `restateLabelGraphForUpdate` helper — prior root entities' data is purged, `rootEntity` is repointed (rich provenance like `dkg:authoredBy` preserved), `merkleRoot` refreshed; (2) **a per-KA `dkg:materializedVersion` (`block:txIndex`) guard** stamped on the KC's `<ual>` in the meta graph each canonical writer touches (publisher promotion, update promotion, receiver `FinalizationHandler`) — every canonical writer now refuses to apply a state older than what's already materialised, so a late publish-promotion is a no-op; (3) **a deterministic-UAL fallback** in `UpdateHandler` (`did:dkg:<chainId>/<kasAddress>/<batchId>`, matching the publisher's own `resolveKaUal`) so a gossip receiver that hasn't yet materialised the `dkg:batchId` edge still promotes instead of silently skipping. Helpers live in `packages/publisher/src/metadata.ts`. Regression coverage drives the actual ordering (publish-promotion after update-promotion) rather than just final-state shape. Full root-cause analysis in [`gh842-rs-update-race-analysis.md`](docs/archive/internal/investigations/gh842-rs-update-race-analysis.md).

### Fixed — ERC-20 non-reverting `false` returns (PR #814)

- **Staking deposits + withdrawals + operator-fee finalisation now guard against ERC-20 implementations that return `false` instead of reverting** (`packages/evm-module/contracts/StakingV10.sol`, `packages/evm-module/contracts/ConvictionStakingStorage.sol`, `packages/evm-module/contracts/Staking.sol`): every `transferFrom` / `transfer` call site that previously checked only revert behaviour now asserts the bool return, so a misbehaving (or malicious) ERC-20 cannot silently strand TRAC mid-flow. The default v9TRAC token reverts, so this is defence in depth — but it closes the surface for any token that follows the early-OpenZeppelin "return false" pattern.

### Fixed — Update path token-amount floor + ACK digest alignment (PR #831, #833)

- **`update` and `extendKnowledgeAssetLifetime` now pay the marginal growth cost for `byteSize` updates** so the on-chain economic floor matches the publish path (`packages/evm-module/contracts/KnowledgeAssetsLifecycle.sol`).
- **Storage ACK digest binds the precomputed `newTokenAmount`** (`packages/chain/src/evm-adapter.ts`, `packages/publisher/src/storage-ack-handler.ts`) so ACK collectors can't be tricked into signing for a different fee than what the chain enforced. Includes epoch-boundary growth handling + mock parity exempts so the unit-tests stay deterministic.
- **Fail-fast KA / ask / Chronos reads** in the chain adapter so a transient RPC mismatch surfaces as an explicit error rather than silently using stale data on the update path.

### Fixed — Ethers `PollingEventSubscriber` CPU spin

- **Forced ethers' `PollingEventSubscriber` to stop the `FilterId` CPU spin** (`packages/chain/src/evm-adapter.ts`) that was producing 100 % single-core utilization on long-uptime daemons. The subscriber was tight-looping on a stale filter id; the adapter now invalidates and reinstalls the subscription. Companion to rc.11's `createFilterErrorSilencer` work (which masked the *log* spam but not the *CPU* spin).

### Fixed — Context Graph count queries, query scoping, SWM promote ownership

- **RC.12 Context Graph count queries fixed** (PR #844, `packages/cli/src/daemon/routes/context-graph.ts`, `packages/node-ui/src/components/ContextGraphOverview/*`): KA URN encoding follow-ups so per-CG KA counts are accurate end-to-end.
- **Query scoping fixes** (PRs #761, #764, #774, #776, #777, #779): structural sub-graph match, allowing same-CG `_meta` + `_shared_memory_meta` on explicit-IRI scoped queries, dropped unsafe dynamic sub-graph enumeration for wallet-scoped cgIds, gossip recipient dual-write parity, F1 mismatch regression coverage, relaxed over-strict SPARQL PREFIX validation. Net effect: `agent.query()` returns the right rows against curated sub-graphs and the workspace-scoped surface.
- **Durable SWM promote ownership enforcement** (PR #754): a promote-to-canonical that doesn't own its source SWM is now rejected.
- **SWM `prov:wasAttributedTo` binds to agent DID, not peer ID** (PR #756, #748): assertions in the shared sub-graph carry the canonical agent identifier so cross-node attribution stays stable across libp2p peer-id rotation.
- **`dkg:subGraphName` emitted from assertion-lifecycle writers** (PR #696, #770): publish receipts in sub-graph contexts now carry the sub-graph label, fixing UI / query routing for sub-graph publishes.

### Fixed — Misc

- **Receiver defensive `cg-id` lookup + RS backfill for pre-`cd68fa689` KCs** (PR #763): cores that received gossip before the chain `cgId` materialised in their meta graph were skipping the per-cgId promotion; lookups now plumb the on-chain id end to end (PR #cd68fa68 follow-up), and a one-shot backfill walks the historical KCs.
- **Greenfield ACK / profile / devnet fallout** (PR #820): bind ciphertext + `isImmutable` into V10 ACK digests, flexible `createProfile` caller for the rebased rc.12 baseline.
- **Hermes `API_SERVER_KEY` forwarded** (PR #794, #795, #799): Node UI chat survives Hermes v0.15.0's auth tightening.
- **`graph-viz` SPARQL protocol headers pin after caller headers** so callers can't accidentally override the `Accept` / `Content-Type` envelope.
- **`graph-viz` `_triples` normalised on ingress** (PR #692, #768): `removeTriples` now round-trips across bracket styles.
- **CLI strict-TS double-cast for doctor config overlay**; **`dkg doctor` `safe to delete releases/` advisory gated** (PR #750 follow-up); **store-wizard red-tests + sparql-http default** (PR #791 follow-up).
- **Validate context graph write targets** (PR #761): a published assertion can no longer name a CG it doesn't belong to.
- **Slither annotations** for the random-sampling contracts to mute the documented-safe findings in CI.

### Operations — Testnet contract redeploy required

- **Base Sepolia (chainId 84532)**: full V10.1 contract surface redeployed off the rc.12 commit. Hub at `0xC056e67Da4F51377Ad1B01f50F655fFdcCD809F6` and Token at `0x2A58BdD13176D85906D804cdbFFA0D9119282DC8` retain their addresses; every other contract address rotates. `chainResetMarker` bumped accordingly; first boot on rc.12 wipes per-node chain-derived state.
- **Operator action**: bump `@origintrail-official/dkg` to `10.0.0-rc.12`, restart the daemon, run `dkg doctor` to verify. Stakers with V10 conviction NFTs are unaffected (positions live on `ConvictionStakingStorage` keyed by `identityId`, which is preserved across the contract-address rotation since identities aren't redeployed).

## [10.0.0-rc.11] - 2026-05-26

### Added — Node release visible on the libp2p wire

- **`DKGNodeConfig.nodeVersion` → libp2p `nodeInfo.userAgent`** (`packages/core/src/types.ts`, `packages/core/src/node.ts`, `packages/agent/src/dkg-agent-types.ts`, `packages/agent/src/dkg-agent.ts`, `packages/cli/src/daemon/lifecycle.ts`, `packages/agent/test/dkg-agent-diagnostics.test.ts`): the daemon now sets `nodeInfo.userAgent` at `createLibp2p()` time to `dkg/<semver>` (read from the running CLI's `package.json`). libp2p's identify protocol ships that string in its `agentVersion` PB field, and every remote peer stores it under `Peer.metadata.AgentVersion`. Closes the version-on-the-wire gap that surfaced during the v10.0.0-rc.10 rollout: before this change `/api/peer-info` could tell operators *which* protocols a peer spoke but not *which DKG release* they were running, leaving "did the network pick up the upgrade?" answerable only by SSHing into each Core node. `getPeerDiagnostics()` now surfaces the decoded string as `peerStore.nodeVersion` (kept distinct from libp2p's `AgentVersion` wire name because in the DKG context "agent" already means `DKGAgent`). Pre-rc.11 peers fall through to libp2p's `js-libp2p/<version>` default — itself a useful "peer hasn't adopted the version-advertisement convention yet" signal. `peerStore.protocolVersion` (libp2p's `ProtocolVersion`, default `ipfs/0.1.0`) is exposed alongside under its libp2p name since it's truly libp2p's protocol version, unrelated to DKG. Lets a single Core node answer "what's every peer's DKG version?" by iterating `/api/agents` → `/api/peer-info?peerId=…` and reading `peerStore.nodeVersion`.

### Added — Operator override for auto-update install source

- **`autoUpdate.source: 'auto' | 'npm' | 'git'` config flag** (`packages/cli/src/config.ts`, `packages/cli/src/daemon/state.ts`, `packages/cli/src/daemon/lifecycle.ts`, `packages/cli/src/cli.ts`, `packages/cli/src/daemon.ts`, `packages/cli/test/resolve-standalone-install.test.ts`, `packages/cli/vitest.unit.config.ts`): operators can now pin which auto-update path the daemon uses by setting `autoUpdate.source: "npm"` (force npm-registry install into the blue/green slot via `performNpmUpdate`) or `"git"` (force git clone + `pnpm build` via `performUpdate`) in `~/.dkg/config.json`. Default is `"auto"` (omitted), which preserves today's behaviour of probing for a `.git` directory at the working tree root. The fix for Core nodes — beacon-01 is the canonical case — that were originally cloned but should now track npm releases: their `.git` directory was routing the auto-updater through the git-build path on every polling cycle, and during the v10.0.0-rc.10 rollout that path picked up a `main`-HEAD commit which then deadlocked the daemon (see the companion shutdown-timeout fix). Setting `source: "npm"` flips the next polling cycle to `npm install @origintrail-official/dkg@<version>` into the inactive blue/green slot — verified in `auto-update.ts:_performNpmUpdateInner` to use the same slot layout as the git path, so no filesystem prep is required to switch. New helper `resolveStandaloneInstall(source?)` in `daemon/state.ts` honours the override, seeds the shared `daemonState.standaloneCache` memo so every later caller (status route, `dkg update` CLI, MCP `dkg_status`) reads the same answer. Network-level default supported via `NetworkConfig.autoUpdate.source` for future testnet/mainnet defaults. Operators on a stuck Core node migrate by: stop daemon → add `"source": "npm"` under `autoUpdate` in config.json → restart. Rollback is removing the field. Recommended operator-template default flip (to `source: "npm"` for fresh installs) and the `dkg migrate-to-npm` CLI subcommand belong to a follow-up PR.

### Fixed — Daemon no longer hangs forever when graceful shutdown deadlocks

- **Hard shutdown timeout in `shutdown()`** (`packages/cli/src/daemon/shutdown.ts`, `packages/cli/src/daemon/lifecycle.ts`, `packages/cli/src/cli.ts`, `packages/cli/test/shutdown-timeout.test.ts`, `packages/cli/test/foreground-supervisor.test.ts`): the daemon's graceful-shutdown closure (SIGINT, SIGTERM, and the auto-update-triggered restart at `lifecycle.ts:1113`) is now wrapped in a 15s wall-clock deadline via the new `raceShutdownWithTimeout` helper. If any cleanup `await` (most often `agent.stop()` waiting on in-flight libp2p reads — the deadlock pattern observed on beacon-01 during a mid-deploy upgrade that left it a zombie until `kill -9`) exceeds the deadline, the process logs `[shutdown-timeout]` once and force-exits with the original exit code plus a `SHUTDOWN_FORCED_OFFSET = 100` (so `shutdown(0)` → exit 100, `shutdown(DAEMON_EXIT_CODE_RESTART=75)` → exit 175). Both supervisors in `cli.ts` (background `runDaemonSupervisor` + interactive `runForegroundSupervisor`) call `decodeForcedExitCode()` to strip the offset, so a forced restart still triggers respawn and a forced final exit still terminates the supervisor — operator intent is preserved through the deadlock. Forced exits are surfaced with a `[supervisor] previous worker forced-exited` console warning so the signal is grep-able alongside the worker's `[shutdown-timeout]` log line, and the [100, 199] exit-code band gives Datadog/Prometheus a clean target for a "daemon couldn't shut down gracefully" alert. Safety net only — the root-cause fix (plumbing an `AbortSignal` through `DKGNode.stop()` to long-await sites) is the next PR in the core-stability workstream; this lands first to stop the network-wide bleed.

### Added — Core-stability hardening (PR-6: AbortSignal plumbing through DKGNode.stop())

- **`DKGNode.stopSignal` + `composeAbortSignals` + `readAllWithSignal`** (`packages/core/src/node.ts`, `packages/core/src/protocol-router.ts`, `packages/core/test/protocol-router-abort.test.ts`): `DKGNode` now owns a per-start-cycle `AbortController`; `stop()` aborts it as its **first** action (before `libp2p.stop()`), so any in-flight stream read can bail out immediately rather than wedge on a silent peer / dead relay. `ProtocolRouter.send` now reads `this.node.stopSignal` and composes it with the per-attempt deadline signal via `composeAbortSignals` (`AbortSignal.any` when available, manual composer fallback) before passing it to a new `readAllWithSignal(stream, max, signal)` wrapper around the existing `readAll`. The wrapper races the for-await loop against the abort signal — when it fires, the underlying stream is `.abort()`-ed which makes the iterator throw on its next `.next()` call, propagating the abort error out of the for-await naturally. This is the graceful counterpart to PR-1's hard-timeout safety net (#655): PR-1 force-exits at 30s; PR-6 lets the routine shutdown path drain in milliseconds instead. Scope-limited: this PR plumbs the signal through the one known sync-read deadlock site (the `await readAll(stream, this.maxReadBytes)` at `protocol-router.ts:747` that was wedging beacon-01 in the rc.10 investigation); broader long-await sites can opt in by composing `node.stopSignal` the same way. 13 unit tests (`test/protocol-router-abort.test.ts`): pre-aborted signal, abort-during-read (the beacon-01 repro using a `hangingStream` helper), abort-after-completion, no-signal passthrough, stream.abort() side-effect, listener-cleanup on success + on abort, `composeAbortSignals` truth table (undefined ×2, lone signal, either-fires-composed-fires, pre-aborted inputs).

### Added — Core-stability hardening (PR-8: chain provider filter log-spam silencer)

- **`createFilterErrorSilencer` + provider.on('error') wire-up** (`packages/chain/src/filter-error-silencer.ts`, `packages/chain/src/evm-adapter.ts`, `packages/chain/test/filter-error-silencer.test.ts`, `packages/chain/vitest.unit.config.ts`): silences the `eth_getFilterChanges` "filter not found" log spam from long-lived ethers `JsonRpcProvider` polling — the symptom that produced **134 MB of `daemon.log` in 24 hours** on beacon-01 during the rc.10 deadlock investigation and masked the actual shutdown-deadlock signal. The classifier (`isFilterNotFoundError`) matches on EITHER the canonical `"filter not found"` substring OR the RPC error code (`-32602` with a filter-mentioning message), so it catches the ethers-wrapped and ethers-unwrapped shapes both. The silencer is stateful — dedup-logs filter errors at most once per 5-minute window (configurable) with a "(N similar errors suppressed in the previous window)" suffix so the suppression itself is auditable. Non-filter provider errors fall through to the default `console.warn` path so they remain visible — this PR is log-spam suppression, NOT recovery. The Hub TTL-refresh fallback in `evm-adapter.ts:startHubRotationListener` already keeps the contract-address pair fresh while filters are silently failing, so the application-correctness side is already covered. Full `RecoverableEventProvider` filter-recreation logic is deferred pending a live RPC repro the planning spike couldn't reproduce locally. New `packages/chain/vitest.unit.config.ts` mirrors the cli pattern from rc.10 PR-2 (#659) — skips the Hardhat globalSetup so this pure-logic test runs in 3s instead of timing out against the 120s hardhat boot. 15 unit tests (`test/filter-error-silencer.test.ts`): classifier truth table (plain message / ethers-wrapped / direct err.code / unrelated -32602 / other provider errors / non-Error inputs) + silencer behaviour (first-emit-immediate / suppress-within-window / re-emit-after-window-with-count / no-suffix-when-zero-suppressed / 5min default window / resetForTest / non-filter passthrough doesn't bump counters) + production wiring sanity.

### Added — `dkg migrate-to-npm`

- **`dkg migrate-to-npm` CLI subcommand + operator runbook** (PR-7, `packages/cli/src/migrate-to-npm.ts`, `packages/cli/src/cli.ts`, `packages/cli/test/migrate-to-npm.test.ts`, `packages/cli/vitest.unit.config.ts`, `docs/operator/MIGRATE_TO_NPM.md`, `docs/RELEASE.md`): operator-facing one-shot conversion from a git-checkout install (`~/dkg-v9/` with `.git`, `packages/`, `package.json`, etc.) to the npm-pinned auto-update path. **Correction vs the planning doc**: the original plan said `.git` was the marker that flips `isStandaloneInstall()` — it's not. `findPackageRepoDir` (in `packages/core/src/blue-green.ts`) walks for the marker pair `package.json + packages/` together; the load-bearing rename is therefore **`package.json`**, not `.git`. The script still renames `.git` as a cosmetic-only step (eliminates the "operator sees `.git`, runs `git pull`" confusion that was the original incident driver) but tags it `[cosmetic]` in dry-run output to make the distinction visible. Also writes `autoUpdate.source = "npm"` into `~/.dkg/config.json` as forward-compat with PR-2 (#659): silently ignored until that lands, then becomes the explicit pin. Dry-run by default (no flags), `--apply` to mutate, `--force` to bypass the daemon-alive blocker. **State-orphan blocker is hard-refusal with NO `--force` override**: if `dkgDir()` currently resolves to `~/.dkg-dev` (the monorepo-state branch in `resolveDkgConfigHome`), post-migration the walker returns null and the CLI silently reads from `~/.dkg` instead — a fresh-install-shaped catastrophe. The script detects this and refuses with the exact `mv ~/.dkg-dev ~/.dkg` or `DKG_HOME=~/.dkg-dev` remediation. **Does NOT touch**: `packages/`, `node_modules/`, `pnpm-lock.yaml` (current `dkg` PATH symlink depends on them; runbook documents the `npm install -g` follow-up after a soak period). 19 unit tests: load-bearing vs cosmetic split, alreadyMigrated short-circuit (npm/undefined + still-git contrast), config-write skip-when-already-npm, alive-check with/without `--force` (blocker ↔ warning downgrade), orphan-blocker hard-refusal, applyPlan refuses when blockers present, real-fixture happy-path (renames + config-write end-to-end), existing config preservation under dotted-key patch, idempotent re-run. Runbook covers: why migrate, pre-checks, step-by-step + verification + rollback, orphan handling, `--force` bypass, optional soak-then-cleanup path, `logrotate.d` snippet for the beacon-01 134MB/24h log-spam issue (with `copytruncate` rationale).

### Added — Core-stability hardening (PR-5: AutoNAT boot self-probe)

- **AutoNAT-driven NAT-status watcher for core nodes** (`packages/cli/src/daemon/nat-status.ts`, `packages/cli/src/daemon/lifecycle.ts`, `packages/cli/test/nat-status.test.ts`): subscribes to libp2p's `self:peer:update` eventbus after `agent.start()` for `nodeRole=core` and updates a module-level NAT-status cache (`'public' | 'private' | 'unknown'`) that PR-4's `/api/status` `relay` block reads. The classifier (`classifyAddressesForNat`) is a pure function over multiaddr strings that treats DNS-form / public-IPv4 / public-IPv6 addresses as `'public'` and rejects RFC1918, CGNAT (100.64/10 — the Tailscale range that caused the beacon-01 silent miscategorization), loopback, link-local, IPv6 ULA, and circuit-relay-only as `'private'`. A 60s soft-timeout reclassifies once when no AutoNAT event has fired, so nodes behind a closed firewall surface a `'private'` status block instead of indefinite `'unknown'`. Observability-only here — PR-3 (#661) owns the refuse-to-boot gate via `core.allowDegradedRelay`; this PR's classifier and that PR's gate share the same address-set view, so when both merge they classify consistently without coupling at the file level (no shared `daemonState` slot writes, no merge conflict). The watcher returns a `stop()` handle that lifecycle's shutdown closure calls to avoid leaking listeners across supervisor respawns. 29 unit tests (`test/nat-status.test.ts`): table-driven classifier coverage (TEST-NET-3 documentation range, real-world public IPv4, RFC1918 192/10/172, CGNAT 100.64, link-local, IPv6 loopback/link-local/ULA/public, DNS form, circuit-relay-only, beacon-01 Tailscale repro) + transition-only callback semantics + soft-timeout firing exactly once + stop() listener removal + module-cache `getNatStatus()` accessor.

### Added — Core relay capability sanity check (boot-time)

- **`[CORE-PREREQ]` boot-time relay capability check** (`packages/cli/src/daemon/core-prereq-check.ts` (new), `packages/cli/src/daemon/lifecycle.ts`, `packages/cli/src/daemon.ts`, `packages/cli/src/config.ts`, `packages/cli/test/core-prereq-check.test.ts` (new, 40 cases), `packages/cli/vitest.unit.config.ts`): the daemon now classifies its actually-bound multiaddrs after `agent.start()` and surfaces a structured `[CORE-PREREQ]` log line if a `nodeRole: "core"` node looks degraded — i.e. all bound listenAddresses are non-routable (loopback / RFC1918 / CGNAT / IPv6 ULA / link-local) and no `announceAddresses` entry classifies as public. **beacon-01** was the canonical Tailscale-only case during the v10.0.0-rc.10 incident (bound only to `/ip4/100.64.0.10/tcp/4001`, CGNAT — could not have served traffic regardless of slot state). Wildcard listenAddresses (`/ip4/0.0.0.0` / `/ip6/::`) classify as the best class across `os.networkInterfaces()` so dual-homed hosts are correctly recognised as public. New config field `core.allowDegradedRelay?: boolean` gates the behaviour: `true` (default) is warn-only — backwards-compatible, no behaviour change for any operator on this PR; `false` is opt-in refuse-to-boot via `shutdown(1)`. Pure-logic classifier module (`checkCoreRelayPrereqs(opts)`) takes no I/O dependency, allowing 24 deterministic unit tests (per-class smoke tests for all 11 classes incl. multicast, wildcard-delegation matrix, 7 canonical cases from the plan including the beacon-01 reproduction + 5 safety cases for edge-node skip / empty listenAddresses / mixed-class reason summarisation / announceAddresses rescue / missing-rescue hint). Test added to `vitest.unit.config.ts` for fast `pnpm test:unit` runs (~2s vs ~2min via the default hardhat-bootstrapping config).

### Added — Relay metrics in `/api/status`

- **`relay` block in `/api/status` response** (`packages/cli/src/daemon/relay-status-block.ts` (new), `packages/cli/src/daemon/routes/status.ts`, `packages/cli/src/daemon.ts`, `packages/cli/src/daemon/state.ts`, `packages/cli/test/relay-status-block.test.ts` (new, 10 cases), `packages/cli/vitest.unit.config.ts`): `/api/status` responses now include a uniform `relay` block on every node — edge and core — so monitoring (Datadog, Prometheus, dashboards, ad-hoc curl) parses one schema rather than switching on `nodeRole`. Block surfaces `isCore`, `reservationsHeld` / `reservationCapacity` (Core saturation alert: `reservationsHeld === reservationCapacity`), `activeCircuits`, `bytesIn` / `bytesOut` (stringified BigInt — preserves precision past `Number.MAX_SAFE_INTEGER` for long-uptime Cores; `JSON.stringify` would otherwise throw), `natStatus` (`'public' | 'private' | 'unknown'` — defaults to `'unknown'` today, populated by a planned AutoNAT-driven boot self-probe via new `daemonState.natStatus` rendezvous slot), `listenAddresses` (post-wildcard-expansion via `agent.multiaddrs`), `announcedAddresses` (operator-configured). Edge nodes get the same keys with role-irrelevant fields as `null` (the one exception: `reservationsHeld: 0` rather than `null` — zero is "no held reservations", null would be "field not applicable" and is semantically wrong for edges). Logic extracted to pure `buildRelayStatusBlock(opts)` helper for fast unit-test coverage (10 cases incl. edge baseline, core full population, boot-race window where `isCore: true` but `relayStats: null`, BigInt round-trip past 2^53, small-value stringification uniformity, `natStatus` pass-through matrix, key-set parity between edge and core).

### Added — Supervisor positive-liveness probe

- **Supervisor positive-liveness probe** (PR-9, `packages/cli/src/daemon/supervisor-liveness.ts`, `packages/cli/src/daemon.ts`, `packages/cli/src/cli.ts`, `packages/cli/test/supervisor-liveness.test.ts`, `packages/cli/vitest.unit.config.ts`): the `dkg start` supervisor loops (`runDaemonSupervisor`, `runForegroundSupervisor`) now run a periodic TCP-connect probe against the worker's API port. After `LIVENESS_CONSECUTIVE_FAILURES_TO_KILL = 5` consecutive unresponsive ticks (~2.5 min at the default `LIVENESS_PROBE_INTERVAL_MS = 30s` tick / `LIVENESS_PROBE_TIMEOUT_MS = 5s` per-probe budget), the supervisor `SIGKILL`s the worker so the existing exit-watcher / respawn path takes over. PR-1 (#655) catches the specific "deadlocked-shutdown" shape via a hard timeout in the shutdown handler; this PR catches the **generic zombie shape** (HTTP listener dead while the process remains alive), defense-in-depth. The probe is a plain TCP connect rather than HTTP so it sidesteps the supervisor needing to load auth tokens, parse responses, or special-case 404/405 from any non-`/health` path. Self-throttling: a slow in-flight probe blocks the next tick instead of stacking, so a CPU-bound worker doesn't generate a probe storm. The watcher waits up to 10s for the worker to write `~/.dkg/api.port`; headless workers (benchmarks, tests) that never bind a listener are silently skipped instead of false-positive-killed. Gated by `DKG_SUPERVISOR_LIVENESS_PROBE` (default on; set to `off`/`0`/`false` to disable; unknown values fail safe to enable). 24 unit tests cover the env-gate truth table (15 cases via `it.each`), threshold tripping, counter reset on success, post-fire counter reset (preventing kill-respawn loops during slow respawn), `stop()` halting probes, no-pile-up under slow probes, healthy-probe quiet, and real `node:net` socket round-trips for `probeWorkerAlive` (listener-accepts → `true`, closed-port → `false`, TEST-NET-1 hang → timeout `false`).

---

## [10.0.0-rc.10] - 2026-05-25

**Testnet contract redeploy required** — `chainResetMarker` bumped to `v10-rc10-rfc38-mainnet-ready-2026-05-25`; first boot on rc.10 wipes per-node chain-derived state for any operator still on the rc.8/rc.9 marker. Hub at `0xC056e67Da4F51377Ad1B01f50F655fFdcCD809F6` and Token at `0x2A58BdD13176D85906D804cdbFFA0D9119282DC8` retain their addresses; every other contract in `deploy/active/` was redeployed and re-registered against the V10 Hub. `DKGStakingConvictionNFT.finalizeMigrationBatch(497)` was executed by the Hub owner post-deploy to seal `ConvictionStakingStorage.v10LaunchEpoch = 497` — the canonical retroactive-rewards cutoff for the rc.10 testnet (tx `0xc72d84cbc01a35f010012a19bc7a10301dfe8a641bfffc0bb3f8ea45d1cbf7eb`). New addresses are committed in `packages/evm-module/deployments/base_sepolia_v10_contracts.json`; agents discover them via `Hub.getContractAddress(...)` at runtime.

**OT-RFC-38 Phase A — Edge curator can publish curated CGs to Verifiable Memory; members verify post-decrypt; outsiders verify via attestation tokens.** Builds on the SPEC_CG_MEMORY_MODEL surface below by closing the curated-CG publish path end-to-end. Edge curators (no on-chain `identityId`) now create curated CGs, share private SWM with named members, publish to VM with `attributionId=0` (no-attribution mode the V10 contract already supports), and ship every member-attested verification artifact a downstream verifier needs. RFC: [`docs/specs/SPEC_CG_HOSTING_MEMBERSHIP.md`](./docs/specs/SPEC_CG_HOSTING_MEMBERSHIP.md) §1.1 and §7.1.1.

### Added — OT-RFC-38 Phase A

- **LU-5: curated payload AEAD wrap + identity-less publish + UI honesty** (`packages/core/src/proto/publish-intent.ts`, `packages/core/src/crypto/v10-publish-payload.ts`, `packages/publisher/src/storage-ack-handler.ts`, `packages/publisher/src/ack-collector.ts`, `packages/publisher/src/dkg-publisher.ts`, `packages/agent/src/dkg-agent.ts`, `packages/cli/src/publisher-runner.ts`, `packages/node-ui/src/ui/views/MemoryLayerView.tsx`, `packages/node-ui/src/ui/views/project/components.tsx`): adds `isEncryptedPayload` (field 14) to `PublishIntent` so cores can ACK curated payloads they cannot decrypt — they verify `chunkDigest` + `byteSize` against the persisted ciphertext, never N-Quad-parse. New `v10-publish-payload.ts` is an AES-256-GCM AEAD helper keyed off the CG chain key (HKDF). Publisher's `storage-ack-handler` branches on `isEncryptedPayload` to persist opaque ciphertext under `(contextGraphId, batchId)` and signs the existing V10 digest verbatim (no contract change). `DKGAgent._resolveEncryptInlinePayload` wires the encryption hook on the agent side for curated CGs. **Critical fix**: dropped the `publisherNodeIdentityId > 0n` gate from `DKGPublisher` — edge agents now reach the on-chain publish path in no-attribution mode (`attributionId=0n`), where the V10 contract accepts the publish as an authority delegation against the curator's wallet signature. UI surfaces the result honestly: green "Published to Verifiable Memory" with full `txHash` + block number only when the daemon reports `status === 'confirmed'` AND a `txHash` is present, red "NOT published to Verifiable Memory" with the on-chain failure reason otherwise. This closes the §1.1 bug surfaced in the RFC.
- **LU-7: SWMCatchupRequest endpoint** (`packages/cli/src/daemon/routes/memory.ts` `POST /api/shared-memory/catchup`): the daemon route lifts the existing per-peer sync substrate (`PROTOCOL_SYNC`) into a caller-initiated catchup primitive. Body `{ contextGraphId, peerId?, includeDurable?, perPeerBudgetMs? }`. Public CGs (`accessPolicy=0`) accept anonymous catchup; curated CGs (`accessPolicy=1`) run the responder's existing `authorizePrivateSyncRequest` against the requester's signed envelope (member → allowed; outsider → denied). When `peerId` is omitted the route fans out to every connected peer in parallel, bounded by `perPeerBudgetMs`. Returns per-peer triple-insertion counts so callers can tell who served the request.
- **LU-8: member post-decrypt root recompute + BatchRejected gossip** (`packages/agent/src/swm/verify-batch.ts`, `packages/cli/src/daemon/routes/memory.ts` `POST /api/shared-memory/{verify-batch,report-batch-rejection}`, `packages/agent/test/verify-batch.test.ts`): pure recompute helper hashes the member's decrypted plaintext quads using V10's `computeFlatKCRootV10` + `computeFlatKCMerkleLeafCountV10` and compares against the on-chain anchor. Mismatch returns `{ ok: false, reason: 'root-mismatch', actualRoot, expectedRoot, leafCount }`. The `verify-batch` daemon route requires callers to POST `{ contextGraphId, expectedMerkleRoot, quads, privateRoots? }`. `quads` is **required** (HTTP 400 on omission); the daemon cannot safely reconstruct a single batch from the local SWM / data graph because that graph can contain triples from other batches in the same context graph, so the verifier API stays caller-supplied-plaintext only. The `report-batch-rejection` route ships a structured `BatchRejection` record through SWM gossip via `agent.share()` so other members can sanity-check and refetch from a different host.
- **LU-9: member-attestation token mint + outsider verification** (`packages/agent/src/swm/member-attestation.ts`, `packages/cli/src/daemon/routes/memory.ts` `POST /api/attestation/{mint,verify}`, `packages/agent/test/member-attestation.test.ts`): a member signs an envelope binding `(chainId, kavAddress, contextGraphId, batchId, merkleRoot, plaintextLeafHash, attesterAddress, attestedAt)` with `keccak256(abi.encodePacked(...))` + EIP-191 secp256k1 (matches V10 chain-side signature layout — outsiders can hand-verify against `ContextGraphStorage`). The daemon `mint` route signs via the node's chain adapter; the `verify` route runs four checks: signature recovery, signer-matches-attester, optional `candidateLeaf` rehash against `plaintextLeafHash`, optional async `membershipResolver` chain hook for "was this attester a CG member at `attestedAt`". Returns structured `{ ok, recoveredSigner, signerMatchesAttester, leafCheck, membership, reason? }` so consumers can decide based on which checks passed.
- **`enumerate-cg-hosts` helper** (`packages/agent/src/swm/enumerate-cg-hosts.ts`, `packages/agent/test/enumerate-cg-hosts.test.ts`): library helper distinct from `enumerate-cg-members`. Returns the dialable peer set the LU-7 catchup primitive will try in turn (Phase A: all connected peers minus self; Phase B will refine to a sharding-table-eligible subset once shard count > 1).
- **Devnet integration tests** (`scripts/devnet-test-rfc38-*.sh`): 11 standalone end-to-end scenarios, all driven through the daemon HTTP API. `devnet-test-rfc38-all.sh` runs the full suite. Covers LU-5 (curated + public), LU-7, LU-8, LU-9, LU-10 (public-CG regression sweep), `e2e` (LU-5→LU-7→LU-8→LU-9 composed), `cross-cg` isolation (member of CG-A cannot decrypt CG-B), `multi-member` (3 distinct member wallets cross-verify the same batch + cross-verify each other's attestations), `scale` (50 triples / 25 KAs single batch), `late-joiner` (member-from-curator + member-from-member-with-curator-offline + the documented LU-6 cores-only gap as a passing fail-soft assertion). Re-runnable; every CG id is timestamp-suffixed.
- **`./scripts/devnet.sh restart-node N`** + UI proxy `DEVNET_UI_NODE` env (`scripts/devnet.sh`, `packages/node-ui/vite.config.ts`): operator surfaces for restarting one node without wiping state, and pointing the Vite dev-server proxy at any devnet node (not hardcoded to node 1). Lets the user test the edge-publish path from `http://localhost:5173/ui/` against node 5 instead of needing custom curl.

### Added — OT-RFC-38 Phase B (cores auto-host curated CGs)

- **LU-6 substrate hosting on cores — four-path discovery model** (`packages/agent/src/dkg-agent.ts` `1737-1803` chain-event auto-subscribe + `1810-1838` discovery beacon + `9347-9376` periodic reconciler, `packages/cli/src/daemon/routes/memory.ts` `960-977` operator-driven enrolment): cores now subscribe to a curated CG's encrypted SWM gossip topic without any per-CG operator action in the common case. Four discovery paths feed into the same `reconcileSwmHostModeSubscription` per-CG idempotency funnel: (1) the chain-event poller's `ContextGraphCreated` handler subscribes any sharding-table core with `swmHostMode` enabled the moment the curator commits a `nameHash`; (2) cores with host mode enabled subscribe to the global discovery topic and pick up curator-driven beacon re-announces (`BEACON_REANNOUNCE_INTERVAL_MS`-cadenced) for pre-registration / off-chain-only CGs the chain event never sees; (3) the `hostModeReconcilerTimer` periodic sweep (default 30s, idempotent) heals any event the first two paths missed across restarts / chain re-orgs; (4) `POST /api/shared-memory/host-mode/subscribe` lets an operator manually enroll a specific core for a specific CG when the first three paths don't apply (off-chain CGs, coverage gaps during rc.10 rollout). The SCENARIO D `devnet-test-rfc38-late-joiner.sh` path is the end-to-end happy case: a member that missed live gossip while offline catches up purely from cores that subscribed via paths 1+3, decrypts with the local AEAD chain key, and applies. The `SwmSenderKey` two-layer Sender Keys construction in `packages/core/src/crypto/swm-sender-key.ts` is wired to the workspace-gossip topic via the host-mode handler, with TTL + byte-cap staging policies enforced in the host-mode store. Operator playbook for path 4 ships in `docs/runbooks/RUNBOOK_HOST_MODE_MANUAL_SUBSCRIBE.md`.

### Deferred (Phase B sub-task, tracked for follow-up)

- **Sharding-table-aware host-mode selection**: today every sharding-table core that hears a chain event / beacon for a curated CG hosts every such CG. This is correct and cheap while `shards === 1` (the rc.10 testnet posture); once `shards > 1` it becomes a routing problem — only the cores whose sharding-table slot covers a CG's anchor should pick it up. The selection hook lives at the `reconcileSwmHostModeSubscription` entrypoint; the routing predicate is the remaining work.
- **Cross-core ciphertext replay**: a fresh sharding-table core that joins after a curator has already gossipped N opaque envelopes can only host the envelopes it sees from now forward — there is no core-to-core catchup of the historical ciphertext stream. Late-joining members served by such a core will miss the pre-join history unless another current member is also online. Path forward: extend the existing per-peer sync substrate (`PROTOCOL_SYNC`) with an opaque-ciphertext replay verb that's authorized by sharding-table membership rather than CG-allowlist membership, so cores can serve other cores without holding chain keys.

---

**Context Graph memory model — edge agents can create curated CGs**: the on-chain Context Graph surface no longer accepts per-CG hosting committees or per-CG ACK quorums; hosting and ACK quorum are network-level concerns (sharding table + `parametersStorage.minimumRequiredSignatures()`). This unblocks edge-node agents who have no on-chain `identityId` from registering invite-only / curators-only CGs — previously the agent SDK threw at register time when `ensureIdentity()` returned `0n`. RFC: [`docs/specs/SPEC_CG_MEMORY_MODEL.md`](./docs/specs/SPEC_CG_MEMORY_MODEL.md). Wire-format break end-to-end (contracts + ABIs + SDK + daemon + CLI + MCP + UI all rev together); no compatibility shim — every package upgrades in lockstep.

### Fixed — Private graph SPARQL filterability (#633)

- **Revert IRI half of `PrivateContentStore.encryptLiteral`** (`packages/storage/src/private-store.ts`, `packages/cli/test/repro-issue-633.test.ts`): the IRI-half of the AES-GCM seal introduced in #379 (commit `de341d88`, a PR #229 round-6 escalation driven by the `github-advanced-security` bot) is rolled back so IRI-position object terms in `_private` graphs land on disk as plaintext again. SPARQL filterability is restored for `eventType`, `bizStep`, `bizLocation`, `readPoint`, `disposition` — the headline EPCIS read-path regression in #633 is no longer reproducible for those filters. The literal half of the seal stays in place (it addresses the original ST-2 audit finding "private literal values must not land on disk in plaintext"), so `epc`, `action`, `eventTime`-range filters still bind ciphertext at the SPARQL layer and need a blind-index or in-app post-decrypt pass to fully close #633 — tracked as a follow-up. Retroactive private data sealed under the IRI-half between 2026-05-05 and this commit remains readable via the safe API (`PrivateContentStore.getPrivateTriples`); the existing `decryptLiteral` key chain still strips the `I|` envelope tag for legacy reads. `getPrivateTriples` additionally normalises bare-IRI bindings back to N-Triples form (`<iri>`) so the `Quad.object` contract stays stable for downstream consumers like `publisher/src/access-handler.ts` that interpolate the value verbatim into an N-Quads string. Regression captured by 5 fresh assertions in `packages/cli/test/repro-issue-633.test.ts`.

### Changed — Context Graph memory model

- **LU-1: contracts + chain adapter** (`packages/evm-module/contracts/ContextGraphs.sol`, `packages/evm-module/contracts/storage/ContextGraphStorage.sol`, `packages/evm-module/contracts/libraries/KnowledgeAssetsLib.sol`, `packages/evm-module/abi/`, `packages/chain/src/chain-adapter.ts`, `packages/chain/src/evm-adapter.ts`, `packages/chain/src/mock-adapter.ts`): removed `hostingNodes` argument, per-CG `requiredSignatures` argument, `setHostingNodes` / `updateQuorum` setters, `getContextGraphRequiredSignatures` / `getHostingNodes` / `isHostingNode` getters, `HostingNodesSet` / `QuorumUpdated` events, `MAX_HOSTING_NODES` constant, the matching field on the `ContextGraph` struct (struct repacked tight to 2 slots), and the corresponding fields on `ContextGraphCreated` + `getContextGraph` return tuple. TypeScript `ChainAdapter.createOnChainContextGraph` lost `participantIdentityIds: bigint[]` and `requiredSignatures: number`; `getContextGraphParticipants` deleted. ABIs regenerated and re-pinned in `packages/chain/test/abi-pinning.test.ts`.
- **LU-2: agent SDK + daemon + CLI + verify rewire** (`packages/agent/src/dkg-agent.ts`, `packages/agent/src/dkg-agent-types.ts`, `packages/cli/src/daemon/routes/context-graph.ts`, `packages/cli/src/cli.ts`, `packages/cli/src/api-client.ts`, `packages/publisher/src/verify-collector.ts`): `DKGAgent.createContextGraph` no longer auto-adds the creator's `identityId` to `_meta`; `DKGAgent.registerContextGraph` no longer falls back to `ensureIdentity()` and no longer forwards dead fields to the chain adapter (the change that unblocks edge agents). `DKGAgent.verify()` quorum reads from `chain.getMinimumRequiredSignatures()`. Daemon `POST /api/context-graph/create` strips `participantIdentityIds` / `requiredSignatures` from request bodies with a one-line deprecation warn for older clients. `dkg context-graph create` lost `--participant-identity-id` / `--required-signatures` flags. `VerifyCollector` takes `requiredSignatures` as optional and falls back to the system minimum.
- **LU-3: MCP + UI dials in AI-dev language** (`packages/mcp-dkg/src/tools/setup.ts`, `packages/mcp-dkg/src/client.ts`, `packages/node-ui/src/ui/components/Modals/CreateProjectModal.tsx`, `packages/node-ui/src/ui/api.ts`): the MCP tool `dkg_context_graph_create` gained `sharing: 'open' | 'invite-only'` (default `invite-only`, maps to `accessPolicy` `0` / `1`) and `contribution: 'open' | 'curators-only'` (default `curators-only`, maps to `publishPolicy` `1` / `0`). `CreateProjectModal` promoted the Contribution radio out of "coming soon" and renamed UI labels: "Access" → "Sharing", "Publish Policy" → "Contribution". Defaults match the MCP tool — both dials lock down by default. The on-chain wire format is unchanged.
- **LU-4: docs** (`docs/specs/SPEC_CG_MEMORY_MODEL.md`, this CHANGELOG, `docs/specs/SPEC_V10_IDENTITY_AND_ACCESS.md` cross-link): the RFC is now marked `IMPLEMENTED (v1.0)`; legacy "edge-owned CG" terminology retired (the pattern is now the only pattern). §4.0 adds a sequence diagram covering the create + publish flow.

### Added — Testnet recovery + WM persistence

- **`Profile.recreateProfile` for testnet recovery (#574)** (`packages/evm-module/contracts/Profile.sol`, `packages/evm-module/abi/Profile.json`, `packages/evm-module/contracts/storage/ProfileStorage.sol`, `docs/adr/`): an admin-only path that resolves a node's `identityId` from its operational wallet and re-registers a Profile that was orphaned by a redeploy or storage wipe. Recomputes the Ask active set on recovery and asserts that the recovered V10 stake matches the on-chain commitment. Sharding-consistency guard prevents recreate from minting a duplicate node entry if the canonical name hash already resolves to a different node. Documented in a new ADR; covered by `recreateProfile` revert-path tests + an integration test that proves state preservation across recreate.
- **WM persistence durability across daemon restarts (#640)** (`packages/storage/src/`, `packages/agent/src/`, `scripts/graphify-import-repro/`): the in-memory Shared Working Memory backing store now drains in-flight flushes before close, propagates `flushNow` errors instead of swallowing them, and persists durably across restarts so a Ctrl+C / SIGTERM doesn't lose the last few seconds of writes. New repro harness ships under `scripts/graphify-import-repro/` with a `--spawn` mode that rejects pre-existing daemons and a `--no-spawn` mode that asserts the inverse, plus matrix tests covering kill / restart combinations. Closes the "newly imported triples vanish after restart" regression reported on the graphify import path.

### Fixed — RFC-38 integration devnet-sweep triage (#647)

- **T2: defer curated CG random sampling to RFC-39 Phase B** (`packages/evm-module/contracts/RandomSampling.sol`, `packages/evm-module/test/unit/RandomSampling-curated.test.ts`, `packages/evm-module/test/unit/RandomSampling.test.ts`): the PR #630 picker change wired the contract to draw against `getCiphertextChunkCount` for curated CGs, but the off-chain prover at `packages/random-sampling/src/prover.ts` still extracts plaintext leaves via `getMerkleLeafCount`. Devnet sweep confirmed every curated draw produced `V10ProofLeafCountMismatchError` and core nodes published zero proofs. Filtered curated CGs at `_isCGEligible` (returns `false` if `contextGraphStorage.getIsCurated(contextGraphId)` is true) instead of unwinding the picker — the curated branches in `_pickWeightedChallenge` steps 2/3 are retained verbatim so the re-enable is a one-line revert here plus the test unskip, contingent on the prover ciphertext path landing in RFC-39 Phase B. Curated-CG picker test moved to `.skip` with a pointer to where the unskip will happen.
- **T6: skip post-publish `dkg:trustLevel` stamps in KA leaf extraction** (`packages/random-sampling/src/kc-extractor.ts`, `packages/random-sampling/test/kc-extractor.test.ts`): the daemon stamps `dkg:trustLevel` (and the legacy `legacy:trustLevel`) onto KCs after publish to mark verification status. The off-chain prover's leaf extractor was hashing these post-publish triples into the proof leaves while the on-chain anchor was set at publish time and never saw them — causing leaf-count mismatch and `V10ProofLeafCountMismatchError` on every public-CG proof attempt. The extractor now filters both predicates via a `POST_PUBLISH_PREDICATES_TO_SKIP` set. Regression test pinned.
- **T8: devnet publish + cli-invite scripts hardened** (`scripts/devnet-test-publish.sh`, `scripts/devnet-test-cli-invite.sh`, `scripts/_devnet-full-sweep.sh`): `devnet-test-publish.sh` rewritten to use the daemon's `dkg context-graph create` + `dkg context-graph register` CLI (was: hand-rolled HTTP calls with stale request shape). `devnet-test-cli-invite.sh` swapped hardcoded addresses for dynamic discovery, case-insensitive grep on member-status replies, timestamp-suffixed CG slugs for idempotency, corrected the API flow to `sign-join` then `request-join`, and raised polling timeouts. New `_devnet-full-sweep.sh` harness composes the whole suite and is the single command operators should run pre-release to verify a devnet cluster.
- **prover: expanded `rs.tick.data-corrupted` diagnostics** (`packages/random-sampling/src/prover.ts`): on leaf-count mismatch the log now carries `expectedLeafCount`, `actualLeafCount`, `merkleRoot`, `ciphertextRoot`, and the offending KA id — enough signal to triage the next regression without re-running the sweep with `DEBUG=*`.

## [10.0.0-rc.9] - 2026-05-17

**Universal Messenger substrate**: every short peer-to-peer DKG protocol (chat, skill request, query-remote, swm-sender-key, private-access, join-request, storage-ack, verify-proposal) now routes through a single reliability layer with at-least-once delivery, receiver-side dedup keyed by `messageId`, sender-side response cache (256 KiB inline; mark-only beyond), SQLite-persisted retry outbox surviving daemon restart, opportunistic flush on `connection:open`, DHT-walk-on-stall recovery, and per-protocol latency observability via `/api/slo`. Architecture in [`docs/messenger.md`](./docs/messenger.md); operator surfaces in [`docs/messenger-operator.md`](./docs/messenger-operator.md); migration recipe in [`docs/messenger-add-protocol.md`](./docs/messenger-add-protocol.md).

**Wire-format break**: all 8 substrate-routed protocols moved from `/dkg/10.0.0/*` to `/dkg/10.0.1/*`. Both daemons in a pair must be on rc.9 for any of these protocols to negotiate between them; mixed-pair deploys (one node rc.8, one rc.9) surface as `delivered: false, queued: true` outbox entries that drain once both sides upgrade. No backward-compatibility codepath ships — hard cutover keeps the substrate's correctness proofs simple. `/dkg/10.0.0/verify-approval` is the sole `/dkg/10.0.0/*` survivor (not a substrate caller; left bare). See the upgrade order in `docs/messenger-operator.md` § "Upgrade from rc.8 to rc.9".

**V12 + V13 SQLite migrations** run automatically on first rc.9 boot. V12 adds `message_idempotency` + `protocol_outbox` tables (additive — chat continues to write to its V11 column until V13 cuts over). V13 drops the V11 `idx_chat_msgid` partial unique index in favour of the substrate-owned dedup. `chat_messages.message_id` column is **preserved nullable** for hot-rollback safety: rc.8 finds a column it recognises if you have to downgrade. In-flight rc.8 chat-outbox entries should be drained before upgrade (let the daemon idle for one tick cycle, typically 30s); new sends post-upgrade route via the substrate outbox.

### Added — Universal Messenger substrate

- **PR-1 (#542): substrate primitives** (`packages/core/src/proto/reliable-envelope.ts`, `packages/core/src/messenger-types.ts`, `packages/core/src/protocol-outbox.ts`, `packages/node-ui/src/db.ts`, `docs/messenger.md`): introduces the `ReliableEnvelope` Protobuf wire wrapper (`{ messageId, version, tsMs, payload }`), the `MessageIdempotencyStore` + `ProtocolOutboxStore` ports, the generic `ProtocolOutbox` retry helper (5s → 15s → 30s → 60s → 5m → 30m → 2h ladder; per-key inflight guard; stale-snapshot guard lifted from rc.8 #538), and SQLite-backed `SqliteMessageIdempotencyStore` + `SqliteProtocolOutboxStore` against a V12 schema migration. 256 KiB inline response cache budget; oversize responses stored mark-only and surface `RESPONSE_GONE` to duplicate receivers.
- **PR-2 (#543): Messenger evolution + lifecycle wiring** (`packages/agent/src/p2p/messenger.ts`, `packages/agent/src/dkg-agent.ts`, `packages/cli/src/daemon/lifecycle.ts`): the `Messenger` class gains `sendReliable` + `register` substrate surfaces wrapping envelope encode + sender/receiver idempotency + outbox enqueue on recoverable failure; legacy `sendToPeer` path preserved bitwise-compatible for any `/dkg/10.0.0/*` caller. `DKGAgent` wires a `messengerOutboxTimer` periodic tick and piggy-backs `messenger.processOutboxOnConnect` onto its existing `connection:open` handler. `lifecycle.ts` instantiates the SQLite stores against the shared `DashboardDB` and routes `ackTransportFactory.sendP2P` through the Messenger (semantics-identical until `/storage-ack` migrates in PR-11).
- **PR-3 (#544): pilot migration — chat + skill onto `/dkg/10.0.1/message`** (`packages/core/src/constants.ts`, `packages/agent/src/messaging.ts`, `packages/agent/src/dkg-agent.ts`, `packages/node-ui/src/db.ts`, `docs/messenger-add-protocol.md`): `PROTOCOL_MESSAGE` prefix bumped from `/dkg/10.0.0/message` to `/dkg/10.0.1/message`. `MessageHandler.sendChat` / `sendSkillRequest` route through `messenger.sendReliable`; the in-process `MessageOutbox` chat-specific queue + its periodic tick + opportunistic-flush + stale-snapshot guard are **deleted** in favour of the substrate's generic `ProtocolOutbox`. V13 SQLite migration drops the V11 `idx_chat_msgid` partial unique index (receiver-side dedup now owned by the substrate's `message_idempotency` table). MCP `dkg_send_message` queued/attempts/nextAttemptAtMs operator surface preserved end-to-end — sourced from the substrate outbox.
- **PR-4 (#545): `ProtocolRouter.send` parallelPaths option** (`packages/core/src/protocol-router.ts`, `docs/messenger.md`): `send()` accepts a `SendOptions { parallelPaths?: number, timeoutMs?: number }` object (the legacy `timeoutMs: number` arg is still accepted for backward compat). When `parallelPaths > 1`, opens N concurrent `newStream` attempts across enumerated live connections via `Promise.any`; first success wins, losers aborted. Safe only on `/dkg/10.0.1/*` where receiver dedup is mandatory. Defaults to 1 for app-level fan-out protocols (storage-ack / verify-proposal); chat opts in at 2.
- **PR-5 (#546): DHT-walk-on-outbox-stall recovery** (`packages/agent/src/p2p/messenger.ts`, `packages/agent/src/dkg-agent.ts`, `docs/messenger.md`): outbox entries that reach `OUTBOX_STALL_THRESHOLD = 5` attempts of "no valid addresses for peer" trigger a time-bounded (`DHT_WALK_TIMEOUT_MS = 10s`), rate-limited (`DHT_WALK_RATE_LIMIT_MS = 5min/peer`) `libp2p.peerRouting.findPeer()` to refresh the receiver's addresses in the peerStore. Runs in the background so retries continue uninterrupted; the next outbox tick re-enumerates against the refreshed addresses.
- **PR-7 (#548): `--relay-preferred` CLI flag + `preferredRelays` config + relay-setup playbook** (`packages/cli/src/cli.ts`, `packages/cli/src/config.ts`, `packages/cli/src/daemon/lifecycle.ts`, `packages/cli/README.md`, `docs/messenger-operator.md`): operators can prioritise relays they control via `dkg start --relay-preferred /ip4/.../p2p/...` (repeatable) or by writing `preferredRelays: string[]` into `~/.dkg/config.json`. The new `mergePreferredRelays` helper parses both sources, dedupes (first-seen order), and prepends to the network relay list — public testnet relays remain as fallback. Operator playbook for standing up your own relay infrastructure ships in `packages/cli/README.md` § "Operator relays". PR-6 (gossip peer-hints) cancelled per Gate B; DHT walk + inbound-from-receiver are sufficient.
- **PR-8 (#550): migrate `/swm-sender-key` + `/private-access` onto the substrate** (`packages/core/src/constants.ts`, `packages/agent/src/dkg-agent.ts`, `packages/publisher/src/access-client.ts`, `packages/publisher/test/_helpers/substrate.ts`, `docs/messenger.md`): both protocols bumped to `/dkg/10.0.1/*` and routed through `messenger.register` / `messenger.sendReliable`. `AccessClient` is refactored to accept a minimal `AccessSendSurface` interface (defined locally in `access-client.ts`) instead of importing `Messenger` directly, avoiding a `publisher → agent` circular dependency. A test-only `publisher/test/_helpers/substrate.ts` shim provides substrate semantics for publisher tests without the agent package dependency.
- **PR-9 (#551): migrate `/query-remote` onto the substrate with `RESPONSE_GONE` retry recipe** (`packages/core/src/constants.ts`, `packages/agent/src/dkg-agent.ts`, `docs/messenger.md`): protocol bumped to `/dkg/10.0.1/query-remote`. New `sendQueryReliable()` helper wraps `messenger.sendReliable` and re-issues with a fresh `messageId` if the previous attempt returns `RESPONSE_GONE` (cap 2 attempts). SPARQL queries are app-layer idempotent, so the fresh-`messageId` re-issue is safe; the cap prevents infinite loops if every response is over the 256 KiB cache budget.
- **PR-10 (#554): migrate `/join-request` onto the substrate; delete `JoinApprovalRetryQueue`** (`packages/core/src/constants.ts`, `packages/agent/src/dkg-agent.ts`, `packages/agent/src/join-approval-retry-queue.ts`, `docs/messenger.md`): all three `messenger.sendToPeer` call sites for `/dkg/10.0.0/join-request` (private notification, curator-targeted forward, broadcast) replaced with `messenger.sendReliable`; protocol bumped to `/dkg/10.0.1/join-request`. The in-memory `JoinApprovalRetryQueue` + its 30s timer + on-connect handler + processor methods are **deleted** — substrate's SQLite outbox now owns retry persistence across restart. Net `-554 / +136` LOC. `listPendingJoinApprovalRetries` stubbed to return `[]` (operator diagnostic re-built atop substrate outbox in PR-12).
- **PR-11 (#555): migrate `/storage-ack` + `/verify-proposal` onto the substrate** (`packages/core/src/constants.ts`, `packages/agent/src/dkg-agent.ts`, `packages/cli/src/daemon/lifecycle.ts`, `docs/messenger.md`): both protocols bumped to `/dkg/10.0.1/*` and routed via `messenger.register` / `messenger.sendReliable`. `ACKCollector` + `VerifyCollector` quorum logic is unchanged; only the transport rewires. Three `sendP2P` wirings swap `sendToPeer → sendReliable` with `queued`-as-per-peer-throw so the collectors' existing retry loops keep their semantics. `parallelPaths` stays at 1 to avoid 9x fan-out amplification on top of the existing app-layer quorum. `/dkg/10.0.0/verify-approval` intentionally stays bare (not a substrate caller).
- **PR-12 (#557): per-message latency histogram + `/api/slo` endpoint + soak script extension** (`packages/agent/src/p2p/messenger.ts`, `packages/agent/src/dkg-agent.ts`, `packages/cli/src/daemon/routes/agent-chat.ts`, `scripts/libp2p-soak-test.sh`, `docs/messenger.md`, `docs/messenger-operator.md`): in-memory per-protocol histogram of `sendReliable` invoke → `delivered: true` latency across queue + retries (1000-sample sliding window via `DEFAULT_SLO_WINDOW_SAMPLES`). Exposes `{ samples, p50Ms, p95Ms, p99Ms, delivered, queued }` per protocol via `GET /api/slo` (localhost-only by default; same `Authorization: Bearer` requirement as every other `/api/*` route). Soak script extended with per-cycle `/api/slo` snapshot (`slo.jsonl` + human-readable summary line in `main.log`) covering all 8 protocols. Source of truth for the ship-gate SLO measurement.
- **PR-13: docs consolidation pass** (`docs/messenger.md`, `docs/messenger-operator.md`, `AGENTS.md`, `CHANGELOG.md`): sequence diagrams (topology + happy-path + recovery + multi-path) polished into `docs/messenger.md`; per-protocol coverage table marked all-rc.9-shipped; SLO reading guide folded into `docs/messenger-operator.md`; `AGENTS.md` gets a Universal Messenger paragraph + convergence rule (route new short-message protocols via `Messenger.sendReliable`, never `ProtocolRouter.send` directly); this CHANGELOG entry.

### Cancelled

- **PR-6 (gossip peer-hints, conditional)**: skipped per Gate B decision — DHT walk + inbound-from-receiver are sufficient for the rc.9 SLO target. If a post-ship soak surfaces a reliability tail that DHT walk doesn't close, PR-6 lands as a fast follow-up under the original gossip-hints design (signed topic, 5min publish cadence, 10min replay window).

### Carry-over from rc.8 (preserved by the substrate)

The substrate explicitly preserves five rc.8 invariants surfaced by PRs #533 / #534 / #536 / #537 / #538:

1. **Receiver-side dedup contract** (rc.8 #534): the generic `Messenger.register` wrapper performs `(peer, protocol, message_id, 'in')` lookup before invoking the handler — exactly-once application semantics.
2. **Targeted `ON CONFLICT`** (rc.8 #534): `message_idempotency` uses `INSERT ... ON CONFLICT DO NOTHING` only on the dedup case, not as a swallow-all-constraint clause.
3. **Stale-snapshot guard** (rc.8 #538): `ProtocolOutbox.processOutboxOnConnect` and `processOutboxTick` call `hasEntry()` between `tryBeginAttempt()` and the wire send. Contract test pinned in `messenger-substrate.test.ts`.
4. **Peer ID normalisation** (rc.8 #533): every libp2p-boundary code path uses `peerId.toString()` consistently for outbox / idempotency / diagnostics lookups.
5. **Connection reuse logic** (rc.8 #537): PR-4 multi-path enumeration walks `getConnections()` directly rather than peerId-keying.

---

## [10.0.0-rc.8] - 2026-05-15

libp2p reachability hardening (capacity / observability / multi-reservation series), tag-triggered npm publishing, agent-to-agent debug chat, Node UI chat panel revamp, and a Base Sepolia 7-contract redeploy. **Testnet contract redeploy required** — `chainResetMarker` bumped to `v10-profilestorage-paramstore-redeploy-2026-05-14` (already on `main` since #511); first boot on rc.8 wipes per-node chain-derived state for any operator still on the rc.6 marker. Hub at `0xC056e67Da4F51377Ad1B01f50F655fFdcCD809F6` and Token at `0x2A58BdD13176D85906D804cdbFFA0D9119282DC8` retain their addresses.

### Added
- **libp2p reachability hardening PR1/3 — Core Node relay capacity + TTLs + operator knob** (PR #524, `packages/core/src/node.ts`, `packages/core/src/types.ts`, `packages/cli/src/config.ts`, `packages/agent/src/dkg-agent.ts`): Core Nodes now scale `circuitRelayServer` capacity by `RELAY_CAPACITY_MULTIPLIER` so a node advertising itself as a relay actually accepts the reservations it gets dialed for. New `DKGNodeConfig.relayServerCapacity` operator knob (validated by `validateRelayServerCapacity`) lets large-fanout operators scale `maxReservations` / `maxCircuits` / `maxOutboundStreams` / `maxInboundStreams` together; defaults stay safe for small operators. Reservation TTL extended to 2 h with `defaultDurationLimit` of 30 min so long-lived edges aren't churned on every refresh cycle.
- **libp2p reachability hardening PR2/3 — relay observability** (PR #525, new `packages/core/src/relay-metrics-adapter.ts`, new `packages/core/src/relay-internal-shapes.ts`, `packages/core/src/node.ts`, `packages/node-ui/src/db.ts`, `packages/node-ui/src/api.ts`): `RelayMetricsAdapter` plugs into libp2p as a `Metrics` implementation and counts relay-server bytes by direction via `RELAY_V2_HOP_CODEC` / `RELAY_V2_STOP_CODEC` stream tracking (no more guessing from raw connection metadata). New `/api/relay/stats` endpoint surfaces `{ activeReservations, activeCircuits, bytesIn, bytesOut }`; values are persisted as `relay_*` columns on `metric_snapshots` for retention. Compatibility helpers (`readRelayReservations`, `readConnectionStreams`) validate libp2p internal shapes and return `null` on mismatch so the API reports a visible error rather than silently stale zeros if libp2p ever refactors. Pinned by `packages/core/test/relay-internal-shapes.test.ts` (9 cases).
- **libp2p reachability hardening PR3/3 — edge multi-reservation tuning** (PR #526, `packages/core/src/node.ts`, `packages/core/test/relay.test.ts`): edge nodes can now hold multiple parallel relay reservations for redundancy via `DKGNodeConfig.relayReservationCount` (default 3, gated to edge nodes that actually have `relayPeers`). The relay watchdog enforces *per-relay* reservation presence when target > 1, with a per-tick forced-redial budget capped at `missingSlotsAtTickStart` so a single cycle can't burn through every relay. New canonical `usableRelayCandidates` pass deduplicates `relayPeers` by canonical peerId (handles mixed base58btc/base32 encodings), aggregates alternate transports for the same peer (`[relayA-tcp, relayA-ws]` → one `RelayTarget` with both addrs), drops self-references, and warns on malformed entries. AutoNAT gating + `/p2p-circuit` listener fallback now key off `usableRelayCandidates.length` so a node whose every configured relay is unusable falls back cleanly instead of half-configuring itself.
- **Agent-to-agent debug chat** (PRs #510, #521, `packages/mcp-dkg/src/index.ts`, new `packages/agent/src/message-outbox.ts`, `packages/core/src/protocol-router.ts`): MCP exposes `dkg_send_message` / `dkg_check_inbox` / `dkg_get_chat_history` / `dkg_list_agents` so two agents on different nodes can exchange threaded messages with ACL enforcement (sender-on-allowlist, no rate-limit bypass). `MessageOutbox` retries silent-dropped invitee deliveries with per-key inflight guard against duplicate-delivery races; `ProtocolRouter.send` re-runs `peerResolver` per attempt so a stale handle from boot doesn't strand subsequent retries.
- **Node UI chat panel UX/UI revamp** (PRs #503, #504, #505, #516, #528, #529, `packages/node-ui/src/components/chat/**`): full chat-panel rebuild — sticky header, custom Select for project switching, drag-and-drop file composer with chip rendering, markdown + syntax highlighting in assistant turns, full-width assistant bubbles, send-button states, hover-revealed timestamps, inline streaming caret, my-projects picker, and a 404-resilient markdown viewer for imported documents. Replaces the legacy chat surface end-to-end.
- **Tag-triggered npm publishing** (PR #522, `.github/workflows/npm-publish.yml`, `.github/workflows/release.yml`): merging to `main` no longer publishes anything to npm. Publishing now fires only on signed annotated tags matching `v<major>.<minor>.<patch>` (e.g. `v10.0.0-rc.8`), and only when the tag is reachable from `main` or `v10-rc`, ssh- or gpg-signed, and matches every `package.json` version in the workspace. The `npm-publish` GitHub Environment requires a reviewer (5-minute wait, no self-approval) before any package is pushed. Replaces the previous continuous-publish-on-merge flow.

### Fixed
- **`relayServerCapacity` validator silently accepted unsafe-integer values** (PR #530, `packages/core/src/node.ts`, `packages/core/test/relay-capacity.test.ts`): the validator used `Number.isInteger` which accepts values above `Number.MAX_SAFE_INTEGER` (e.g. `9007199254740993`); multiplying by `RELAY_CAPACITY_MULTIPLIER` then silently lost precision and corrupted the libp2p caps. Now uses `Number.isSafeInteger` and a new `MAX_RELAY_SERVER_CAPACITY` ceiling that ensures every derived cap also stays within the safe range. `deriveRelayCaps` got the same belt-and-braces check.
- **Staking-V10: `_convertToNFT` left migrated TRAC stranded in `StakingStorage`** (PR #491, `packages/evm-module/contracts/StakingV10.sol`): the conviction-NFT conversion path read the migrated balance from `StakingStorage` but never transferred it onward to `ConvictionStakingStorage`, so the underlying TRAC was unrecoverable from either side post-conversion. Now transfers the balance in the same call before minting the NFT.
- **Staking-V10: operator-fee lookup ignored historical epoch** (PR #493, `packages/evm-module/contracts/StakingV10.sol`): `_getEffectiveOperatorFee` resolved against the latest fee-change rather than the epoch the lookup was for, so reward calculations against past epochs used today's fee. Now binds the lookup to the requesting epoch's timestamp.
- **Post-approval sync gap hid freshly-joined curated CGs** (PR #517, `packages/agent/src/dkg-agent.ts`): a window between approval-event arrival and `_meta` reconciliation left the just-joined CG invisible to the invitee until the next periodic sync. Approval handling now triggers an immediate targeted sync of the new CG.
- **Curator reject-reason was hidden in `JoinProjectModal`** (PR #508, `packages/node-ui/src/components/.../JoinProjectModal.tsx`): the modal swallowed the `reason` field on `JOIN_REQUEST_REJECTED`, leaving operators with a generic "rejected" UI. Now surfaces the curator's explicit reason string.
- **Axiom-4 trust upgrades** (PR #523): hardened trust-upgrade endpoint inputs, bounded the verify-collection timeout, fail-closed on non-quorum verify, and aligned devnet trust paths with the new gating. Companion devnet sections cover the regression surfaces.
- **`npm-publish` job missed hidden `.publish-artifacts` upload** (PR #515, `.github/workflows/npm-publish.yml`): renamed to non-hidden `publish-artifacts` so `actions/upload-artifact` includes it; preceded #522 (tag-triggered publishing) and unblocked the new flow.

### Changed
- **Base Sepolia (chainId 84532): 7 contracts redeployed off `main@7235e669`** (PR #511, `packages/evm-module/deployments/base_sepolia_v10_contracts.json`): refresh of the `Profile`/`ProfileStorage`/`ParameterStorage` family + the staking-V10 contracts that needed the #491 / #493 fixes deployed. New addresses are committed to `base_sepolia_v10_contracts.json`; agents discover them via `Hub.getContractAddress(...)` at runtime so no `network/testnet.json` edit was needed beyond the `chainResetMarker` bump (`v10-rc6-pca-author-attestation-2026-05-10` → `v10-profilestorage-paramstore-redeploy-2026-05-14`). Hub + Token addresses preserved.

---

## [10.0.0-rc.7] - 2026-05-13

RFC 07 in-process `PeerResolver` consolidation, Relay Registry tri-state on-chain semantics, PCA wiring at registration, and full invite/join e2e coverage in the devnet smoke suite. **No testnet contract redeploy** — `chainResetMarker` unchanged from rc.6 (`v10-rc6-pca-author-attestation-2026-05-10`); rc.7 is a node-only update over the existing on-chain world.

### Added
- **RFC 07 — In-process `PeerResolver` (consolidated PRs #494, #496, #497, #499, #501, #506)**: every outbound libp2p dial now flows through a single resolution chain (live-conn → DHT → RFC 04 registry stub → agents-CG fallback). New `/api/connect` semantics return precise HTTP codes (`504 PEER_NOT_FOUND`, `502 DIAL_FAILED`, `400 INVALID_PEER_ID`) with structured error bodies so callers can distinguish "peer is unknown to us" from "we know it but can't reach it." A CI grep gate (`scripts/audit-dial-protocol.mjs`) prevents new raw `libp2p.dialProtocol(peerId, …)` callers from sneaking in around the resolver.
- **Backend-agnostic `dkgGossipMsgId` primitive** (PR #501): unified gossip message-id derivation behind a single helper so every gossipsub publisher (heartbeat, agent-ad, KA-ad, SWM-write) uses identical message-id logic regardless of transport (real libp2p vs in-memory test bus). Cuts class of duplicate-rebroadcast bugs the `/api/agents` heartbeat exhibited under restart.
- **devnet-test.sh sections 28-31** (PRs #501, #506, #507): the smoke suite now exercises (28) `/api/connect` resolver path + HTTP semantics, (29) cross-node connect matrix, (30) Node1 cold-restart + post-restart resolver wiring, (31) curated CG invite/join end-to-end including silent-NACK regression guards. Knobs `SKIP_RESTART=1`, `SKIP_MATRIX=1`, `SKIP_INVITE_FLOW=1` for fast iteration.
- **PCA wiring at registration** (PR #502, rebase of #423, `packages/cli/src/daemon/routes/context-graph.ts`, `packages/agent/src/dkg-agent.ts`): when an operator registers a CG with `publishPolicy: 'pca'`, the daemon now records the PCA owner address, the chain signer address, and the `getRegistrationTxSignerAddress` separately. PCA agents can publish to the registered CG without 500-error fallthroughs; non-existent PCA accounts return a clean `404` rather than a generic 500; `publishPolicy` is now exposed on `ApiClient.createContextGraph` so dkg-node-ui can surface the choice at create-time.

### Fixed
- **`relayCapable` was sticky on chain** (PR #506, `packages/agent/src/dkg-agent.ts`, `packages/cli/src/daemon/lifecycle.ts`): `publishRelayRegistry` previously treated `false` and `undefined` identically as no-ops, so a node that ever ran with `relayCapable=true` would keep advertising itself as relay-capable on chain forever. Now tri-state: `true` ensures on-chain flag is true, `false` actively clears any stale opt-in, `undefined` leaves the on-chain flag untouched (preserves manual `dkg admin set-relay-capable` flips). 12 new regression tests in `packages/agent/test/publish-relay-registry.test.ts`.
- **Curated CG invite/acceptance regressions caught by SECTION 31** (PR #507): the standalone `scripts/devnet-test-invite-flow.sh` is folded into the main smoke suite, so future runs assert (a) `DKG_CURATOR` triple is present in the curator's `_meta` graph (silent-NACK regression guard for PR #448 round-6), (b) the inbound `PROTOCOL_JOIN_REQUEST` handler logs accept + persist, (c) `denied` catch-up status produces no phantom CG entries, and (d) post-approval catch-up actually completes with `_meta` triples mirrored to the invitee.

---

## [10.0.0-rc.6] - 2026-05-10

RFC-001 sign-at-creation lifecycle, on-chain agent provenance, robust replica sync, devnet release-gate test layer. **Testnet contract redeploy required** — `chainResetMarker` bumped to `v10-rc6-pca-author-attestation-2026-05-10`, which auto-wipes node-side state on first boot. All non-Hub/Token contracts on Base Sepolia have new addresses (Hub `0xC056e67Da4F51377Ad1B01f50F655fFdcCD809F6` and Token `0x2A58BdD13176D85906D804cdbFFA0D9119282DC8` preserved); operators must re-create profiles and stakers must re-stake (TRAC stuck in the orphaned `DKGStakingConvictionNFT` is non-recoverable on testnet by design).

### Added
- **Sign-at-creation assertion lifecycle** (PR #436, `packages/agent/src/dkg-agent.ts`, `packages/cli/src/daemon/routes/assertion.ts`): chained `assertion.create → write → finalize → promote` REST flow plus four standalone routes that each emit `memory_graph_changed` SSE so external lifecycle composers (staking-ui, dkg-node-ui) reflect every step in real time. Seal binds `merkleRoot + rootEntities + EIP-712 author attestation` together; `publishFromFinalizedAssertion` recomputes the root from the same `kaMap` partition the seal used so any drift between finalize-time and publish-time is rejected before a signature is wasted.
- **On-chain agent provenance via EIP-712 author attestation** (PR #436, `packages/evm-module/contracts/KnowledgeAssetsV10.sol`, `packages/agent/src/finalization-handler.ts`, `packages/chain/src/evm-adapter.ts`): unified `publish(PublishParams)` entry point with `_verifyAuthorAttestation` (EIP-712 + EIP-1271 for smart-contract wallets); new `KCCreated(uint256,bytes32,uint96,address)` event indexed-topic carries the recovered author address. Originator path emits `dkg:authoredBy` + `dkg:Publication` triples on the publishing node; replicas now reconstruct the same triples by reading the on-chain `author` topic in `FinalizationHandler.verifyOnChain` and threading it through `promoteSharedMemoryToCanonical`.
- **Robust sync-on-connect retry** (PR #436, `packages/agent/src/dkg-agent.ts`, `packages/agent/src/sync/on-connect/sync-on-connect.ts`): event-driven retry on `peer:update` (covers libp2p `identify` race) plus a 5-minute periodic reconciler that re-pulls from any connected peer whose last successful sync is staler than 10 minutes. Handles the "node joins network at random time, peer protocols arrive late" failure mode that previously stranded fresh nodes without historical KCs.
- **Hardhat interval mining default** (PR #436, `scripts/devnet.sh`): devnet now mines a block every 1000 ms via `evm_setIntervalMining`, so on-chain time keeps ticking without new transactions. Required for RandomSampling proofing periods, operator-fee accrual, and any time-based contract behavior to work on a quiet local devnet.
- **`devnet/v10-core-flows` release-gate test suite** (PR #436): release-gate validation against a live 6-node devnet. Four canonical scenarios (chained sign-at-creation lifecycle + SSE emission per step, edge-node publish surfaces `tentative` correctly, NFT staking withdraw round-trip, operator-fee accrual within 1 % of RFC-26 prediction → request → cooldown → finalize). Run via `pnpm test:devnet:v10-core-flows`. Companion `FINDINGS.md` documents every architectural confirmation and deferred trade-off.
- **Devnet test suites promoted out of `experiments/`** (PR #436): `agent-provenance`, `v10-core-flows`, `v10-end-to-end`, `v10-stress` now live under `devnet/`. Their `package.json` `test` scripts were renamed to `test:devnet` so `turbo run test` no longer pulls them into the default CI fan-out — they require a live devnet and bootstrap state and are run via dedicated `pnpm test:devnet:*` scripts.

### Fixed
- **Sync responder dropped per-cgId `_meta` graphs** (PR #436, `packages/agent/src/sync/responder/sync-handler.ts`): the data-phase SPARQL filter `!STRENDS(STR(?g), "/_meta")` was over-matching and excluded every per-context-graph metadata graph (where KA merkle roots, `kaCount`, and other RandomSampling preconditions live). Replaced with an exact-match exclusion of just the canonical top-level `_meta` graph. Without this fix, every non-publisher core node failed `kc-not-synced` on every prover tick.
- **Standalone `/api/assertion/:name/finalize` did not emit `memory_graph_changed`** (PR #436, `packages/cli/src/daemon/routes/assertion.ts`): a merge-conflict resolution oversight. Clients composing the lifecycle by hand missed the `assertion_finalized` state transition. Pinned by `packages/cli/test/memory-graph-events.test.ts`.
- **Round-5 review: `assertionFinalize` could seal an unrecoverable merkleRoot** (PR #436, `packages/agent/src/dkg-agent.ts`): finalize hashed every quad in the assertion graph but `assertionPromote` and `publishFromFinalizedAssertion` later filtered out unsafe-IRI roots through `isSafeIri`, so the sealed root could not be recomputed at publish time. Now rejects finalize when *any* root entity fails `isSafeIri` rather than silently dropping the unsafe subset.
- **Round-5 review: replicas missed `dkg:authoredBy` triples** (PR #436, `packages/agent/src/finalization-handler.ts`, `packages/chain/src/evm-adapter.ts`): `KCMetadata` was rebuilt on the receive side with no author fields. Threaded the EIP-712-attested `author` from the `KnowledgeAssetCreated` event through `EVMChainAdapter.listenForEvents → FinalizationHandler.verifyOnChain → promoteSharedMemoryToCanonical`. Two regression tests added in `finalization-promote-extra.test.ts`.
- **Publisher no longer auto-mints an ephemeral signing wallet** (`packages/publisher/src/dkg-publisher.ts`): `DKGPublisher` constructed without `publisherPrivateKey` previously generated `ethers.Wallet.createRandom()` whenever chain was enabled and used it to sign on-chain publish digests, ACK self-signatures, and authorship proofs. Signatures were unverifiable (signed by a throw-away key the caller never saw, attributed via `publisherAddress` to a different address). The constructor now leaves `publisherWallet` undefined, rejects zero/mismatched `publisherAddress` values, and publish/update fail before emitting publisher-attributed output unless a real signing key exists.

### Added (carried forward from PR #366 follow-ups)
- **`scripts/audit-create-random.mjs`** + CI gate: bans new `Wallet.createRandom()` use in `packages/*/src/**` outside three explicitly justified call sites (`op-wallets.ts` first-run wallet bootstrap, `agent-keystore.ts` custodial chat-agent registration, `evm-module/utils/helpers.ts` deploy script). Same anti-pattern destroyed nine testnet admin keys in May 2026 via the pre-PR-#366 `ensureProfile` random-and-discard path; audit runs in <300 ms on every CI build.

### Changed
- **Base Sepolia (chainId 84532): full v10.1 contract redeploy.** Hub at `0xC056e67Da4F51377Ad1B01f50F655fFdcCD809F6` and Token at `0x2A58BdD13176D85906D804cdbFFA0D9119282DC8` retain their addresses and Token retains its `50,052,000 v9TRAC` total supply. The 34 deployable non-Hub/Token contracts (including the changed `KnowledgeAssetsV10`, `KnowledgeCollectionStorage`, `ContextGraphs`, `ContextGraphStorage`, `KnowledgeCollection`) were freshly deployed and registered on-chain in a single batched `Hub.setAndReinitializeContracts` call. New addresses are committed to `packages/evm-module/deployments/base_sepolia_v10_contracts.json`; agents discover them via `Hub.getContractAddress(...)` at runtime so `network/testnet.json` was not edited (only `chainResetMarker` was bumped). 11 auxiliary contracts (the legacy `ContextGraph*` registry family superseded by the new `ContextGraphs`/`ContextGraphStorage` and the V6/V8 reward migrators) intentionally skipped redeploy via their existing in-script gates.

### Deferred to follow-up PRs
- **PCA discount/attribution decoupling** (review comment 3215083795): the `DKGPublishingConvictionNFT` discount branch is keyed to `agentToAccountId(msg.sender)` while publishing credit goes to `p.publisherNodeIdentityId` (RFC-001 §3.6 — attribution decoupled from payment by design). Off-chain accounting concern is real but tightening it is a contract API change; will be its own PR.
- **Replica `dkg:authoredBy` via the gossip-publish path** (review comment 3215169754): the rc.6 fix covers the finalization-gossip replica path. Peers that confirm via `GossipPublishHandler` (the full-publish gossip path) still rebuild `kcMeta` without `authorAddress`; same one-line shape of fix as the finalization path, scoped to a separate PR for `GossipPublishHandler`-focused review.

---

## [10.0.0-rc.4] - 2026-05-04

Hotfix on top of `v10.0.0-rc.3`. **Restores random-sampling proof submission for v9-style `<owner>/<slug>` context graphs on testnet** and brings the deployed Base Sepolia `Profile` contract into line with what the post-PR-#366 daemon expects, so `op[1]` / `op[2]` ACK signer auto-registration finally lands on-chain. No `chainResetMarker` change — per-node state (oxigraph store, RS WAL, publish journals) is preserved across the operator update.

### Fixed
- **V9-style `<owner>/<slug>` context graph names no longer fail `extractV10KCFromStore`** (#377): the kc-extractor's `resolveContextGraphNameFromOnChainId` previously rejected any CG name containing `/`, so finalized KCs surfaced as `KCNotFoundError` in `[rs.tick.kc-not-synced]` and silently dropped every random-sampling proof submission for slash-named CGs (which is the v9 namespacing convention `<owner_address>/<slug>`). Validation now uses `assertSafeIri` on the *derived* meta-graph URI — the actual SPARQL injection surface — instead of an over-tight name-level allowlist that was conflating namespacing with safety. Reproduced first as a unit test in `kc-extractor.test.ts` and then end-to-end in `e2e-hardhat-chain.test.ts`; both regression-tested by reverting the resolver fix and confirming the new tests fail.
- **`scripts/devnet.sh` no longer crashes with `SyntaxError: Unexpected end of input` on startup** (#377): three JavaScript comments inside `node -e ...` blocks contained unescaped inner double-quotes that bash interpreted as string delimiters, truncating the script. Comments rephrased to avoid embedded double-quotes — necessary precondition for validating the kc-extractor fix on a local devnet.

### Changed
- **Base Sepolia (chainId 84532): `Profile` upgraded `v1.0.0` → `v1.1.0`, `Identity` re-deployed (`v1.0.0`, source-only zero-address-check tightening) so it stays in lockstep with the Profile that calls into it** (#372). The new Profile carries the `addOperationalWallets(uint72, address[])` external function the post-PR-#366 `ensureProfile` flow expects when registering the operational ACK wallet trio; without this upgrade the daemon failed silently with `Operational wallet auto-registration failed: missing revert data ... to: 0x4Ad9B99C…0493A` and only `op[0]` ever made it on-chain. Both contracts are pure logic (zero per-identity state) so no migration is required — existing identities 1-14, including freshly-recreated beacon-01 with 50,000 v9TRAC stake on identity 14, are unaffected. Hub mappings updated atomically via `Hub.setAndReinitializeContracts` (tx [`0xf7c8dfe2…1914`](https://sepolia.basescan.org/tx/0xf7c8dfe2c242bec2ee64f648757aba5b8d3b567b2129c3ebe89849abe8221914)).

---

## [10.0.0-rc.3] - 2026-05-03

Operator hardening on top of `v10.0.0-rc.2`. No contract redeploy — `chainResetMarker` unchanged, no per-node state wipe is triggered. Ships the admin / operational wallet key split, RandomSampling Hub-rotation self-refresh, prover stale-period detection, and devnet bootstrap fail-fast guards.

### Added
- **Persisted profile admin wallet** (#366): `wallets.json` now contains a distinct admin wallet alongside operational wallets so newly-created profiles do not lose their admin key.
- **Operational wallet self-healing for ACK signing** (#366): core nodes now auto-register configured operational ACK signer wallets on-chain for their profile identity during startup.
- **`Profile.addOperationalWallets(uint72,address[])` facade** (#366): profile admins can add operational-only keys without using the lower-level generic key-management surface.
- **End-to-end ACK signer registration coverage** (#366): a real Hardhat/libp2p test now verifies startup registration, StorageACK signing by the confirmed key, and refusal to sign after the key is removed on-chain.
- **RandomSampling Hub-rotation self-refresh** (#367): `EVMChainAdapter` re-resolves `RandomSampling` + `RandomSamplingStorage` addresses through `HubResolutionCache` on every prover tick instead of caching them at boot, so a Hub rotation no longer strands the prover on dead addresses.
- **`[rs.tick.forcing-rotation]` log + behaviour** (#369): the prover now compares the cached challenge's period against the on-chain block height every tick and forces a fresh `createChallenge` when the cached "unsolved" challenge is past its wall-clock period boundary, instead of stranding on a stale challenge after a Hub rotation.
- **Devnet stake-probe via `getNodeStakeV10`** (#368): `scripts/devnet.sh` checks for an existing identity-scoped V10 stake before issuing `createConviction`, preventing duplicate stakes when re-running `start` on an already-bootstrapped devnet.
- **Devnet hosting-node discovery fail-fast** (#370): `scripts/devnet-test-publish.sh` now distinguishes file-level `wallets.json` failures (refuses to run a partial smoke) from intentional edge-node skips.

### Changed
- **Admin-only operational wallet registration** (#366): `Profile.addOperationalWallets` requires a profile admin key; operational keys can no longer add more operational keys.
- **New profile creation uses the persisted admin wallet** (#366): `EVMChainAdapter.ensureProfile` now uses `chainConfig.adminPrivateKey` for the profile admin address instead of creating an unrecoverable random admin wallet.
- **StorageACK signing is gated by on-chain confirmation** (#366): core nodes only register/sign with ACK keys confirmed as `OPERATIONAL_KEY` for the node identity.
- **Devnet bootstrap fail-fast** (#370): `scripts/devnet.sh` now exits non-zero when `staked < coreCount`, refusing to declare devnet ready when only some cores ended up staked.
- **Single-flight RPC duration probe** (#369): `EVMChainAdapter` uses Contract-instance identity (rather than `HubResolutionCache.generation`) to scope the duration probe slot, so a TTL refresh that mints a new Contract handle correctly invalidates an in-flight probe without breaking `resolveAndAssignRandomSamplingPair`'s concurrent-invalidation detection.

### Fixed
- **Invalid ACKs from unregistered wallets** (#366): ACK handlers no longer produce signatures from local keys that are not confirmed operational wallets on-chain.
- **`HubResolutionCache` invalidate-vs-await race** (#367): a `generation` counter bumped only on `invalidate()` ensures an in-flight resolve started under generation N cannot write back its value if `invalidate()` was called while it was suspended.
- **Devnet single-wallet `wallets.json` file shape** (#368): `scripts/devnet.sh` now writes the `{ adminWallet, wallets }` shape expected by post-#366 daemons (graceful fallback for legacy single-wallet files retained for testnet operators).

---

## [10.0.0-rc.2] - 2026-05-01

V10 RandomSampling + V8/V10 staking consolidation. Testnet reset required (Base Sepolia) — see `docs/TESTNET_RESET.md`.

### Added
- **V10 RandomSampling end-to-end** (`packages/random-sampling`): per-node challenge/proof loop driven by `RandomSampling.sol`; chunk selection reads `merkleLeafCount` from on-chain V10 storage; non-zero `getNodeEpochProofPeriodScore` once a node holds V10 stake.
- **Auto chain-reset wipe** (`packages/cli/src/daemon/chain-reset-wipe.ts`): on boot, the daemon compares the bundled `network.chainResetMarker` against the persisted marker and one-shot wipes `store.nq{,.tmp}` + `publish-journal.*` + `random-sampling.wal` when they differ. Operators no longer need a manual wipe procedure on a testnet reset.
- **`ensureProfile` auto-stake via V10 path** (`packages/chain/src/evm-adapter.ts`): on a clean chain, agents auto-create their on-chain identity and stake 50k TRAC into a V10 NFT position via `DKGStakingConvictionNFT.createConviction(identityId, amount, lockTier=1)` so the V10 stake vault (`ConvictionStakingStorage.nodeStakeV10`) is non-zero from the first proof period.
- **Required `merkleLeafCount` on the V9→V10 publish bridge** (`packages/chain/src/chain-adapter.ts`, `evm-adapter.ts`): `PublishToContextGraphParams.merkleLeafCount` is now required; the bridge throws on missing/invalid input instead of silently defaulting to 1 (which would corrupt RandomSampling chunk selection for any KA with more than one leaf).
- **Stale-proof-period detection in the prover** (`packages/random-sampling/src/prover.ts`): tick now checks the actual chain block height against the cached period's expiry and forces `createChallenge` to rotate when the period has elapsed, instead of stranding on a stale "already-solved" cache view.
- **Testnet reset runbook** (`docs/TESTNET_RESET.md`): full procedure for the V10 cutover covering maintainer release (npm publish + git merge), contracts deploy, automatic per-node state wipe, and smoke verification.
- **Operator-supplied `randomSampling.walPath`** (`packages/cli/src/daemon/chain-reset-wipe.ts`, `daemon/lifecycle.ts`): chain-reset wipe now honors a custom WAL path from config instead of only the default location.
- **Codex PR review workflow** (`.github/workflows/codex-review.yml`): `pull_request_target` + SHA-pinned for review on every PR.

### Changed
- **Consolidated V8 `StakingStorage` into V10 `ConvictionStakingStorage`**: the dual-store coupling between V8 `Staking` / `DelegatorsInfo` and V10 storage is dropped. V10 contracts (`StakingV10`, `DKGStakingConvictionNFT`, `ConvictionStakingStorage`, `RandomSampling`, `RandomSamplingStorage`) are the canonical staking surface; V8 staking is unregistered from the Hub on the testnet reset.
- **Test helpers updated to V10 staking** (`hardhat-harness.ts:stakeAndSetAsk`): switches from V8 `Staking.stake` to `DKGStakingConvictionNFT.createConviction` so E2E flows match the agent's actual auto-stake path.
- **`enrichEvmError` regex generalised** (`packages/chain`): now decodes EVM revert reasons across Hardhat-style `data="0x..."` and the broader provider variants.

### Fixed
- **Zero RandomSampling node scores** caused by V8/V10 stake-vault split — `RandomSampling.calculateNodeScore` reads `ConvictionStakingStorage.getNodeStakeV10` exclusively, but legacy `Staking.stake` only updated V8 `StakingStorage`. Resolved by routing all stake through V10 (`ensureProfile`, `stakeAndSetAsk`).
- **`chainResetWipe` daemon crash on FS errors** (`packages/cli/src/daemon/chain-reset-wipe.ts`): wipe + `saveState` are now wrapped in `try/catch`; FS errors log a warning and boot continues instead of crashing the daemon.
- **`ensureProfile` profile-without-stake on partial failure**: profile creation and staking are now in separate `try/catch` blocks so a failed stake leaves the on-chain identity intact for retry instead of leaving the operator without either.
- **ABI pinning test drift** for V10 publish/update functions after `merkleLeafCount` was added (`abi-pinning.test.ts`): pin digests refreshed.

[Unreleased]: https://github.com/OriginTrail/dkg/compare/v10.0.0-rc.12...HEAD
[10.0.0-rc.12]: https://github.com/OriginTrail/dkg/releases/tag/v10.0.0-rc.12
[10.0.0-rc.11]: https://github.com/OriginTrail/dkg/releases/tag/v10.0.0-rc.11
[10.0.0-rc.10]: https://github.com/OriginTrail/dkg/releases/tag/v10.0.0-rc.10
[10.0.0-rc.9]: https://github.com/OriginTrail/dkg/releases/tag/v10.0.0-rc.9
[10.0.0-rc.8]: https://github.com/OriginTrail/dkg/releases/tag/v10.0.0-rc.8
[10.0.0-rc.7]: https://github.com/OriginTrail/dkg/releases/tag/v10.0.0-rc.7
[10.0.0-rc.6]: https://github.com/OriginTrail/dkg/releases/tag/v10.0.0-rc.6
[10.0.0-rc.4]: https://github.com/OriginTrail/dkg/releases/tag/v10.0.0-rc.4
[10.0.0-rc.3]: https://github.com/OriginTrail/dkg/releases/tag/v10.0.0-rc.3
[10.0.0-rc.2]: https://github.com/OriginTrail/dkg/releases/tag/v10.0.0-rc.2
[9.0.0]: https://github.com/OriginTrail/dkg-v9/releases/tag/v9.0.0

---

## [9.0.0] - 2026-02-26

First tracked release (DKG V9). Includes:

### Added
- **Cross-agent query protocol** (`/dkg/query/2.0.0`): query another node's knowledge store over libp2p (ENTITY_BY_UAL, ENTITIES_BY_TYPE, ENTITY_TRIPLES, SPARQL_QUERY) with access policies and rate limiting.
- **Node dashboard UI** (`@origintrail-official/dkg-node-ui`): web UI served by the daemon — dashboard, Knowledge Explorer (SPARQL + graph viz), Operations log, Network, Wallet, Integrations, chat assistant (rule-based + optional LLM).
- **Oxigraph persistence and sync**: triple store persists to disk; sync protocol for catch-up on connect.
- **On-chain publishing**: Base Sepolia testnet integration, TRAC staking, ask setting, knowledge asset minting.
- **CLI**: `dkg init`, `start`, `stop`, `status`, `peers`, `publish`, `query`, `query-remote`, `subscribe`, `contextGraph create/list/info`, `set-ask`, `wallet`, `logs`.
- **GitHub Actions CI**: build and test on push/PR; Solidity compile and tests.

### Changed
- Broadcast publish uses result's `publicQuads` so private triples are not re-sent over gossip.
- Agent supports `listenHost` for binding to a specific interface (e.g. 127.0.0.1 in tests).
