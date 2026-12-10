import { readFile } from "node:fs/promises";

const contentDir = new URL("../../../src/entrypoints/content/", import.meta.url);

// image-rect.ts and the overlay-layout.ts it uses, as TypeScript to bundle with
// other content files. They sit in their own scope, so their helpers can share
// names with the files around them.
export async function imageRectSource() {
  const sources = await Promise.all(
    ["overlay-layout.ts", "image-rect.ts"].map((file) =>
      readFile(new URL(file, contentDir), "utf8"),
    ),
  );
  const body = sources
    .join("\n")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\n/gm, "")
    .replace(/^export /gm, "");
  return `const { renderedImageRect, visibleImageRect } = (() => {
${body}
return { renderedImageRect, visibleImageRect };
})();`;
}
