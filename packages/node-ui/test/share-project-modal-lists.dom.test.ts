// @vitest-environment happy-dom

// The Share dialog shows two lists: the allowed agents and the pending join
// requests. A list that is loading or failed to load must not read as an empty
// one, "open to anyone" needs a public access policy, and a refused action says why.

import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';

const apiMock = vi.hoisted(() => ({
  removeParticipant: vi.fn(),
  listParticipants: vi.fn(),
  fetchAgents: vi.fn(),
  listJoinRequests: vi.fn(),
  approveJoinRequest: vi.fn(),
  rejectJoinRequest: vi.fn(),
}));

vi.mock('../src/ui/api.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/ui/api.js')>(),
  ...apiMock,
}));

import { HttpError } from '../src/ui/api.js';
import { ShareProjectModal } from '../src/ui/components/Modals/ShareProjectModal.js';

const ALICE = `0x${'a1'.repeat(20)}`;
const BOB = `0x${'b2'.repeat(20)}`;
// The node's texts, as `dkg-agent-ownership.ts` and `dkg-agent-join.ts` write them.
const ids = (owner: string) => `${owner}=did:dkg:agent:${ALICE}, caller=did:dkg:agent:${BOB}`;
const NOT_CREATOR = `Only the context graph creator can manage participants. ${ids('Creator')}`;
const notCurator = (action: string) => `Only the context graph curator can ${action} join requests for "cg-1". ${ids('Owner')}.`;
const MISMATCH = 'Pending join request generation does not match its signed delegation';
const request = (agentAddress: string) => ({ agentAddress, signature: '0x', timestamp: 1, status: 'pending' });

type Props = React.ComponentProps<typeof ShareProjectModal>;
let root: Root;
let container: HTMLElement;

async function show(props: Partial<Props> = {}): Promise<void> {
  await act(async () => {
    root.render(React.createElement(ShareProjectModal, {
      open: true, onClose: () => {}, contextGraphId: 'cg-1', contextGraphName: 'Test graph', accessPolicy: 'private', ...props,
    }));
  });
}

const text = () => container.textContent ?? '';
const alerts = () => [...container.querySelectorAll('[role="alert"]')].map((node) => node.textContent);
const statuses = () => [...container.querySelectorAll('[role="status"]')].map((node) => node.textContent);
const buttons = (name: string) => [...container.querySelectorAll('button')]
  .filter((node) => (node.getAttribute('aria-label') ?? node.textContent?.trim()) === name);

async function click(name: string): Promise<void> {
  const [button] = buttons(name);
  if (!button) throw new Error(`No button named ${name}`);
  await act(async () => { button.click(); });
}

const openRequests = async () => {
  const tab = [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((node) => node.textContent?.startsWith('Join requests'));
  await act(async () => { tab!.click(); });
};

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.resetAllMocks();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ peerId: 'peer-stub' }))));
  apiMock.listParticipants.mockResolvedValue({ allowedAgents: [] });
  apiMock.listJoinRequests.mockResolvedValue({ requests: [] });
  apiMock.fetchAgents.mockResolvedValue({ agents: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('Share dialog: allowed agents', () => {
  it('says the list is loading, not that it is empty', async () => {
    apiMock.listParticipants.mockReturnValue(new Promise(() => {}));
    await show({ accessPolicy: 'public' });
    expect(statuses()).toEqual(['Loading allowed agents…']);
    expect(text()).not.toMatch(/No agents on this list|open to anyone/);
  });

  it('says why the list did not load, and loads it on Retry', async () => {
    apiMock.listParticipants.mockRejectedValueOnce(new HttpError(503, 'Access can’t be checked right now.'));
    await show({ accessPolicy: 'public' });
    expect(alerts()).toEqual(['Couldn’t load the allowed agents: access can’t be checked right now.']);
    expect(text()).not.toMatch(/No agents on this list|open to anyone/);

    apiMock.listParticipants.mockResolvedValueOnce({ allowedAgents: [ALICE] });
    await click('Retry');
    expect(alerts()).toEqual([]);
    expect(text()).toContain(ALICE);
    // Retry is gone: keyboard users go on from the tab of the list.
    expect(document.activeElement?.textContent).toBe('Allowlist');
  });

  it('says an empty list is open to anyone only on a public context graph', async () => {
    await show({ accessPolicy: 'public' });
    expect(text()).toContain('No agents on this list yet: the context graph is open to anyone who subscribes.');
    expect(text()).not.toContain('can read and write');
  });

  it('says an empty list of a private context graph is empty, and no more', async () => {
    await show({ accessPolicy: 'private' });
    expect(text()).toContain('No agents on this list yet.');
    expect(text()).toContain('Agents on this list can read and write to the context graph.');
    // Participant agents have access without being on the list.
    expect(text()).not.toContain('Only agents');
    expect(text()).not.toContain('open to anyone');
  });

  it.each([undefined, '', 'something-new'])('claims nothing about access when the policy is %j', async (accessPolicy) => {
    await show({ accessPolicy });
    expect(text()).toContain('No agents on this list yet.');
    expect(text()).not.toContain('can read and write');
    expect(text()).not.toContain('open to anyone');
  });

  it('keeps an agent whose removal failed and says why, then removes it', async () => {
    apiMock.listParticipants.mockResolvedValue({ allowedAgents: [ALICE] });
    apiMock.removeParticipant.mockRejectedValueOnce(new HttpError(400, `Failed to remove ${ALICE} from registered context graph "cg-1" on chain`));
    await show();
    await click('Remove agent');
    expect(apiMock.removeParticipant).toHaveBeenCalledWith('cg-1', ALICE);
    expect(text()).toContain(ALICE);
    expect(alerts()).toEqual([`Couldn’t remove 0xa1a1…a1a1: failed to remove ${ALICE} from registered context graph "cg-1" on chain.`]);

    apiMock.removeParticipant.mockResolvedValueOnce({ ok: true });
    await click('Remove agent');
    expect(alerts()).toEqual([]);
    expect(text()).not.toContain(ALICE);
    // The last agent of a private context graph was removed: it isn't open now.
    expect(text()).toContain('No agents on this list yet.');
    expect(text()).not.toContain('open to anyone');
  });

  it('says in plain words that only the curator can remove agents', async () => {
    apiMock.listParticipants.mockResolvedValue({ allowedAgents: [ALICE] });
    apiMock.removeParticipant.mockRejectedValueOnce(new HttpError(400, NOT_CREATOR));
    await show();
    await click('Remove agent');
    expect(alerts()).toEqual(['Only the curator can remove agents.']);
    expect(text()).toContain(ALICE);
  });

  it('drops an old failure when the dialog opens again', async () => {
    apiMock.listParticipants.mockResolvedValue({ allowedAgents: [ALICE] });
    apiMock.removeParticipant.mockRejectedValueOnce(new Error('Failed to fetch'));
    await show();
    await click('Remove agent');
    expect(alerts()).toHaveLength(1);
    await show({ open: false });
    await show();
    expect(alerts()).toEqual([]);
    expect(text()).toContain(ALICE);
  });

  it('ignores a late answer for the context graph shown before', async () => {
    let answerFirst!: (value: { allowedAgents: string[] }) => void;
    apiMock.listParticipants.mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve; }));
    await show();
    apiMock.listParticipants.mockResolvedValueOnce({ allowedAgents: [BOB] });
    await show({ contextGraphId: 'cg-2' });
    await act(async () => { answerFirst({ allowedAgents: [ALICE] }); });
    expect(text()).toContain(BOB);
    expect(text()).not.toContain(ALICE);
  });
});

describe('Share dialog: join requests', () => {
  it('says the list is loading, not that it is empty', async () => {
    apiMock.listJoinRequests.mockReturnValue(new Promise(() => {}));
    await show();
    await openRequests();
    expect(statuses()).toEqual(['Loading join requests…']);
    expect(text()).not.toContain('No pending join requests');
  });

  it('says there are none after a successful load', async () => {
    await show();
    await openRequests();
    expect(text()).toContain('No pending join requests.');
    expect(alerts()).toEqual([]);
  });

  it('says why the list did not load, and loads it on Retry', async () => {
    apiMock.listJoinRequests.mockRejectedValueOnce(new HttpError(500));
    await show();
    await openRequests();
    expect(alerts()).toEqual(['Couldn’t load the join requests: HTTP 500.']);
    expect(text()).not.toContain('No pending join requests');

    apiMock.listJoinRequests.mockResolvedValueOnce({ requests: [request(BOB)] });
    await click('Retry');
    expect(alerts()).toEqual([]);
    expect(text()).toContain(BOB);
  });

  it('offers no Retry to someone who may not see the requests', async () => {
    apiMock.listJoinRequests.mockRejectedValueOnce(new HttpError(403, notCurator('view')));
    await show();
    await openRequests();
    expect(alerts()).toEqual(['Only the curator can see join requests.']);
    expect(buttons('Retry')).toEqual([]);
  });

  it.each([
    ['Approve', 'approve', apiMock.approveJoinRequest],
    ['Reject', 'reject', apiMock.rejectJoinRequest],
  ] as const)('keeps the request when %s is refused and says why', async (name, verb, call) => {
    apiMock.listJoinRequests.mockResolvedValue({ requests: [request(BOB)] });
    call.mockRejectedValueOnce(new HttpError(400, MISMATCH));
    await show();
    await openRequests();
    await click(name);
    expect(alerts()).toEqual([`Couldn’t ${verb} 0xb2b2…b2b2: pending join request generation does not match its signed delegation.`]);
    expect(buttons(name)).toHaveLength(1);

    call.mockRejectedValueOnce(new HttpError(400, notCurator('manage')));
    await click(name);
    expect(alerts()).toEqual([`Only the curator can ${verb} join requests.`]);
    expect(buttons(name)).toHaveLength(1);

    // An old failure is gone when the dialog opens again.
    await show({ open: false });
    await show();
    expect(alerts()).toEqual([]);
    expect(buttons(name)).toHaveLength(1);

    call.mockResolvedValueOnce({ ok: true });
    await click(name);
    expect(alerts()).toEqual([]);
    expect(text()).toContain('No pending join requests.');
  });

  it.each([
    ['Approve', apiMock.approveJoinRequest],
    ['Reject', apiMock.rejectJoinRequest],
  ] as const)('reads both lists again when %s finds the request handled elsewhere', async (name, call) => {
    apiMock.listJoinRequests.mockResolvedValueOnce({ requests: [request(BOB)] });
    call.mockRejectedValueOnce(new HttpError(400, `No pending join request found from ${BOB}`));
    await show();
    await openRequests();
    apiMock.listParticipants.mockResolvedValueOnce({ allowedAgents: [BOB] });
    await click(name);
    expect(alerts()).toEqual([]);
    expect(statuses()).toEqual(['The request from 0xb2b2…b2b2 was already handled.']);
    expect(text()).toContain('No pending join requests.');
    await click('Allowlist');
    expect(text()).toContain(BOB);
  });

  it('never shows an approved agent as the whole list when the list had failed to load', async () => {
    apiMock.listParticipants.mockRejectedValueOnce(new Error('Failed to fetch'));
    apiMock.listJoinRequests.mockResolvedValue({ requests: [request(BOB)] });
    await show();
    await openRequests();
    apiMock.approveJoinRequest.mockResolvedValueOnce({ ok: true });
    apiMock.listParticipants.mockResolvedValueOnce({ allowedAgents: [ALICE, BOB] });
    await click('Approve');
    await click('Allowlist');
    expect(text()).toContain(ALICE);
    expect(text()).toContain(BOB);
  });
});
