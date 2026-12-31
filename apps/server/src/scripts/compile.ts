import { sproutVersion } from "../libs/telemetry/payload.ts";

const result = await Bun.build({
  entrypoints: ["src/index.ts"],
  target: "bun",
  minify: {
    whitespace: true,
    syntax: true,
    identifiers: false,
    keepNames: true,
  },
  compile: { aot: true, outfile: "dist/sprout-server" },
  define: {
    __SPROUT_VERSION__: JSON.stringify(sproutVersion()),
  },
});

if (!result.success) {
  for (const log of result.logs) console.error(log.message);
  throw new Error("Bun.build failed");
}
