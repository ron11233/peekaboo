export interface Email {
  to: string;
  subject: string;
  html: string;
  text: string;
}

// How emails leave the service. A class, so that it can be injected.
export abstract class EmailSender {
  // Returns once the email is accepted. Throws if it is not, and gives up after a few seconds.
  abstract send(email: Email): Promise<void>;
}
