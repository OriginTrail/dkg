/** Which graphs count as awaited by a user, and for how long. */
import { describe, expect, it } from 'vitest';
import { VmReconcileSchedulingMethods } from '../src/dkg-agent-vm-reconcile-scheduling.js';
import { VmReconcileAwaitedGraphs, vmReconcileAwaitedGraphsFor } from '../src/internal/vm-reconcile-awaited-graphs.js';

const AWAITED = { admissionPriority: 'awaited' };

describe('graphs a user waits for', () => {
  function graphs() {
    const clock = { now: 0 };
    return { clock, awaited: new VmReconcileAwaitedGraphs(() => clock.now) };
  }

  it('are those just subscribed to, until a pass finds nothing missing', () => {
    const { awaited } = graphs();
    expect(awaited.admission('joined')).toEqual({});
    awaited.subscribed('joined');
    expect(awaited.admission('joined')).toEqual(AWAITED);
    expect(awaited.admission('another')).toEqual({});
    awaited.passEnded('joined', 10);
    expect(awaited.admission('joined')).toEqual(AWAITED);
    awaited.passEnded('joined', 0);
    expect(awaited.admission('joined')).toEqual({});
  });

  it('are awaited for two minutes, counted from the last subscribe', () => {
    const { awaited, clock } = graphs();
    awaited.subscribed('joined');
    clock.now = 119_999;
    expect(awaited.admission('joined')).toEqual(AWAITED);
    awaited.subscribed('joined');
    clock.now = 120_001;
    expect(awaited.admission('joined')).toEqual(AWAITED);
    clock.now = 239_999;
    expect(awaited.admission('joined')).toEqual({});
  });

  it('are at most 64, the latest ones', () => {
    const { awaited } = graphs();
    for (let i = 0; i < 65; i += 1) awaited.subscribed(`graph-${i}`);
    expect(awaited.admission('graph-0')).toEqual({});
    expect(awaited.admission('graph-1')).toEqual(AWAITED);
    expect(awaited.admission('graph-64')).toEqual(AWAITED);
  });

  it('belong to one node', () => {
    const node = {};
    vmReconcileAwaitedGraphsFor(node).subscribed('joined');
    expect(vmReconcileAwaitedGraphsFor(node).admission('joined')).toEqual(AWAITED);
    expect(vmReconcileAwaitedGraphsFor({}).admission('joined')).toEqual({});
  });

  it('are marked by the subscribe, before its pass is asked for, and by the end of its catch-up', () => {
    const asked: [string, unknown][] = [];
    const agent = {
      requestVmReconcilePass(id: string) { asked.push([id, vmReconcileAwaitedGraphsFor(this).admission(id)]); return true; },
      requestVmReconcilePassAfterSubscribe: VmReconcileSchedulingMethods.prototype.requestVmReconcilePassAfterSubscribe,
    };
    expect(VmReconcileSchedulingMethods.prototype.requestVmReconcilePassAtSubscribe.call(agent as never, 'joined')).toBe(true);
    vmReconcileAwaitedGraphsFor(agent).passEnded('joined', 0);
    expect(agent.requestVmReconcilePassAfterSubscribe.call(agent as never, 'joined')).toBe(true);
    expect(asked).toEqual([['joined', AWAITED], ['joined', AWAITED]]);
  });
});
