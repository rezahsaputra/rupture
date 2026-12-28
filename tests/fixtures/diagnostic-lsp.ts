let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
	while (true) {
		const split = buffer.indexOf("\r\n\r\n");
		if (split < 0) return;
		const length = Number(
			/Content-Length:\s*(\d+)/i.exec(
				buffer.subarray(0, split).toString(),
			)?.[1],
		);
		if (!Number.isFinite(length) || buffer.length < split + 4 + length) return;
		const message = JSON.parse(
			buffer.subarray(split + 4, split + 4 + length).toString(),
		);
		buffer = buffer.subarray(split + 4 + length);
		if (message.method === "initialize")
			send({
				jsonrpc: "2.0",
				id: message.id,
				result: { capabilities: { textDocumentSync: 1 } },
			});
		else if (message.method === "textDocument/diagnostic")
			send({
				jsonrpc: "2.0",
				id: message.id,
				error: { code: -32601, message: "pull diagnostics unsupported" },
			});
		else if (
			message.method === "textDocument/didOpen" ||
			message.method === "textDocument/didChange"
		) {
			const uri = message.params.textDocument.uri;
			setTimeout(
				() =>
					send({
						jsonrpc: "2.0",
						method: "textDocument/publishDiagnostics",
						params: {
							uri,
							diagnostics: [{ message: "fixture diagnostic", severity: 1 }],
						},
					}),
				75,
			);
		}
	}
});

function send(message: unknown) {
	const body = Buffer.from(JSON.stringify(message));
	process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
	process.stdout.write(body);
}
