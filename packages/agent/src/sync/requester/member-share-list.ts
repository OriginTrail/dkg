// SPDX-License-Identifier: Apache-2.0

/** The list of a graph's members for one run over a member's shares, which takes many shares a second. */

/** How long an answer that may have cost a request to the chain is used, counted from when it was asked for. */
export const MEMBER_LIST_MAX_AGE_MS = 5_000;

export interface MemberShareListSource<Answer> {
  /** The list and what comes with it, asked of the chain where the graph is registered. Nothing while it can't be told. */
  readonly ask: () => Promise<Answer | undefined>;
  /** The members by this answer and by what this node knows itself as of now, without a request. Nothing when the answer no longer fits that. */
  readonly membersNow: (answer: Answer) => Promise<readonly string[] | undefined>;
  /** Milliseconds that only go forward. */
  readonly clock?: () => number;
}

export class MemberShareList<Answer> {
  private kept: { readonly answer: Answer; readonly askedAt: number } | undefined;

  constructor(private readonly source: MemberShareListSource<Answer>) {}

  /** The answer that the last members came from. */
  get answer(): Answer | undefined {
    return this.kept?.answer;
  }

  /** The members as of now, by an answer of at most {@link MEMBER_LIST_MAX_AGE_MS}; by a new one at the start of a part. */
  async members(startOfPart: boolean): Promise<readonly string[] | undefined> {
    const clock = this.source.clock ?? (() => performance.now());
    if (!startOfPart && this.kept !== undefined && clock() - this.kept.askedAt < MEMBER_LIST_MAX_AGE_MS) {
      const members = await this.source.membersNow(this.kept.answer);
      if (members !== undefined) return members;
    }
    this.kept = undefined;
    const askedAt = clock();
    const answer = await this.source.ask();
    if (answer === undefined) return undefined;
    this.kept = { answer, askedAt };
    return this.source.membersNow(answer);
  }
}
