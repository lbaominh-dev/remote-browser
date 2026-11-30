import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from './app.ts';
import { loadConfig, validateRequiredSecrets } from './config.ts';

async function main(): Promise<void> {
  const config = loadConfig();
  validateRequiredSecrets(config);

  await mkdir(path.join(config.dataDir, 'screenshots'), { recursive: true });

  const platform = await createServer({ config });
  const { address } = await platform.start();

  platform.app.log.info(
    {
      address,
      wsEndpoint: '/ws',
      mcpEndpoint: '/mcp',
      dataDir: config.dataDir,
      dbPath: config.dbPath,
      recoverySummary: platform.recoverySummary,
      startupGraceMs: config.startupGraceMs,
    },
    'Remote Browser Platform server started',
  );

  let shuttingDown = false;
  const handleSignal = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    platform.app.log.info({ signal }, 'Shutting down server gracefully');
    try {
      await platform.shutdown();
      process.exit(0);
    } catch (err) {
      platform.app.log.error({ err }, 'Error during graceful shutdown');
      process.exit(1);
    }
  };

  process.once('SIGINT', () => {
    void handleSignal('SIGINT');
  });
  process.once('SIGTERM', () => {
    void handleSignal('SIGTERM');
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
