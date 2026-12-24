export const user = (req) => fetch(`https://api.example.com/users/${encodeURIComponent(req.params.id)}`);
