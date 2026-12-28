import React, { useState, useEffect, useRef } from 'react';
import {
  authHeaders, HttpError, removeParticipant, listParticipants,
  fetchAgents, listJoinRequests, approveJoinRequest, rejectJoinRequest,
  type PendingJoinRequest,
} from '../../api.js';
import { useModalDismiss } from './useModalDismiss.js';
import { announceJoinDecision } from '../../hooks/useNodeEvents.js';
import { Count } from '../ds/Badge.js';
import { Button } from '../ds/Button.js';
import { ErrorNote } from '../ds/ErrorNote.js';
import { Loading } from '../ds/Loading.js';
import { X } from 'lucide-react';
import { joinRequestFailure, type JoinRequestFailure } from '../../hooks/useNotificationsFeed.js';
import { normalizeAccessPolicy } from '../../lib/contextGraphSidebar.js';
import { couldNot } from '../../lib/error-copy.js';
import { formatDateTime, truncateAddress } from '../../lib/format.js';

interface NetworkAgent {
  agentUri: string;
  name: string;
  peerId: string;
  agentAddress?: string;
  connectionStatus: string;
}

interface ShareProjectModalProps {
  open: boolean;
  onClose: () => void;
  contextGraphId: string;
  contextGraphName: string;
  /** As in the context graph list; undefined while it isn't known. */
  accessPolicy: string | undefined;
}

type ListLoad = { status: 'loading' | 'ok' } | { status: 'error'; message: string; canRetry: boolean };

/** A list in the dialog, and whether it is loaded: until then, having no items doesn't mean it is empty. */
function useDialogList<T>(what: string, read: () => Promise<T[]>, curatorAction?: string) {
  const [items, setItems] = useState<T[]>([]);
  const [load, setLoad] = useState<ListLoad>({ status: 'loading' });
  // Only the latest load counts: a slow older answer may be for another context graph.
  const latestRef = useRef(0);
  const reload = () => {
    const id = ++latestRef.current;
    setItems([]);
    setLoad({ status: 'loading' });
    read().then((loaded) => {
      if (id !== latestRef.current) return;
      setItems(loaded);
      setLoad({ status: 'ok' });
    }).catch((err: unknown) => {
      if (id !== latestRef.current) return;
      // Someone who may not see the list gets the same answer again, so no Retry.
      const canRetry = !(err instanceof HttpError && err.status === 403);
      setLoad({ status: 'error', message: couldNot(`load ${what}`, err, curatorAction), canRetry });
    });
  };
  return { items, setItems, load, reload };
}

/** What stands in for a list that is still loading or didn't load. */
function ListLoadNote({ load, label, className, onRetry }: {
  load: ListLoad;
  label: string;
  className: string;
  onRetry: () => void;
}) {
  if (load.status === 'error') return <ErrorNote onRetry={load.canRetry ? onRetry : undefined}>{load.message}</ErrorNote>;
  return load.status === 'loading' ? <div className={className}><Loading label={label} /></div> : null;
}

/**
 * Reject DNS hostnames that no remote peer could resolve to a public
 * address: `localhost`, mDNS `.local`, RFC 6761 reserved TLDs (`.test`,
 * `.example`, `.invalid`, `.localhost`), `.localdomain`, IPv4/IPv6
 * literals embedded in the DNS field, and single-label hostnames
 * (which usually only resolve via a corporate DNS suffix).
 *
 * Codex review on PR #431 (round 3) flagged that the previous heuristic
 * blanket-accepted every dns multiaddr, so a freshly-started node
 * announcing /dns/localhost/tcp/9090/p2p/xxx would pass the invite gate
 * and produce a guaranteed-broken invite.
 */
export function isLocalOrInternalHostname(host: string): boolean {
  if (typeof host !== 'string' || host.length === 0) return true;
  const h = host.toLowerCase();
  if (h === 'localhost') return true;
  if (h.endsWith('.local') || h.endsWith('.localhost')) return true;
  if (h.endsWith('.test') || h.endsWith('.example')) return true;
  if (h.endsWith('.invalid') || h.endsWith('.localdomain')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (/^\[?[0-9a-f:]+\]?$/.test(h) && h.includes(':')) return true;
  if (!h.includes('.')) return true;
  return false;
}

/**
 * Cheap heuristic: would a remote dialer have ANY chance of reaching us
 * via this multiaddr? A remote-dialable address is one of:
 *   • `/p2p-circuit/...` — relay reservation, dialable through the relay.
 *   • `/dns(4|6|addr)/<host>/...` — domain-based, host is a publicly
 *     resolvable FQDN (NOT `localhost`, `*.local`, `*.test`, etc.).
 *   • `/ip4/<public>/...` — non-RFC1918, non-loopback, non-CGNAT.
 *   • `/ip6/<global-unicast>/...` — not loopback, not link-local, not ULA.
 * Conservative: anything we can't classify counts as NOT dialable, so the
 * invite-ready gate biases toward refusing rather than emitting a broken
 * invite. The joiner's DHT walk would surface the same negative answer
 * eventually, but we'd rather fail fast on the curator side than make the
 * joiner sit through a 90s catchup deadline.
 *
 * KEEP IN SYNC with `isPublicLikeAddress` in
 * `packages/core/src/node.ts` — the daemon uses the same predicate to
 * decide when to log "Node is remotely-dialable".
 */
export function isMultiaddrRemotelyDialable(addr: string): boolean {
  if (typeof addr !== 'string' || addr.length === 0) return false;
  if (addr.includes('/p2p-circuit/')) return true;
  const dnsMatch = addr.match(/^\/(?:dns|dns4|dns6|dnsaddr)\/([^/]+)\//);
  if (dnsMatch) return !isLocalOrInternalHostname(dnsMatch[1]);

  const ipv4 = addr.match(/^\/ip4\/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\//);
  if (ipv4) {
    const o = ipv4[1].split('.').map(Number);
    if (o.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
    if (o[0] === 0 || o[0] === 127) return false;            // unspecified / loopback
    if (o[0] === 10) return false;                            // RFC1918 /8
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return false; // RFC1918 /12
    if (o[0] === 192 && o[1] === 168) return false;           // RFC1918 /16
    if (o[0] === 169 && o[1] === 254) return false;           // link-local
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return false; // CGNAT 100.64/10
    if (o[0] >= 224) return false;                            // multicast / reserved
    return true;
  }

  const ipv6 = addr.match(/^\/ip6\/([^/]+)\//);
  if (ipv6) {
    const ip = ipv6[1].toLowerCase();
    if (ip === '::' || ip === '::1') return false;
    if (ip.startsWith('fe80')) return false; // link-local
    if (/^f[cd]/.test(ip)) return false;     // unique-local (ULA)
    if (ip.startsWith('ff')) return false;   // multicast
    return true;
  }

  return false;
}

export function ShareProjectModal({ open, onClose, contextGraphId, contextGraphName, accessPolicy }: ShareProjectModalProps) {
  const [copied, setCopied] = useState<string | null>(null);
  // V10 invites carry the curator's libp2p peer id, not a hand-picked
  // multiaddr. The joiner's daemon resolves the peer's current addresses
  // via Kademlia DHT (`libp2p.peerRouting.findPeer`) at dial time, so the
  // invite stays valid across relay rotations, NAT changes, and public-IP
  // moves. The previous multiaddr-in-invite design broke whenever the
  // chosen relay rotated under the curator.
  const [peerId, setPeerId] = useState<string | null>(null);
  const {
    items: allowedAgents, setItems: setAllowedAgents, load: agentsLoad, reload: loadAllowedAgents,
  } = useDialogList('the allowed agents', () => listParticipants(contextGraphId).then((data) => data.allowedAgents));
  // Shown under the list of allowed agents, beside the button that failed.
  const [removeError, setRemoveError] = useState<string | null>(null);
  // Surfaced only for join-request approve/reject errors. The previous
  // address-paste add-path that also wrote here was removed; the only
  // way to add an agent now is to share the text invite and approve
  // the inbound signed join request.
  const [agentError, setAgentError] = useState<JoinRequestFailure | null>(null);
  // Kept solely for the friendly-name lookup on already-allowlisted
  // entries (so the Allowed Agents list still renders peer names where
  // we know them rather than just the raw 0x address). The previous
  // "Network Agents" picker that surfaced this list as add-suggestions
  // was removed because on long-running testnet nodes the historical
  // agent registry routinely accumulates 1500+ rows dominated by
  // offline smoke-node and one-off test agents — overwhelming and not
  // actionable as an invite path. Inviting now goes through the text
  // invite + signed join request flow exclusively.
  const [networkAgents, setNetworkAgents] = useState<NetworkAgent[]>([]);
  const {
    items: pendingRequests, setItems: setPendingRequests, load: requestsLoad, reload: loadJoinRequests,
  } = useDialogList<PendingJoinRequest>(
    'the join requests', () => listJoinRequests(contextGraphId).then((data) => data.requests), 'see join requests',
  );
  const [processingRequest, setProcessingRequest] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'allowlist' | 'requests'>('allowlist');

  useEffect(() => {
    if (!open) return;
    setRemoveError(null);
    setAgentError(null);
    fetch('/api/status', { headers: authHeaders() })
      .then(r => r.json())
      .then((data: any) => {
        if (typeof data?.peerId === 'string' && data.peerId.length > 0) {
          setPeerId(data.peerId);
        }
      })
      .catch(() => {});

    loadAllowedAgents();

    fetchAgents()
      .then((data: any) => {
        const agents: NetworkAgent[] = (data.agents ?? []).filter(
          (a: any) => a.connectionStatus !== 'self',
        );
        setNetworkAgents(agents);
      })
      .catch(() => setNetworkAgents([]));

    loadJoinRequests();
  }, [open, contextGraphId]);

  // Esc-to-close + Tab focus-trap + focus-restore, same as Create/Join.
  const { dialogRef, onBackdropClick } = useModalDismiss(open, onClose);

  if (!open) return null;

  const access = normalizeAccessPolicy(accessPolicy);

  // Retry goes away while the list loads, so focus moves to the list's tab.
  const retry = (load: () => void) => {
    dialogRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    load();
  };

  // Always emit `<cgId>\n<peerId>` once peer-id is loaded. The earlier
  // `inviteReady` gate (which required at least one publicly-dialable
  // multiaddr) was defensive against "no AutoRelay reservation yet"
  // scenarios, but it's now too strict in two ways:
  //   1. V10's `forwardJoinRequest` REQUIRES the curator peer id —
  //      the bare-cgId fallback is dead, would always throw on submit.
  //   2. LAN / loopback / CGNAT addrs are perfectly dialable from same-
  //      machine (devnet) and same-LAN peers; the DHT record carries
  //      them. The "remotely dialable" predicate was about INTERNET
  //      reachability — too pessimistic for local / LAN testing.
  // Worst case (truly isolated curator) the joiner gets an error on
  // submit, identical to today.
  const invitePayload = peerId ? `${contextGraphId}\n${peerId}` : null;

  const copyToClipboard = (text: string, label: string) => {
    navigator.clipboard.writeText(text).then(() => {
      setCopied(label);
      setTimeout(() => setCopied(null), 2000);
    }).catch(() => {});
  };

  const handleRemoveAgent = async (addr: string) => {
    setRemoveError(null);
    try {
      await removeParticipant(contextGraphId, addr);
      setAllowedAgents((prev) => prev.filter((a) => a !== addr));
    } catch (err) {
      setRemoveError(couldNot(`remove ${truncateAddress(addr)}`, err, 'remove agents'));
    }
  };

  const showRequestFailure = (failure: JoinRequestFailure) => {
    setAgentError(failure);
    if (!failure.handled) return;
    loadJoinRequests();
    loadAllowedAgents();
  };

  const handleApprove = async (agentAddress: string) => {
    setProcessingRequest(agentAddress);
    setAgentError(null);
    try {
      await approveJoinRequest(contextGraphId, agentAddress);
      announceJoinDecision('join_approved', contextGraphId, 'share-dialog');
      setPendingRequests((prev) => prev.filter((r) => r.agentAddress !== agentAddress));
      // Read the list again: adding to one that didn't load would show this agent as the only one.
      loadAllowedAgents();
    } catch (err) {
      showRequestFailure(joinRequestFailure('approve', agentAddress, err));
    } finally {
      setProcessingRequest(null);
    }
  };

  const handleReject = async (agentAddress: string) => {
    setProcessingRequest(agentAddress);
    setAgentError(null);
    try {
      await rejectJoinRequest(contextGraphId, agentAddress);
      announceJoinDecision('join_rejected', contextGraphId, 'share-dialog');
      setPendingRequests((prev) => prev.filter((r) => r.agentAddress !== agentAddress));
    } catch (err) {
      showRequestFailure(joinRequestFailure('reject', agentAddress, err));
    } finally {
      setProcessingRequest(null);
    }
  };

  return (
    <div className="v10-modal-overlay" onClick={onBackdropClick} role="presentation">
      <div
        className="v10-modal-box ds-overlay v10-share-box"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dkg-share-modal-title"
      >
        {/* Header is a flex row so the × sits inline in the header flow
            (no absolute positioning — `.v10-modal-box` is position:static,
            so an absolutely-positioned button would anchor to the overlay
            viewport instead of the modal; see #959 Codex review). */}
        <div
          className="v10-modal-header v10-modal-header-row"
        >
          <div className="v10-modal-heading">
            <div id="dkg-share-modal-title" className="v10-modal-title">Share context graph</div>
            <div className="v10-modal-subtitle">
              Invite agents to collaborate on <strong>{contextGraphName}</strong>.
            </div>
          </div>
          <button
            type="button"
            className="v10-modal-close ds-btn ds-ghost ds-icon"
            onClick={onClose}
            aria-label="Close share dialog"
            title="Close (Esc)"
          >
            <X size={14} />
          </button>
        </div>

        <div className="v10-modal-body">
          {/* Tabs */}
          <div role="tablist" aria-label="Share options" className="v10-share-tabs">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'allowlist'}
              className="ds-tab v10-share-tab"
              onClick={() => setActiveTab('allowlist')}
            >
              Allowlist
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'requests'}
              className="ds-tab v10-share-tab"
              onClick={() => setActiveTab('requests')}
            >
              Join requests
              {pendingRequests.length > 0 && <Count value={pendingRequests.length} tone="attention" />}
            </button>
          </div>

          {activeTab === 'allowlist' && (
            <>
              {/* Allowed Agents — read-only audit list. Agents are added
                  exclusively via the text-invite + signed-join-request flow
                  (see Invite code below + the Join requests tab). The remove
                  button revokes access for an existing participant. */}
              <div className="v10-form-group">
                <label className="v10-form-label">Allowed agents</label>
                <div className="v10-share-hint">
                  {access === 'private' && 'Agents on this list can read and write to the context graph. '}
                  To add someone, share the invite code below — they'll send a signed join request you can approve in the <strong>Join requests</strong> tab.
                </div>

                {allowedAgents.length > 0 && (
                  <div className="v10-share-list">
                    {allowedAgents.map((addr) => {
                      const peer = networkAgents.find(
                        (a) => a.agentAddress?.toLowerCase() === addr.toLowerCase(),
                      );
                      return (
                        <div key={addr} className="v10-share-peer">
                          <span className="v10-share-name">
                            {peer ? (
                              <><span className="v10-share-role">{peer.name}</span>{' '}<span className="v10-share-you">{truncateAddress(addr)}</span></>
                            ) : addr}
                          </span>
                          <Button variant="ghost" size="sm" icon
                            onClick={() => handleRemoveAgent(addr)}
                            aria-label="Remove agent" title="Remove agent"
                          >
                            <X size={14} />
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}

                <ListLoadNote load={agentsLoad} label="Loading allowed agents…" className="v10-share-empty-row" onRetry={() => retry(loadAllowedAgents)} />

                {agentsLoad.status === 'ok' && allowedAgents.length === 0 && (
                  <div className="v10-share-empty-row">
                    {access === 'public'
                      ? 'No agents on this list yet: the context graph is open to anyone who subscribes.'
                      : 'No agents on this list yet.'}
                  </div>
                )}

                {removeError && (
                  <div className="v10-share-error" role="alert">{removeError}</div>
                )}
              </div>

              <div className="v10-form-divider" />

              {/* Invite code */}
              <div className="v10-form-group">
                <label className="v10-form-label">Invite code</label>
                {invitePayload === null ? (
                  <div className="v10-share-empty">
                    Loading peer ID…
                  </div>
                ) : (
                  <div className="v10-share-code">
                    <pre className="v10-share-code-text">
                      {invitePayload}
                    </pre>
                    <button
                      className="ds-btn ds-primary ds-sm v10-share-copy"
                      onClick={() => copyToClipboard(invitePayload, 'invite')}
                    >
                      {copied === 'invite' ? 'Copied' : 'Copy invite'}
                    </button>
                  </div>
                )}
              </div>
            </>
          )}

          {activeTab === 'requests' && (
            <div className="v10-form-group">
              <label className="v10-form-label">Pending join requests</label>
              <div className="v10-share-hint">
                Agents who submitted a signed request to join this context graph. Approve to add them to the allowlist.
              </div>

              <ListLoadNote load={requestsLoad} label="Loading join requests…" className="v10-share-none" onRetry={() => retry(loadJoinRequests)} />

              {requestsLoad.status === 'ok' && pendingRequests.length === 0 && (
                <div className="v10-share-none">
                  No pending join requests.
                </div>
              )}

              {pendingRequests.map((req) => (
                <div key={req.agentAddress} className="v10-share-request">
                  <div className="v10-share-request-text">
                    {req.name && (
                      <span className="v10-share-request-name">{req.name}</span>
                    )}
                    <span className="v10-share-request-id">
                      {req.agentAddress}
                    </span>
                    <span className="v10-share-request-time">
                      Requested {formatDateTime(req.timestamp)}
                    </span>
                  </div>
                  <div className="v10-share-request-actions">
                    <Button size="sm"
                      onClick={() => handleApprove(req.agentAddress)}
                      disabled={processingRequest === req.agentAddress}
                    >
                      {processingRequest === req.agentAddress ? '…' : 'Approve'}
                    </Button>
                    <Button variant="danger" size="sm"
                      onClick={() => handleReject(req.agentAddress)}
                      disabled={processingRequest === req.agentAddress}
                    >
                      Reject
                    </Button>
                  </div>
                </div>
              ))}

              {agentError && (
                <div className={agentError.handled ? 'v10-share-hint' : 'v10-share-error'} role={agentError.handled ? 'status' : 'alert'}>{agentError.text}</div>
              )}
            </div>
          )}
        </div>

        <div className="v10-modal-footer">
          <button className="v10-modal-btn ds-btn" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}
