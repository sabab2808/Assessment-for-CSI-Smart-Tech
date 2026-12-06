/**
 * The interlock's time source: epoch milliseconds that always advance at the
 * real rate, whatever happens to the system clock.
 *
 * Every timer in the engine (yellow, all-red, min/max green, ACK timeout,
 * override TTL, emergency hold) is a difference between two readings of this
 * clock. With Date.now(), an NTP step or a manual clock change backwards would
 * freeze those timers (an ACK timeout that never fires), and a step forwards
 * would cut a yellow short. Anchoring a monotonic counter to the wall clock
 * once, at boot, avoids both. Readings stay close to wall time so they can be
 * persisted and shown; any drift is bounded by the OS clock and is reset by
 * the next restart, when persisted deadlines are discarded anyway (RECOVER).
 *
 * performance.now() is the global monotonic clock in both Node and browsers,
 * so the in-browser demo uses this same time source.
 */
export function steadyClock(
  wall: () => number = Date.now,
  monotonic: () => number = () => performance.now(),
): () => number {
  const wall0 = wall();
  const mono0 = monotonic();
  return () => Math.floor(wall0 + (monotonic() - mono0));
}
