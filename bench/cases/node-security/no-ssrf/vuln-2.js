import axios from 'axios';
export const hook = (req) => axios.post(req.body.callbackUrl, { ok: true });
