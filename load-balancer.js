import { createProxyMiddleware } from "http-proxy-middleware";

function normalizeServerUrl(rawUrl) {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("Server URL must use http or https");
    }
    return parsed.origin;
}

const servers = (process.env.SERVERS || "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean)
    .map(normalizeServerUrl);

if (servers.length === 0) {
    throw new Error("SERVERS is not set in .env");
}

const PROXY_TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS) || 30_000;
const HEALTH_CHECK_INTERVAL_MS = Number(process.env.HEALTH_CHECK_INTERVAL_MS) || 30_000;
const HEALTH_CHECK_PATH = process.env.HEALTH_CHECK_PATH || "/";

let currentServer = 0;

const startedAt = Date.now();
const serverStats = new Map();

function createServerStat(healthy = true) {
    return {
        healthy,
        requests: 0,
        errors: 0,
        activeConnections: 0,
        totalLatencyMs: 0,
        lastCheckedAt: null
    };
}

for (const server of servers) {
    serverStats.set(server, createServerStat(true));
}

function getHealthyServers() {
    return servers.filter((s) => serverStats.get(s)?.healthy);
}

/**
 * Checks a single backend server and updates its health status.
 * Treats any non-5xx HTTP response as reachable so backends without a "/" route still pass.
 */
async function checkServer(server) {
    const stat = serverStats.get(server);
    if (!stat) return;

    const wasHealthy = stat.healthy;
    let healthy = false;
    try {
        const res = await fetch(`${server}${HEALTH_CHECK_PATH}`, {
            signal: AbortSignal.timeout(5000)
        });
        healthy = res.status < 500;
    } catch {
        healthy = false;
    }

    stat.healthy = healthy;
    stat.lastCheckedAt = new Date().toISOString();

    if (wasHealthy && !healthy) {
        console.warn(`Server marked unhealthy: ${server}`);
    } else if (!wasHealthy && healthy) {
        console.log(`Server recovered: ${server}`);
    }
}

async function checkServers() {
    await Promise.all(servers.map(checkServer));
}

const healthCheckTimer = setInterval(checkServers, HEALTH_CHECK_INTERVAL_MS);
healthCheckTimer.unref();

export function stopHealthChecks() {
    clearInterval(healthCheckTimer);
}

export function getHealthStatus() {
    const healthy = getHealthyServers();
    return {
        total: servers.length,
        healthy,
        unhealthy: servers.filter((s) => !healthy.includes(s))
    };
}

export async function addServer(rawUrl) {
    const url = normalizeServerUrl(rawUrl);
    if (servers.includes(url)) {
        return { ok: false, status: 409, error: "Server already registered" };
    }
    servers.push(url);
    serverStats.set(url, createServerStat(true));
    await checkServer(url);
    console.log(`Server added dynamically: ${url}`);
    return { ok: true, server: url };
}

export function removeServer(rawUrl) {
    const url = normalizeServerUrl(rawUrl);
    const index = servers.indexOf(url);
    if (index === -1) {
        return { ok: false, status: 404, error: "Server not found" };
    }
    if (servers.length <= 1) {
        return { ok: false, status: 400, error: "Cannot remove the last backend server" };
    }
    servers.splice(index, 1);
    serverStats.delete(url);
    currentServer = currentServer % servers.length;
    console.log(`Server removed dynamically: ${url}`);
    return { ok: true, server: url };
}

export function getMetrics() {
    let totalRequests = 0;
    let totalErrors = 0;
    let activeConnections = 0;
    let totalLatencyMs = 0;

    const backends = servers.map((url) => {
        const s = serverStats.get(url) || createServerStat(false);
        totalRequests += s.requests;
        totalErrors += s.errors;
        activeConnections += s.activeConnections;
        totalLatencyMs += s.totalLatencyMs;

        return {
            url,
            healthy: s.healthy,
            requests: s.requests,
            errors: s.errors,
            errorRate: s.requests > 0 ? Number(((s.errors / s.requests) * 100).toFixed(2)) : 0,
            activeConnections: s.activeConnections,
            avgLatencyMs: s.requests > 0 ? Number((s.totalLatencyMs / s.requests).toFixed(1)) : 0,
            lastCheckedAt: s.lastCheckedAt
        };
    });

    return {
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        totalRequests,
        totalErrors,
        errorRate: totalRequests > 0 ? Number(((totalErrors / totalRequests) * 100).toFixed(2)) : 0,
        activeConnections,
        avgLatencyMs: totalRequests > 0 ? Number((totalLatencyMs / totalRequests).toFixed(1)) : 0,
        healthyCount: backends.filter((b) => b.healthy).length,
        totalBackends: backends.length,
        backends
    };
}

function getNextServer() {
    const healthy = getHealthyServers();
    const pool = healthy.length > 0 ? healthy : servers;
    const server = pool[currentServer % pool.length];
    currentServer = (currentServer + 1) % pool.length;
    return server;
}

const loadBalancer = createProxyMiddleware({
    target: servers[0],
    changeOrigin: true,
    xfwd: true,
    ws: true,
    proxyTimeout: PROXY_TIMEOUT_MS,
    router: (req) => {
        const target = getNextServer();
        const stat = serverStats.get(target);
        if (stat) {
            stat.requests += 1;
            stat.activeConnections += 1;
        }
        req._lbTarget = target;
        req._lbStart = performance.now();
        console.log(`Forwarding request to ${target}`);
        return target;
    },
    on: {
        proxyRes: (proxyRes, req, res) => {
            let recorded = false;
            const finalize = () => {
                if (recorded) return;
                recorded = true;
                const stat = serverStats.get(req._lbTarget);
                if (!stat) return;
                stat.activeConnections = Math.max(0, stat.activeConnections - 1);
                stat.totalLatencyMs += performance.now() - req._lbStart;
                if (proxyRes.statusCode >= 500) {
                    stat.errors += 1;
                }
            };
            res.once("finish", finalize);
            res.once("close", finalize);
        },
        error: (err, req, res) => {
            console.error("Proxy error:", err.message);
            const stat = serverStats.get(req._lbTarget);
            if (stat) {
                stat.activeConnections = Math.max(0, stat.activeConnections - 1);
                stat.errors += 1;
                if (req._lbStart) {
                    stat.totalLatencyMs += performance.now() - req._lbStart;
                }
            }
            if (typeof res.status === "function" && !res.headersSent) {
                res.status(502).json({ error: "Bad Gateway" });
            }
        }
    }
});

export default loadBalancer;