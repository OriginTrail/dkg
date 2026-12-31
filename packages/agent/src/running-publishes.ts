// SPDX-License-Identifier: Apache-2.0

/** The publishes that run now, by asset. A watch also sees one that begins and ends between two looks. */
export class RunningPublishes<T> extends Map<string, T> {
  private readonly watches = new Set<{ readonly kaUal: string; ran: boolean }>();

  override set(kaUal: string, publish: T): this {
    for (const watch of this.watches) if (watch.kaUal === kaUal) watch.ran = true;
    return super.set(kaUal, publish);
  }

  /** Do `work`; `hasRun` tells whether a publish of the asset has run at any time since it began. */
  async watch<R>(kaUal: string, work: (hasRun: () => boolean) => Promise<R>): Promise<R> {
    const watch = { kaUal, ran: this.has(kaUal) };
    this.watches.add(watch);
    try {
      return await work(() => watch.ran);
    } finally {
      this.watches.delete(watch);
    }
  }
}
