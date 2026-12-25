import yaml from 'js-yaml';
export const load = (req) => yaml.load(req.body, { schema: yaml.DEFAULT_FULL_SCHEMA });
