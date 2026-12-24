import open from 'open';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
export const provider = {
  redirectToAuthorization: async (authorizationUrl) => { await open(authorizationUrl.toString()); },
};
