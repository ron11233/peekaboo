import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { type ReadingMethod, Watch } from '../watches/watch.entity.js';
import { BrowserPageReader } from './browser-page-reader.js';
import { readPagePlain } from './read-page.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function watchIdOf(body: string): string | undefined {
  try {
    const { watchId } = JSON.parse(body);
    return typeof watchId === 'string' && UUID.test(watchId) ? watchId : undefined;
  } catch {
    return undefined;
  }
}

// Handles one first-check job. Kept apart from the polling loop, so that something else (a
// Lambda, later) can call it. Returns when the job is done and can be deleted: even when the page
// gave no value, because that is not retried: the reason is stored instead. Throws on our own errors, so that the job stays on
// the queue and comes back.
@Injectable()
export class FirstCheckService {
  private readonly logger = new Logger(FirstCheckService.name);

  constructor(
    @InjectRepository(Watch) private readonly watches: Repository<Watch>,
    private readonly browser: BrowserPageReader,
  ) {}

  async handle(body: string): Promise<void> {
    const watchId = watchIdOf(body);
    if (!watchId) {
      this.logger.warn('Dropped a job that has no valid watchId');
      return;
    }
    const watch = await this.watches.findOneBy({ id: watchId });
    if (!watch || watch.status !== 'pending' || watch.observedValue !== null || watch.failureReason !== null) {
      return;
    }
    let method: ReadingMethod = 'plain';
    let page = await readPagePlain(watch.pageAddress, watch.selector);
    // No element, several, or one without text: a script may be what fills the page in.
    if (!page.ok && page.reason === 'element_not_found') {
      method = 'browser';
      page = await this.browser.readPage(watch.pageAddress, watch.selector);
    }
    if (!page.ok) {
      this.logger.warn(`First check of Watch ${watchId} gave no value, ${method} reading (${page.reason}): ${page.problem}`);
      await this.storeFirstResult(watchId, { failureReason: page.reason });
      return;
    }
    // The method is fixed from here on: it is saved only together with the first value.
    await this.storeFirstResult(watchId, { observedValue: page.text, readingMethod: method });
  }

  // The first result wins, value or reason. The Watch may have changed while the page was read, so
  // the update checks it again.
  private async storeFirstResult(id: string, result: Partial<Pick<Watch, 'observedValue' | 'failureReason' | 'readingMethod'>>) {
    await this.watches
      .createQueryBuilder()
      .update()
      .set(result)
      .where('id = :id AND status = :status AND observed_value IS NULL AND failure_reason IS NULL', {
        id,
        status: 'pending',
      })
      .execute();
  }
}
