import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

const app = await NestFactory.create(AppModule, {
  // While stopping, answer new requests with 503 and close their connection. Otherwise a client
  // that keeps reusing a connection keeps the old API alive, and a restart never finishes.
  return503OnClosing: true,
});
app.enableShutdownHooks();
await app.listen(3000);
