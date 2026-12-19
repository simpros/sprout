// `bun run start` resolves this file directly; package scripts need a system
// shell, which the distroless runtime image does not ship.
import "./src/index.ts";
