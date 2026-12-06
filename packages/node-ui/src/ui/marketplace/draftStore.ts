// What another marketplace surface asks Plans to open when it switches the
// centre tab: the composer, with a service picked (and a seller preferred for
// it), or a top-up of this epoch's budget for a service. One-shot and session-only; no amounts.
import { create } from 'zustand';

type PlanAsk =
  | { kind: 'compose'; serviceId?: string }
  | { kind: 'top-up'; serviceId: string }
  /** Prefer a seller for a service: the plan change opens with that seller picked, to be confirmed as any plan change is. */
  | { kind: 'prefer'; serviceId: string; seller: number };

interface MarketplaceDraftState {
  /** One-shot, consumed by Plans. */
  ask: PlanAsk | null;
  askPlans: (ask: PlanAsk) => void;
  takeAsk: () => PlanAsk | null;
}

export const useMarketplaceDraftStore = create<MarketplaceDraftState>((set, get) => ({
  ask: null,
  askPlans: (ask) => set({ ask }),
  takeAsk: () => {
    const a = get().ask;
    if (a) set({ ask: null });
    return a;
  },
}));
