/**
 * The PWA, embedded into the binary as text. During development point
 * `[channels.web] app_dir` at src/channels/web/app to serve the files from
 * disk instead, so a tweak is a browser reload, not a rebuild.
 */
import indexHtml from "./app/index.html" with { type: "text" };
import appCss from "./app/app.css" with { type: "text" };
import hljsCss from "./app/hljs.css" with { type: "text" };
import manifest from "./app/manifest.webmanifest" with { type: "text" };
import icon from "./app/icon.svg" with { type: "text" };
// @ts-ignore -- text import of a browser script; bun inlines it as a string.
import appJs from "./app/app.js" with { type: "text" };
// @ts-ignore -- text import of a browser script; bun inlines it as a string.
import speechJs from "./app/speech.js" with { type: "text" };
// @ts-ignore -- text import of a browser script; bun inlines it as a string.
import swJs from "./app/sw.js" with { type: "text" };
// @ts-ignore -- text import of a browser script; bun inlines it as a string.
import vendorJs from "./app/vendor.js" with { type: "text" };

export const EMBEDDED_APP: Record<string, string> = {
  // Bun types *.html imports as an HTMLBundle; with type "text" it is a string.
  "index.html": indexHtml as unknown as string,
  "app.css": appCss,
  "hljs.css": hljsCss,
  "manifest.webmanifest": manifest,
  "icon.svg": icon,
  "app.js": appJs as string,
  "speech.js": speechJs as string,
  "sw.js": swJs as string,
  "vendor.js": vendorJs as string,
};
