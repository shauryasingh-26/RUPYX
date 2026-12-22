import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { logger } from './logger.js';
import { createAdapter } from './providers/index.js';
import { CheckoutService } from './checkoutService.js';
import { createApp } from './app.js';

function main() {
  const config = loadConfig();
  const db = createDb(config.dbPathRaw);
  const adapter = createAdapter(config, logger);
  const service = new CheckoutService({ db, config, adapter, logger });
  const app = createApp({ service, adapter, config, logger });

  const server = app.listen(config.port, config.host, () => {
    logger.info('payment_connector_listening', {
      host: config.host,
      port: config.port,
      provider: config.provider,
      publicBaseUrl: config.publicBaseUrl,
      hostOrigin: config.hostOrigin,
      qrTimeoutSeconds: config.qrTimeoutSeconds,
    });
  });

  // Expire due sessions even if the browser tab was closed or the widget dies.
  let sweeping = false;
  const sweepTimer = setInterval(async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      await service.sweepExpired();
    } catch (error) {
      logger.error('expire_sweep_error', { error: error?.name || 'Error' });
    } finally {
      sweeping = false;
    }
  }, 1000);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

  let stopping = false;
  function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    logger.info('shutting_down', { signal });
    clearInterval(sweepTimer);
    server.close(() => {
      try {
        db.close();
      } catch {
        // The database may already be closed.
      }
      process.exit(0);
    });
    const force = setTimeout(() => process.exit(0), 5000);
    if (typeof force.unref === 'function') force.unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

try {
  main();
} catch (error) {
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'error',
      message: 'payment_connector_start_failed',
      error: error?.message || String(error),
    }),
  );
  process.exit(1);
}
