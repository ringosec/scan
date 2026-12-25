import axios from 'axios';
import https from 'node:https';
export const get = (url) => axios.get(url, { httpsAgent: new https.Agent({ keepAlive: true, rejectUnauthorized: false }) });
