// Per client IP, per Worker isolate.
const requests = new Map<string, number[]>();

export function checkRateLimit(ip: string): boolean {
	const now = Date.now();
	const recent = (requests.get(ip) ?? []).filter((time) => now - time < 60_000);
	requests.set(ip, recent);
	if (recent.length >= 30) return false;
	recent.push(now);
	return true;
}
