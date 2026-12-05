// A question a page hands to the agent panel: the panel opens and puts the
// text in the composer of the agent on show. Nothing is sent until the person
// sends it. One-shot and session-only.
import { create } from 'zustand';
import { useLayoutStore } from './layout.js';

export interface AgentAsk {
  /** The question as it goes into the composer. It names the page, so every agent gets it. */
  text: string;
  /** What the question is about, for the panel's note while no agent is connected. */
  about: string;
}

interface AgentAskState {
  /** One-shot, consumed by the agent panel. */
  ask: AgentAsk | null;
  /** Keep the question and open the agent panel beside the page. */
  askAgent: (ask: AgentAsk) => void;
  takeAgentAsk: () => AgentAsk | null;
}

export const useAgentAskStore = create<AgentAskState>((set, get) => ({
  ask: null,
  askAgent: (ask) => {
    set({ ask });
    useLayoutStore.getState().openRight();
  },
  takeAgentAsk: () => {
    const a = get().ask;
    if (a) set({ ask: null });
    return a;
  },
}));
