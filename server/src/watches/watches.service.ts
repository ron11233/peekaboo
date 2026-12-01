import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FirstCheckQueue } from '../first-check/first-check-queue.js';
import { Watch } from './watch.entity.js';

export interface NewWatch {
  pageAddress: string;
  selector: string;
  alternativeSelectors: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class WatchesService {
  constructor(
    @InjectRepository(Watch) private readonly watches: Repository<Watch>,
    private readonly firstCheckQueue: FirstCheckQueue,
  ) {}

  async create(userId: string, input: NewWatch): Promise<{ id: string }> {
    const { id } = await this.watches.save(this.watches.create({ ...input, userId }));
    // Only after the Watch is saved, so that the worker always finds it. If this fails, the request
    // fails with 500 and the Pending Watch stays.
    await this.firstCheckQueue.send(id);
    return { id };
  }

  // Only the User's own Watch: another User's Watch is the same as no Watch.
  async find(userId: string, id: string): Promise<Watch | null> {
    // PostgreSQL would fail on text that is not a UUID.
    if (!UUID.test(id)) return null;
    return this.watches.findOneBy({ id, userId });
  }
}
