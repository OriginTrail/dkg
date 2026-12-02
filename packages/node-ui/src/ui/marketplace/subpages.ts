// The sub-pages of Browse, Plans and Operate: tabs inside the page, kept for
// the session so a page opens where it was left, and set by a link from
// another page (Overview's "Add TRAC" opens Operate on Wallets).
import { create } from 'zustand';

export const SUBPAGES = {
  browse: ['services', 'playground'],
  plans: ['epoch', 'funding', 'history'],
  operate: ['services', 'earnings', 'landing', 'wallets'],
} as const;

export type SubpageParent = keyof typeof SUBPAGES;
export type Subpage<P extends SubpageParent> = (typeof SUBPAGES)[P][number];

interface SubpageState {
  browse: Subpage<'browse'>;
  plans: Subpage<'plans'>;
  operate: Subpage<'operate'>;
  open: <P extends SubpageParent>(page: P, sub: Subpage<P>) => void;
}

export const useSubpages = create<SubpageState>((set) => ({
  browse: 'services',
  plans: 'epoch',
  operate: 'services',
  open: (page, sub) => set({ [page]: sub } as Partial<SubpageState>),
}));
