/**
 * Saves of the node config take turns, whichever route or job makes them: each runs once those before it are done and
 * writes the config as it stands when its turn comes. So a save that ends later never writes an older copy of the
 * config over a change that another save made and answered.
 */
let last: Promise<unknown> = Promise.resolve();

/**
 * Run `save` once every save before it is done, failed or not; until it ends, no other save writes the config. A save
 * that waits for its own turn never ends, so `save` writes the config itself rather than through another saver.
 */
export function inConfigSaveTurn<T>(save: () => Promise<T>): Promise<T> {
  const turn = last.then(save, save);
  last = turn.catch(() => undefined);
  return turn;
}
