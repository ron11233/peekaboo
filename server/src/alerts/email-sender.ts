export interface Email {
  to: string;
  subject: string;
  html: string;
  text: string;
}

// How long a send may take. A hung service must not hold the sender's transaction open: the database
// ends it after 30 seconds.
export const SEND_TIMEOUT_MS = 5000;

// How emails leave the service. A class, so that it can be injected.
export abstract class EmailSender {
  // Returns once the email is accepted. Throws if it is not, and gives up after a few seconds.
  abstract send(email: Email): Promise<void>;
}
