import { Logger } from '@nestjs/common';
import { BrowserPageReader } from './first-check/browser-page-reader.js';
import { browserRestartProvider } from './first-check/browser-restart-settings.js';
import { BrowserCheckQueue } from './scheduled-check/check-queues.js';
import { runCheckWorker } from './scheduled-check/run-check-worker.js';
import { CHECK_READING, type CheckReading } from './scheduled-check/scheduled-check.service.js';

// Takes browser-check jobs and reads their pages with a browser of its own.
await runCheckWorker(
  BrowserCheckQueue,
  [
    BrowserPageReader,
    browserRestartProvider(),
    {
      provide: CHECK_READING,
      inject: [BrowserPageReader],
      useFactory: (browser: BrowserPageReader): CheckReading => ({ method: 'browser', readPage: browser.readPage }),
    },
  ],
  new Logger('BrowserCheckWorker'),
);
