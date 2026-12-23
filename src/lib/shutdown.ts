import type { Logger } from 'pino';

const SHUTDOWN_GUARD_MS = 10_000;

/** Runs `close` once on SIGTERM or SIGINT, forcing exit 1 if it hangs past the guard. */
export function onShutdown(
  logger: Pick<Logger, 'info' | 'error'>,
  close: () => Promise<void>,
  guardMs = SHUTDOWN_GUARD_MS,
): void {
  let closing = false;
  const handler = async (signal: NodeJS.Signals) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'shutting down');
    setTimeout(() => {
      logger.error('shutdown timed out');
      process.exit(1);
    }, guardMs).unref();
    try {
      await close();
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'shutdown failed');
      process.exit(1);
    }
  };
  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);
}
