export function apply(req) {
  const { name, value } = req.query;
  process.env[name] = value;
}
