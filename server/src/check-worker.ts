import { Logger } from '@nestjs/common';
import { readPagePlain } from './first-check/read-page.js';
import { runJobWorker } from './jobs/run-job-worker.js';
import { pageCheckPool } from './tasks/page-check-pool.js';
import { PAGE_READER } from './tasks/page-check.task.js';

// The plain-check pool: runs page-check executions of Watches read with a plain request.
await runJobWorker('plain-check', pageCheckPool([{ provide: PAGE_READER, useValue: readPagePlain }]), new Logger('CheckWorker'));
