const WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 60_000;
const MAX_REQUESTS = Number(process.env.RATE_LIMIT_MAX) || 100;

const clients = new Map();

// Periodically prune expired client windows to prevent unbounded memory growth.
const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of clients.entries()) {
        if (now >= entry.resetAt) {
            clients.delete(key);
        }
    }
}, WINDOW_MS);
cleanupTimer.unref();

/**
 * In-memory fixed-window rate limiter middleware keyed by client IP.
 */
export default function rateLimiter(req, res, next) {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    let entry = clients.get(ip);

    if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + WINDOW_MS };
        clients.set(ip, entry);
    }

    entry.count += 1;

    const remaining = Math.max(0, MAX_REQUESTS - entry.count);
    const resetSeconds = Math.ceil((entry.resetAt - now) / 1000);

    res.setHeader("X-RateLimit-Limit", MAX_REQUESTS);
    res.setHeader("X-RateLimit-Remaining", remaining);
    res.setHeader("X-RateLimit-Reset", Math.ceil(entry.resetAt / 1000));

    if (entry.count > MAX_REQUESTS) {
        res.setHeader("Retry-After", resetSeconds);
        return res.status(429).json({
            error: "Too Many Requests",
            retryAfterSeconds: resetSeconds
        });
    }

    return next();
}
