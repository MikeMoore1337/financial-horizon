/** #238: schedule only a read after the active account and screen are verified.
 * No financial commands, storage access, or credentials in the event.
 */
export const FOREGROUND_ACCOUNT_REFRESH_MS = 30_000;
export const FOREGROUND_ACCOUNT_REFRESH_EVENT = 'fh-account-refresh-verified';

export function createVerifiedForegroundRefresh({getTarget, verify, publish}) {
  let running = false;
  return async function tick() {
    if (running) return false;
    const target = getTarget();
    if (target === null) return false;
    running = true;
    try {
      if (await verify() !== true || getTarget() !== target) return false;
      publish();
      return true;
    } catch {
      return false;
    } finally {
      running = false;
    }
  };
}
