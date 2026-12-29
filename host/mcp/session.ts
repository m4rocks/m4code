/** How a session's agent starts m4code's own MCP server: the program, its arguments and its environment. */
export interface SessionTools {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly (readonly [name: string, value: string])[];
  /** Changes with the tools the server lists, for an agent that keeps an old list. */
  readonly revision: string;
}

/** One MCP server for `session/new` and `session/load`, in ACP's stdio form. */
export function stdioServer(name: string, tools: SessionTools): object {
  return { name, command: tools.command, args: tools.args, env: tools.env.map(([key, value]) => ({ name: key, value })) };
}
