import { createHash } from 'node:crypto';
import { withRpcRequestContext, type KAUpdateVerification } from '@origintrail-official/dkg-chain';
import { LookAgain } from '@origintrail-official/dkg-core';

/**
 * Verifies announced updates on the chain. An announcement can be here before
 * our own endpoints show its transaction; then it waits and is verified again
 * a few times within two seconds. Any other answer is final at once.
 */
export class UpdateReceiptLooks {
  #looks = new LookAgain();

  /** `undefined`: the same message is already waiting, so nothing is left to do for this one. */
  async verify(
    message: Uint8Array,
    sender: string,
    ask: () => Promise<KAUpdateVerification>,
  ): Promise<KAUpdateVerification | undefined> {
    const looks = this.#looks;
    let digest: string | undefined;
    // The whole message, not its transaction: another sender can name the same transaction with other content.
    const key = () => digest ??= createHash('sha256').update(message).digest('hex');
    if (looks.size > 0 && looks.has(key())) return undefined;
    const answer = await ask();
    if (!answer.receiptPending) return answer;
    if (looks.has(key())) return undefined;
    return looks.until({
      key: key(),
      sender,
      bytes: message.byteLength,
      answer,
      notYet: ({ receiptPending }) => receiptPending === true,
      // Anyone can announce a transaction that doesn't exist, so these looks get only the background share of the budget.
      look: (signal) => withRpcRequestContext({ requestClass: 'background', signal }, ask),
    });
  }

  /** Ends the waits of the messages received so far; later messages can wait again. */
  endWaits(): void {
    const ended = this.#looks;
    this.#looks = new LookAgain();
    void ended.close();
  }
}
