// @vitest-environment happy-dom

import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../src/ui/lib/nodeEventStream.js', () => import('./helpers/event-source-stream.js'));

const {
  fetchContextGraphsMock,
  subscribeToContextGraphMock,
  signJoinRequestMock,
  submitJoinRequestMock,
  fetchCurrentAgentMock,
  connectToPeerWithTimeoutMock,
  connectToPeerIdWithTimeoutMock,
} = vi.hoisted(() => ({
  fetchContextGraphsMock: vi.fn(),
  subscribeToContextGraphMock: vi.fn(),
  signJoinRequestMock: vi.fn(),
  submitJoinRequestMock: vi.fn(),
  fetchCurrentAgentMock: vi.fn(),
  connectToPeerWithTimeoutMock: vi.fn(),
  connectToPeerIdWithTimeoutMock: vi.fn(),
}));

vi.mock('../src/ui/api-wrapper.js', () => ({ api: {
  fetchContextGraphs: (options?: { fresh?: boolean }) => fetchContextGraphsMock(options),
  fetchCurrentAgent: () => fetchCurrentAgentMock(),
} }));

vi.mock('../src/ui/api.js', async () => {
  const actual = await vi.importActual<any>('../src/ui/api.js');
  return {
    ...actual,
    fetchContextGraphs: fetchContextGraphsMock,
    subscribeToContextGraph: subscribeToContextGraphMock,
    signJoinRequest: signJoinRequestMock,
    submitJoinRequest: submitJoinRequestMock,
    fetchCurrentAgent: fetchCurrentAgentMock,
    connectToPeerWithTimeout: connectToPeerWithTimeoutMock,
    connectToPeerIdWithTimeout: connectToPeerIdWithTimeoutMock,
  };
});

vi.mock('../src/ui/components/Workspace/WireWorkspacePanel.js', () => ({
  WireWorkspacePanel: ({ contextGraphId }: { contextGraphId: string }) =>
    React.createElement('div', { 'data-testid': 'wire-workspace' }, contextGraphId),
}));

const mountedRoots: Root[] = [];
const mountedContainers: HTMLElement[] = [];

async function flush(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe('JoinProjectModal public subscription interaction', () => {
  beforeEach(async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    vi.clearAllMocks();
    fetchCurrentAgentMock.mockResolvedValue({ agentDid: 'did:dkg:agent:viewer', peerId: 'viewer' });
    (globalThis as any).EventSource = class {
      constructor(_url: string) {}
      addEventListener() {}
      removeEventListener() {}
      close() {}
      onopen = null;
      onmessage = null;
      onerror = null;
    };

    const { useProjectsStore } = await import('../src/ui/stores/projects.js');
    const { useTabsStore } = await import('../src/ui/stores/tabs.js');
    useProjectsStore.setState({
      contextGraphs: [{
        id: 'open-project',
        name: 'Open Project',
        accessPolicy: 'public',
        subscribed: true,
        synced: false,
      }],
      inventoryError: 'earlier inventory failure',
      loading: false,
      activeProjectId: null,
    });
    useTabsStore.setState({
      tabs: [{ id: 'dashboard', label: 'Dashboard', closable: false }],
      activeTabId: 'dashboard',
    });

    subscribeToContextGraphMock.mockResolvedValue({
      subscribed: 'open-project',
      syncMode: 'on-demand',
      catchup: { status: 'queued', jobId: 'catchup-1' },
    });
    fetchContextGraphsMock.mockResolvedValue({
      contextGraphs: [{
        id: 'open-project',
        name: 'Open Project',
        accessPolicy: 'public',
        subscribed: true,
        synced: false,
      }],
    });
  });

  afterEach(() => {
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      const container = mountedContainers.pop()!;
      act(() => { root.unmount(); });
      container.remove();
    }
  });

  async function renderModal(initialContextGraphId: string) {
    const { JoinProjectModal } = await import('../src/ui/components/Modals/JoinProjectModal.js');
    const onClose = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    mountedContainers.push(container);

    await act(async () => {
      root.render(React.createElement(JoinProjectModal, {
        open: true,
        onClose,
        initialContextGraphId,
      }));
    });
    await flush();
    return { container, onClose };
  }

  it.each([
    { subscribed: false, caseName: 'starts a first subscription' },
    { subscribed: true, caseName: 'retries catch-up for a subscribed-but-unsynced graph' },
  ])('$caseName through the rendered public modal path', async ({ subscribed }) => {
    const { useProjectsStore } = await import('../src/ui/stores/projects.js');
    const { useTabsStore } = await import('../src/ui/stores/tabs.js');
    const publicGraph = {
      id: 'open-project',
      name: 'Open Project',
      accessPolicy: 'public',
      subscribed,
      synced: false,
    };
    useProjectsStore.setState({ contextGraphs: [publicGraph] });
    fetchContextGraphsMock.mockResolvedValue({ contextGraphs: [publicGraph] });
    const { container, onClose } = await renderModal('open-project');

    const primary = container.querySelector('.v10-modal-btn.primary') as HTMLButtonElement;
    expect(primary.textContent).toBe('Subscribe');

    await act(async () => { primary.click(); });
    await flush();

    expect(subscribeToContextGraphMock).toHaveBeenCalledWith('open-project', {
      syncMode: 'on-demand',
    });
    expect(fetchContextGraphsMock).toHaveBeenCalledWith({ fresh: true });
    expect(useProjectsStore.getState().inventoryError).toBeNull();
    expect(useProjectsStore.getState().loading).toBe(false);
    expect(signJoinRequestMock).not.toHaveBeenCalled();
    expect(submitJoinRequestMock).not.toHaveBeenCalled();
    expect(useProjectsStore.getState().activeProjectId).toBe('open-project');
    expect(useTabsStore.getState()).toMatchObject({ activeTabId: 'project:open-project' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('dials a curator supplied with a public invite before queuing subscription catch-up', async () => {
    const curatorPeerId = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
    connectToPeerIdWithTimeoutMock.mockResolvedValue(undefined);
    const { container } = await renderModal(`open-project\n${curatorPeerId}`);

    const primary = container.querySelector('.v10-modal-btn.primary') as HTMLButtonElement;
    await act(async () => { primary.click(); });
    await flush();

    expect(connectToPeerIdWithTimeoutMock).toHaveBeenCalledWith(curatorPeerId);
    expect(subscribeToContextGraphMock).toHaveBeenCalledWith('open-project', {
      syncMode: 'on-demand',
    });
    expect(connectToPeerIdWithTimeoutMock.mock.invocationCallOrder[0]).toBeLessThan(
      subscribeToContextGraphMock.mock.invocationCallOrder[0],
    );
    expect(signJoinRequestMock).not.toHaveBeenCalled();
    expect(submitJoinRequestMock).not.toHaveBeenCalled();
  });

  it('makes restart-durable synchronization an explicit public-graph choice', async () => {
    const { container } = await renderModal('open-project');
    const keepSynced = container.querySelector(
      'input[aria-label="Keep this context graph synchronized after restart"]',
    ) as HTMLInputElement;
    expect(keepSynced.checked).toBe(false);

    await act(async () => { keepSynced.click(); });
    const primary = container.querySelector('.v10-modal-btn.primary') as HTMLButtonElement;
    await act(async () => { primary.click(); });
    await flush();

    expect(subscribeToContextGraphMock).toHaveBeenCalledWith('open-project', {
      syncMode: 'always-on',
    });
  });

  describe('with a warning of the node about what it could not store', () => {
    const privateGraph = `0x${'4'.repeat(40)}/private-project`;
    const warning = 'The node could not store that you want this context graph again.';
    const alerts = (container: HTMLElement) => [...container.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent);

    /** As the node tells it, to the listeners of the page. */
    const nodeEvents = new Map<string, (event: { data: string }) => void>();
    beforeEach(() => {
      nodeEvents.clear();
      (globalThis as any).EventSource = class {
        addEventListener(type: string, listener: (event: { data: string }) => void) { nodeEvents.set(type, listener); }
        close() {}
        onerror = null;
      };
    });
    const list = (...ids: string[]) => fetchContextGraphsMock.mockResolvedValue({ contextGraphs: ids.map((id) => ({ id, name: 'Private Project' })) });

    async function requestAccess(result: object, listed: boolean) {
      const { useProjectsStore } = await import('../src/ui/stores/projects.js');
      useProjectsStore.setState({ contextGraphs: [] });
      list(...(listed ? [privateGraph] : []));
      connectToPeerIdWithTimeoutMock.mockResolvedValue(undefined);
      signJoinRequestMock.mockResolvedValue({ delegation: {} });
      submitJoinRequestMock.mockResolvedValue({ ok: true, delivered: 1, ...result });
      const { container } = await renderModal(`${privateGraph}\n12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6`);
      const primary = () => container.querySelector('.v10-modal-btn.primary') as HTMLButtonElement;
      await act(async () => { primary().click(); });
      await flush();
      await flush();
      expect(submitJoinRequestMock).toHaveBeenCalledOnce();
      return { container, primary };
    }

    it('shows it beside a request that waits for the curator, and does not offer to send that again', async () => {
      const { container, primary } = await requestAccess({ status: 'pending', warning }, false);
      expect(alerts(container)).toEqual([warning]);
      expect(container.querySelector('.v10-join-info')?.textContent).toContain('Waiting for the curator to approve');
      expect(primary().disabled).toBe(true);
    });

    it.each([
      ['an approval that the node holds already', { status: 'approved', delivered: 0, alreadyMember: true, joinState: 'approved-metadata-pending' }],
      ['an approval at once', { status: 'approved', autoApproved: true }],
    ])('keeps it through %s, also once the workspace can be wired', async (_which, result) => {
      const { container } = await requestAccess({ ...result, warning }, false);
      expect(container.querySelector('.v10-join-success')?.textContent).toContain('Approved!');
      expect(alerts(container)).toEqual([warning]);

      // The same dialog goes on once the node tells of the approval and lists the graph.
      list(privateGraph);
      await act(async () => { nodeEvents.get('join_approved')!({ data: JSON.stringify({ contextGraphId: privateGraph }) }); });
      await flush();
      expect(container.querySelector('[data-testid="wire-workspace"]')?.textContent).toBe(privateGraph);
      expect(alerts(container)).toEqual([warning]);
      expect(submitJoinRequestMock).toHaveBeenCalledOnce();
    });

    it('keeps it from a request that waits for the curator until the workspace can be wired', async () => {
      const { container } = await requestAccess({ status: 'pending', warning }, false);
      list(privateGraph);
      await act(async () => { nodeEvents.get('join_approved')!({ data: JSON.stringify({ contextGraphId: privateGraph }) }); });
      await flush();
      expect(container.querySelector('[data-testid="wire-workspace"]')?.textContent).toBe(privateGraph);
      expect(alerts(container)).toEqual([warning]);
      expect(submitJoinRequestMock).toHaveBeenCalledOnce();
    });

    it('shows none when there is none', async () => {
      const { container } = await requestAccess({ status: 'approved', autoApproved: true }, true);
      expect(container.querySelector('[data-testid="wire-workspace"]')).not.toBeNull();
      expect(alerts(container)).toEqual([]);
    });
  });
});
