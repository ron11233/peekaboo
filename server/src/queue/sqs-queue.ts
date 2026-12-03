import { OnModuleDestroy } from '@nestjs/common';
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import type { QueueSettings } from './queue-settings.js';

// A request never hangs on the queue.
const SEND_TIMEOUT_MS = 5000;
// The call gets a little more time than the wait to answer.
const DEFAULT_LONG_POLL_SECONDS = 20;
const RECEIVE_EXTRA_MS = 10_000;

export interface Job {
  body: string;
  receipt: string;
}

// One SQS queue. The queues of the service extend it with a `send` for their own job.
export class SqsQueue implements OnModuleDestroy {
  private readonly client: SQSClient;

  // A poll that the client gave up on (a worker that is stopped) may still take the next job and hold
  // it for the visibility timeout, so a queue read by workers that restart often uses a short wait.
  constructor(
    private readonly settings: QueueSettings,
    private readonly longPollSeconds = DEFAULT_LONG_POLL_SECONDS,
  ) {
    this.client = new SQSClient({
      endpoint: settings.endpoint,
      // Queue URLs from LocalStack carry a public host name: keep calling the endpoint.
      useQueueUrlAsEndpoint: !settings.endpoint,
    });
  }

  // With a delay, the job can be received only that many seconds later.
  protected async sendBody(body: string, delaySeconds?: number): Promise<void> {
    await this.client.send(
      new SendMessageCommand({ QueueUrl: this.settings.queueUrl, MessageBody: body, DelaySeconds: delaySeconds }),
      { abortSignal: AbortSignal.timeout(SEND_TIMEOUT_MS) },
    );
  }

  // Waits up to the long poll time for one job. `stop` ends the wait early.
  async receive(stop: AbortSignal): Promise<Job | undefined> {
    const { Messages } = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: this.settings.queueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: this.longPollSeconds,
      }),
      { abortSignal: AbortSignal.any([stop, AbortSignal.timeout(this.longPollSeconds * 1000 + RECEIVE_EXTRA_MS)]) },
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
