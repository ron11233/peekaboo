import type { Provider } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TASK_HANDLERS } from '../jobs/task.js';
import { Watch } from '../watches/watch.entity.js';
import { CHECK_RETRY_DELAYS, readCheckRetryDelays } from './check-retry-settings.js';
import { PageCheckTask } from './page-check.task.js';
import { readSecondLookDelay, SECOND_LOOK_DELAY } from './second-look-settings.js';

// What a pool of check workers needs to run page-check executions. `reader` provides PAGE_READER.
export const pageCheckPool = (reader: Provider[]) => ({
  imports: [TypeOrmModule.forFeature([Watch])],
  providers: [
    ...reader,
    PageCheckTask,
    { provide: SECOND_LOOK_DELAY, useValue: readSecondLookDelay(process.env) },
    { provide: CHECK_RETRY_DELAYS, useValue: readCheckRetryDelays(process.env) },
    { provide: TASK_HANDLERS, inject: [PageCheckTask], useFactory: (task: PageCheckTask) => [task] },
  ],
});
