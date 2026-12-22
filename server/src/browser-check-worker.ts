import { Logger } from '@nestjs/common';
import { BrowserPageReader } from './first-check/browser-page-reader.js';
import { browserRestartProvider } from './first-check/browser-restart-settings.js';
import { runJobWorker } from './jobs/run-job-worker.js';
import { pageCheckPool } from './tasks/page-check-pool.js';
import { PAGE_READER } from './tasks/page-check.task.js';

// The browser-check pool: runs page-check executions of Watches read with a browser of its own.
await runJobWorker(
  'browser-check',
  pageCheckPool([
    BrowserPageReader,
    browserRestartProvider(),
    { provide: PAGE_READER, inject: [BrowserPageReader], useFactory: (browser: BrowserPageReader) => browser.readPage },
  ]),
  new Logger('BrowserCheckWorker'),
);
