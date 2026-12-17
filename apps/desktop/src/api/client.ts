export const API_BASE = "http://127.0.0.1:3001";

export class ApiError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
        this.name = "ApiError";
    }
}

export const apiFetch = async <T>(path: string, init?: RequestInit): Promise<T> => {
    // Only declare a JSON body when there is one: Fastify rejects an empty body sent as application/json (400).
    const headers = new Headers(init?.headers);
    if (init?.body !== undefined && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
    }

    const res = await fetch(`${API_BASE}${path}`, {
        ...init,
        headers,
    });

    if (!res.ok) {
        const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
        throw new ApiError(res.status, body.error ?? `HTTP ${res.status}`);
    }

    return res.json() as Promise<T>;
};
