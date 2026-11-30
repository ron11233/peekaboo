// Reads the sign-in settings of the API. An error names the setting but never shows a value,
// so that secrets stay out of the logs.
export function readAuthSettings(env: NodeJS.ProcessEnv) {
  const required = (name: string): string => {
    const value = env[name];
    if (!value?.trim()) {
      throw new Error(`Setting ${name} is missing`);
    }
    return value;
  };

  const tokenSecret = required('AUTH_TOKEN_SECRET');
  if (tokenSecret.length < 32) {
    throw new Error('Setting AUTH_TOKEN_SECRET must be at least 32 characters');
  }

  // Test mode lets anyone sign in as anyone, so only an exact value turns it on.
  const testMode = env.TEST_MODE;
  if (testMode !== undefined && testMode !== 'true') {
    throw new Error('Setting TEST_MODE must be "true" or unset');
  }
  if (testMode && env.NODE_ENV === 'production') {
    throw new Error('Setting TEST_MODE is not allowed when NODE_ENV is "production"');
  }

  return { tokenSecret, googleClientId: required('GOOGLE_CLIENT_ID'), testMode: testMode === 'true' };
}
