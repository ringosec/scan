export const body = (id) => JSON.stringify({ query: 'query User($id: ID!) { user(id: $id) { name } }', variables: { id } });
