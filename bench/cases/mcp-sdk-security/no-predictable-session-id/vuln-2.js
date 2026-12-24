import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
let next = 0;
export const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => `session-${next++}` });
