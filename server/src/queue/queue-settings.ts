// Reads the settings of one queue. An error names the setting but never shows a value. The AWS
// region and credentials are read by the AWS client from AWS_REGION, AWS_ACCESS_KEY_ID and
// AWS_SECRET_ACCESS_KEY.
export function webAddress(name: string, value: string): string {
  let protocol: string;
  try {
    protocol = new URL(value).protocol;
  } catch {
    protocol = '';
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(`Setting ${name} must be an http or https address`);
  }
  return value;
}

export function readQueueSettings(env: NodeJS.ProcessEnv, urlSetting: string) {
  const queueUrl = env[urlSetting];
  if (!queueUrl?.trim()) {
    throw new Error(`Setting ${urlSetting} is missing`);
  }
  // Only local development sets an endpoint, to reach LocalStack instead of AWS.
  const endpoint = env.SQS_ENDPOINT?.trim() ? webAddress('SQS_ENDPOINT', env.SQS_ENDPOINT) : undefined;
  return { queueUrl: webAddress(urlSetting, queueUrl), endpoint };
}

export type QueueSettings = ReturnType<typeof readQueueSettings>;
