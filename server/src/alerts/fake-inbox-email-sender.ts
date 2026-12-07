import { EmailSender, SEND_TIMEOUT_MS, type Email } from './email-sender.js';

// For tests and local development only: posts each email to the fake inbox.
export class FakeInboxEmailSender extends EmailSender {
  constructor(private readonly inboxUrl: string) {
    super();
  }

  async send(email: Email): Promise<void> {
    const response = await fetch(new URL('/messages', this.inboxUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(email),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error(`The fake inbox answered ${response.status}`);
    }
  }
}
