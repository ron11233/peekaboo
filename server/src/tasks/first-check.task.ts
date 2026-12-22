import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { EntityManager, Repository } from 'typeorm';
import { BrowserPageReader } from '../first-check/browser-page-reader.js';
import type { TextResult } from '../first-check/page-text.js';
import { readPagePlain } from '../first-check/read-page.js';
import type { ExecutionContext, Outcome, TaskHandler } from '../jobs/task.js';
import { type ReadingMethod, Watch } from '../watches/watch.entity.js';
import { FIRST_CHECK_TASK, watchIdOf } from './task-ids.js';

type FirstResult = { watchId?: string; page?: TextResult; method?: ReadingMethod };

// The first Check of a new Watch. It tries a plain request, and the browser if the element is not
// there; the method is then fixed for the Watch. A page that gives no value is not retried: the
// reason is stored instead.
@Injectable()
export class FirstCheckTask implements TaskHandler<FirstResult> {
  readonly taskId = FIRST_CHECK_TASK;
  readonly retryDelays = [];
  private readonly logger = new Logger(FirstCheckTask.name);

  constructor(
    @InjectRepository(Watch) private readonly watches: Repository<Watch>,
    private readonly browser: BrowserPageReader,
  ) {}

  async execute({ params }: ExecutionContext): Promise<FirstResult> {
    const watchId = watchIdOf(params);
    if (!watchId) return {};
    const watch = await this.watches.findOneBy({ id: watchId });
    if (!watch) return {};
    // Already done, or confirmed: nothing to read.
    if (watch.status !== 'pending' || watch.observedValue !== null || watch.failureReason !== null) return { watchId };
    let method: ReadingMethod = 'plain';
    let page = await readPagePlain(watch.pageAddress, watch.selector);
    // No element, several, or one without text: a script may be what fills the page in.
    if (!page.ok && page.reason === 'element_not_found') {
      method = 'browser';
      page = await this.browser.readPage(watch.pageAddress, watch.selector);
    }
    if (!page.ok) {
      this.logger.warn(`First check of Watch ${watchId} gave no value, ${method} reading (${page.reason}): ${page.problem}`);
    }
    return { watchId, page, method };
  }

  // The first result wins, value or reason. The Watch may have changed while the page was read, so
  // the update checks it again. The method is saved only together with the first value.
  async complete(manager: EntityManager, _context: ExecutionContext, { watchId, page, method }: FirstResult): Promise<Outcome> {
    if (!watchId) return { status: 'cancelled' };
    if (page) {
      await manager
        .createQueryBuilder()
        .update(Watch)
        .set(page.ok ? { observedValue: page.text, readingMethod: method } : { failureReason: page.reason })
        .where('id = :id AND status = :status AND observed_value IS NULL AND failure_reason IS NULL', { id: watchId, status: 'pending' })
        .execute();
    }
    return { status: 'succeeded' };
  }
}
