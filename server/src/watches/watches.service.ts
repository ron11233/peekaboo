import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Watch } from './watch.entity.js';

export interface NewWatch {
  pageAddress: string;
  selector: string;
  alternativeSelectors: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class WatchesService {
  constructor(@InjectRepository(Watch) private readonly watches: Repository<Watch>) {}

  async create(userId: string, input: NewWatch): Promise<{ id: string }> {
    const { id } = await this.watches.save(this.watches.create({ ...input, userId }));
    return { id };
  }

  // Only the User's own Watch: another User's Watch is the same as no Watch.
  async find(userId: string, id: string): Promise<Watch | null> {
    // PostgreSQL would fail on text that is not a UUID.
    if (!UUID.test(id)) return null;
    return this.watches.findOneBy({ id, userId });
  }
}
