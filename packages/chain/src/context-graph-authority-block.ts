/** Block and local storage binding that produced a live roster observation. */
export interface ContextGraphAuthorityBlock {
  readonly number: number;
  readonly hash: string;
  readonly storageBinding?: string;
  /** Revalidate the local binding after any subsequent async holdings checks. */
  readonly isCurrent?: () => boolean;
}
