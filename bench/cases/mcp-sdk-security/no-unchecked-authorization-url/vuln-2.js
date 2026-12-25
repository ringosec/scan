import { exec } from 'node:child_process';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
export const provider = {
  redirectToAuthorization(url) { exec(`open "${url}"`); },
};
