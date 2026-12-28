import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const server = new McpServer({ name: "fixture", version: "1.0.0" });
server.registerTool(
	"echo",
	{ inputSchema: { value: z.string() } },
	async ({ value }) => ({ content: [{ type: "text", text: value }] }),
);
server.registerTool("environment", { inputSchema: z.object({}) }, async () => ({
	content: [
		{
			type: "text" as const,
			text: process.env.INTEGRATION_FIXTURE ?? "missing",
		},
	],
}));
await server.connect(new StdioServerTransport());
