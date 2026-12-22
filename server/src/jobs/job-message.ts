// What a queue carries: which execution, which attempt of it, and which step. A task can ask for a
// later step of the same attempt (a second look); a message of an older attempt is outdated.
export interface JobMessage {
  executionId: string;
  attempt: number;
  step?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isWhole = (value: unknown, min: number): value is number => Number.isInteger(value) && (value as number) >= min;

export function parseJobMessage(body: string): Required<JobMessage> | undefined {
  try {
    const { executionId, attempt, step } = JSON.parse(body);
    return typeof executionId === 'string' && UUID.test(executionId) && isWhole(attempt, 1) &&
      (step === undefined || isWhole(step, 1))
      ? { executionId, attempt, step: step ?? 1 }
      : undefined;
  } catch {
    return undefined;
  }
}
