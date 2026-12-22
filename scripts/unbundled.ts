/**
 * Modules every compiled executable leaves out of its bundle (`scripts/build.ts`): the optional
 * peers of fastmcp's schema converter (`xsschema`), each loaded only to convert a tool's
 * parameters written in that library's schemas. The foreman's acting tools give theirs as a
 * Standard Schema of fffactory's own carrying its JSON Schema, which fastmcp reads as it is, and its
 * read-only tools take none, so none is ever loaded; bundling them would need them installed.
 */
export const UNBUNDLED: readonly string[] = ["@valibot/to-json-schema", "effect", "sury"];
