export const user = (req) => `query { user(id: "${req.query.id}") { name } }`;
