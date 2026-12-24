import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
app.get('/sse', (req, res) => new SSEServerTransport('/messages', res));
