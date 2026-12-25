import cp from 'node:child_process';
export const lookup = (req) => cp.exec(`nslookup ${req.query.domain}`);
