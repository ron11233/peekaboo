// Why a Check could not read a value. Fixed codes, as stored in `failure_reason` and sent to clients.
export const FAILURE_REASONS = ['page_gone', 'blocked', 'unreachable', 'element_not_found', 'value_too_long', 'address_not_allowed', 'page_too_large'] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];
