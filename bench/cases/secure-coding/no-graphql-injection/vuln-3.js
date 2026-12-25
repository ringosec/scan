import { gql } from 'graphql-tag';
import { graphql } from 'graphql';
export const run = (schema, req) => graphql({ schema, source: `mutation { rename(name: "${req.body.name}") { id } }` });
