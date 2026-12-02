import { NestFactory } from '@nestjs/core';
import { SchedulerModule } from './scheduler/scheduler.module.js';
import { SchedulerService } from './scheduler/scheduler.service.js';

// One scheduler run, then exit: `npm run scheduler:once`. For tests and operators.
const app = await NestFactory.createApplicationContext(SchedulerModule);
try {
  await app.get(SchedulerService).runOnce();
} finally {
  await app.close();
}
