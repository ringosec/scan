import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
export class Provider {
  redirectToAuthorization(authorizationUrl) { window.open(authorizationUrl.href); }
}
