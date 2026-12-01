// Reads the settings of the first-check queue. An error names the setting but never shows a
// value. The AWS region and credentials are read by the AWS client from AWS_REGION,
// AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.
function webAddress(name: string, value: string): string {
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

export function readFirstCheckSettings(env: NodeJS.ProcessEnv) {
  const queueUrl = env.FIRST_CHECK_QUEUE_URL;
  if (!queueUrl?.trim()) {
    throw new Error('Setting FIRST_CHECK_QUEUE_URL is missing');
  }
  // Only local development sets an endpoint, to reach LocalStack instead of AWS.
  const endpoint = env.SQS_ENDPOINT?.trim() ? webAddress('SQS_ENDPOINT', env.SQS_ENDPOINT) : undefined;
  return { queueUrl: webAddress('FIRST_CHECK_QUEUE_URL', queueUrl), endpoint };
}

export type FirstCheckSettings = ReturnType<typeof readFirstCheckSettings>;
