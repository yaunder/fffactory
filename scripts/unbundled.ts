/**
 * Modules every compiled executable leaves out of its bundle (`scripts/build.ts`): the optional
 * peers of fastmcp's schema converter (`xsschema`), each loaded only to convert a tool's
 * parameters written in that library's schemas. The foreman's tools take no parameters, so none
 * is ever loaded; bundling them would need them installed.
 */
// TODO(re-evaluate when a foreman tool takes parameters): keep only the peers its schemas do not use
export const UNBUNDLED: readonly string[] = ["@valibot/to-json-schema", "effect", "sury"];
