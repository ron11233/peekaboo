import { Logger } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BrowserPageReader } from './first-check/browser-page-reader.js';
import { browserRestartProvider } from './first-check/browser-restart-settings.js';
import { runJobWorker } from './jobs/run-job-worker.js';
import { TASK_HANDLERS } from './jobs/task.js';
import { FirstCheckTask } from './tasks/first-check.task.js';
import { Watch } from './watches/watch.entity.js';

// The first-check pool: runs the first-check executions, with a browser if needed.
await runJobWorker(
  'first-check',
  {
    imports: [TypeOrmModule.forFeature([Watch])],
    providers: [
      BrowserPageReader,
      browserRestartProvider(),
      FirstCheckTask,
      { provide: TASK_HANDLERS, inject: [FirstCheckTask], useFactory: (task: FirstCheckTask) => [task] },
    ],
  },
  new Logger('Worker'),
);
