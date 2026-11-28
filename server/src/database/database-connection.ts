import { setTimeout as sleep } from 'node:timers/promises';
import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

const RETRY_DELAY_MS = 3000;

@Injectable()
export class DatabaseConnection implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseConnection.name);
  private readonly shutdown = new AbortController();

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  // Not awaited: the API must start listening while the database is unreachable.
  onApplicationBootstrap() {
    void this.connect();
  }

  onApplicationShutdown() {
    this.shutdown.abort();
  }

  // Never gives up: the database may return at any time.
  private async connect() {
    const { signal } = this.shutdown;
    while (!signal.aborted) {
      try {
        await this.dataSource.initialize();
        return;
      } catch (error) {
        this.logger.error(`Unable to connect to the database, retrying. ${error}`);
        await sleep(RETRY_DELAY_MS, undefined, { signal }).catch(() => {});
      }
    }
  }
}
