import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import type { FirstCheckSettings } from './first-check-settings.js';

export const FIRST_CHECK_SETTINGS = 'FIRST_CHECK_SETTINGS';

// A request never hangs on the queue.
const SEND_TIMEOUT_MS = 5000;
// The worker waits this long for a job. The call gets a little more time to answer.
const LONG_POLL_SECONDS = 20;
const RECEIVE_TIMEOUT_MS = 30_000;

export interface Job {
  body: string;
  receipt: string;
}

// The first-check queue: one job per new Watch, {"watchId": "<uuid>"}.
@Injectable()
export class FirstCheckQueue implements OnModuleDestroy {
  private readonly client: SQSClient;

  constructor(@Inject(FIRST_CHECK_SETTINGS) private readonly settings: FirstCheckSettings) {
    this.client = new SQSClient({
      endpoint: settings.endpoint,
      // Queue URLs from LocalStack carry a public host name: keep calling the endpoint.
      useQueueUrlAsEndpoint: !settings.endpoint,
    });
  }

  async send(watchId: string): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.settings.queueUrl,
        MessageBody: JSON.stringify({ watchId }),
      }),
      { abortSignal: AbortSignal.timeout(SEND_TIMEOUT_MS) },
    );
  }

  // Waits up to 20 seconds for one job. `stop` ends the wait early.
  async receive(stop: AbortSignal): Promise<Job | undefined> {
    const { Messages } = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: this.settings.queueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: LONG_POLL_SECONDS,
      }),
      { abortSignal: AbortSignal.any([stop, AbortSignal.timeout(RECEIVE_TIMEOUT_MS)]) },
    );
    const message = Messages?.[0];
    return message?.ReceiptHandle ? { body: message.Body ?? '', receipt: message.ReceiptHandle } : undefined;
  }

  async delete(job: Job): Promise<void> {
    await this.client.send(
      new DeleteMessageCommand({ QueueUrl: this.settings.queueUrl, ReceiptHandle: job.receipt }),
      { abortSignal: AbortSignal.timeout(SEND_TIMEOUT_MS) },
    );
  }

  onModuleDestroy() {
    this.client.destroy();
  }
}
