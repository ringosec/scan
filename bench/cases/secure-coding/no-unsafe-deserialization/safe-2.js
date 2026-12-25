import yaml from 'js-yaml';
export const load = (text) => yaml.load(text, { schema: yaml.JSON_SCHEMA });
