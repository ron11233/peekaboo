import { Logger } from '@nestjs/common';
import { readPagePlain } from './first-check/read-page.js';
import { PlainCheckQueue } from './scheduled-check/check-queues.js';
import { runCheckWorker } from './scheduled-check/run-check-worker.js';
import { CHECK_READING, type CheckReading } from './scheduled-check/scheduled-check.service.js';

// Takes plain-check jobs and reads their pages with a plain request.
const reading: CheckReading = { method: 'plain', readPage: readPagePlain };
await runCheckWorker(PlainCheckQueue, [{ provide: CHECK_READING, useValue: reading }], new Logger('CheckWorker'));
