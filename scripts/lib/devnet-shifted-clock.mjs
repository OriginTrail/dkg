// Lets one node of a devnet live some time ahead, for settings that act after a
// day at the earliest. Loaded into its processes before anything else:
//
//   NODE_OPTIONS="--import file:///…/devnet-shifted-clock.mjs" DEVNET_CLOCK_SHIFT_MS=90000000
//
// Only the wall clock (Date) moves. Timers and performance.now() stay as they
// are, so for the process this is no jump: it has never known another time.

/** A Date that is `shiftMs` ahead wherever it is asked for the present time. */
export function shiftedDate(RealDate, shiftMs) {
  if (!Number.isSafeInteger(shiftMs) || shiftMs <= 0) throw new Error('DEVNET_CLOCK_SHIFT_MS must be a whole number of milliseconds above 0');
  const now = () => RealDate.now() + shiftMs;
  const Shifted = new Proxy(RealDate, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget === Shifted ? target : newTarget),
    apply: target => new target(now()).toString(),
    get: (target, key) => (key === 'now' ? now : Reflect.get(target, key)),
  });
  return Shifted;
}

if (process.env.DEVNET_CLOCK_SHIFT_MS) globalThis.Date = shiftedDate(Date, Number(process.env.DEVNET_CLOCK_SHIFT_MS));
