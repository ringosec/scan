export const item = (req) => fetch('https://api.example.com/items/' + encodeURIComponent(req.params.id));
