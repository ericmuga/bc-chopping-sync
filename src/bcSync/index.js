import cron from 'node-cron';
import { runSync, unmarkSyncedFromDate } from './service.js';
import { logger } from './logger.js';

const RUN_ONCE = process.argv.includes('--run-once');

const resetArg = process.argv.find(arg => arg.startsWith('--reset-from='));
const headersOnly = process.argv.includes('--headers-only');
const linesOnly = process.argv.includes('--lines-only');

if (resetArg) {
  const fromDate = resetArg.split('=')[1];
  await unmarkSyncedFromDate(fromDate, { headersOnly, linesOnly });
  process.exit(0);
}

if (RUN_ONCE) {
  await runSync();
  process.exit(0);
}

cron.schedule('*/5 * * * *', async () => {
  logger.info('Scheduled run triggered');
  await runSync();
});

logger.info('BC Sync Service started (runs every 5 mins)');