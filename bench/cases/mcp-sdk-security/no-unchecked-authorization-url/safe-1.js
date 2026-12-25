import open from 'open';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
export const provider = {
  async redirectToAuthorization(authorizationUrl) {
    if (authorizationUrl.protocol !== 'https:') throw new Error('scheme');
    await open(authorizationUrl.toString());
  },
};
