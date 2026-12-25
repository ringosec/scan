import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
export const shared = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
export const handler = (req, res) => shared.handleRequest(req, res, req.body);
