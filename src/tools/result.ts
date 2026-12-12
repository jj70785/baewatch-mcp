import { errorText } from "../core/types.js";

/** Run a tool and turn its text, or its error, into an MCP result. */
export async function reply(fn: () => string | Promise<string>) {
  try {
    return { content: [{ type: "text" as const, text: await fn() }] };
  } catch (e) {
    return { content: [{ type: "text" as const, text: `Error: ${errorText(e)}` }], isError: true };
  }
}
