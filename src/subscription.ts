import type { Msg, Tool } from "./provider";

export const socketPath = "/run/rupture/account.sock";
export const defaultPlanModel = "chatgpt/auto";
export type PlanRequest = {
	id: string;
	system: string;
	messages: Msg[];
	tools: Tool[];
};
export type PlanResult = { message: Msg; tokens: number; cost: number };
export type PlanStatus = { state: string; label?: string; models: string[] };

export async function planStatus(
	discover = false,
	socket = process.env.RUPTURE_ACCOUNT_SOCKET,
): Promise<PlanStatus> {
	if (!socket) return { state: "signed-out", models: [] };
	try {
		const res = await fetch(
			"http://localhost/" + (discover ? "models" : "status"),
			{ unix: socket, signal: AbortSignal.timeout(discover ? 25000 : 2500) },
		);
		if (res.ok) return (await res.json()) as PlanStatus;
	} catch {}
	return { state: "unavailable", models: [] };
}

export async function planStream(
	request: PlanRequest,
	signal: AbortSignal,
	delta: (text: string) => void,
	socket = process.env.RUPTURE_ACCOUNT_SOCKET,
): Promise<PlanResult> {
	if (!socket) throw Error("ChatGPT not connected. Run rupture login.");
	const res = await fetch("http://localhost/stream", {
		unix: socket,
		method: "POST",
		body: JSON.stringify(request),
		signal,
	});
	if (!res.ok || !res.body)
		throw Error("ChatGPT unavailable. Check rupture login status.");
	const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
	let buf = "";
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buf += value;
			while (buf.includes("\n")) {
				const i = buf.indexOf("\n");
				const event = JSON.parse(buf.slice(0, i));
				buf = buf.slice(i + 1);
				if (typeof event.delta === "string") delta(event.delta);
				else if (event.result) return event.result;
				else throw Error(event.error || "ChatGPT request failed");
			}
		}
		throw Error("Incomplete ChatGPT response");
	} finally {
		await reader.cancel().catch(() => {});
	}
}
