import { Logger } from '@nestjs/common';
import { createAddressGuard, readAllowedInternalHosts } from './address-guard.js';

// Read when first imported, so that a service that uses it refuses to start on a bad setting.
const allowed = readAllowedInternalHosts(process.env);
if (allowed.size > 0) {
  new Logger('AddressGuard').warn(
    `ALLOWED_INTERNAL_HOSTS is set: internal addresses are allowed for ${[...allowed].join(', ')}. For tests only.`,
  );
}

export const addressGuard = createAddressGuard(allowed);
