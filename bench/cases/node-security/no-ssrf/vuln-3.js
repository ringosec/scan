import http from 'node:http';
export const image = (request, cb) => http.get(request.params.target, cb);
