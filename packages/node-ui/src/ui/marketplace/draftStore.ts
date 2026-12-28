// What another marketplace surface asks Plans to open when it switches the
// centre tab: the composer, with a service picked; a top-up of this epoch's
// budget for a service; or a plan change that adds a service. And what a
// service or seller page asks the Playground to call: a service, and the
// seller to call it from. One-shot and kept in memory only; no amounts.
import { create } from 'zustand';

export type PlanAsk = { kind: 'compose'; serviceId?: string } | { kind: 'top-up'; serviceId: string } | { kind: 'change'; serviceId?: string };
export interface PlayAsk { serviceId: string; seller?: number }

interface MarketplaceDraftState {
  /** One-shot, consumed by Plans. */
  ask: PlanAsk | null;
  askPlans: (ask: PlanAsk) => void;
  takeAsk: () => PlanAsk | null;
  /** One-shot, consumed by the Playground. */
  play: PlayAsk | null;
  askPlayground: (play: PlayAsk) => void;
  takePlay: () => PlayAsk | null;
}

export const useMarketplaceDraftStore = create<MarketplaceDraftState>((set, get) => ({
  ask: null,
  askPlans: (ask) => set({ ask }),
  takeAsk: () => {
    const a = get().ask;
    if (a) set({ ask: null });
    return a;
  },
  play: null,
  askPlayground: (play) => set({ play }),
  takePlay: () => {
    const p = get().play;
    if (p) set({ play: null });
    return p;
  },
}));
