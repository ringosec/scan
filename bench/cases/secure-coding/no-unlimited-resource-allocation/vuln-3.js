export const collect = (req) => {
  const out = [];
  for (let i = 0; i < req.query.n; i++) out.push(Buffer.alloc(1024));
  return out;
};
