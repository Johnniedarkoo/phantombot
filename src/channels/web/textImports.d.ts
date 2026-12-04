/**
 * `import s from "x.css" with { type: "text" }` — bun inlines the file as a
 * string (also in a compiled binary). Used by src/channels/web/assets.ts.
 */
declare module "*.css" {
  const text: string;
  export default text;
}
declare module "*.webmanifest" {
  const text: string;
  export default text;
}
declare module "*.svg" {
  const text: string;
  export default text;
}
