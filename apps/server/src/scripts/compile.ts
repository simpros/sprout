import { compileAot } from "@prosen/kit-compile";

await compileAot({
  targets: [{ entry: "src/index.ts", outfile: "dist/sprout-server" }],
});
