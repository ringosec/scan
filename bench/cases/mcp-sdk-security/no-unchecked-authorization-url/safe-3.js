import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
export const provider = {
  redirectToAuthorization(url) { console.error(`Open this URL to sign in: ${url}`); },
};
