const HOSTS = { eu: 'https://eu.example.com', us: 'https://us.example.com' };
export function region(req) {
  if (!Object.hasOwn(HOSTS, req.query.region)) throw new Error('region');
  return fetch(HOSTS[req.query.region]);
}
