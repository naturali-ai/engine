/** Past it a claim stops waiting, so one slow queue holds up no other. */
const MAX_WAIT_MS = 250;

let lastClaim: Promise<unknown> = Promise.resolve();

/**
 * Runs a scheduled claim after the one before it. Every queue's timer fires
 * together: claiming at once, they would hold a connection each and keep the
 * pool at its maximum in an idle process.
 */
export const claimInTurn = <T>(claim: () => Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, MAX_WAIT_MS);
  });
  const claimNow = () => {
    clearTimeout(timer);
    return claim();
  };
  // Both outcomes lead on: a claim that failed breaks no later one's turn.
  const turn = Promise.race([lastClaim, waited]).then(claimNow, claimNow);
  lastClaim = turn;
  return turn;
};
