import "./env.js";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import loadBalancer, {
    addServer,
    getHealthStatus,
    getMetrics,
    removeServer,
    stopHealthChecks
} from "./load-balancer.js";
import rateLimiter from "./rate-limiter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS || "12345";

function safeEqual(a, b) {
    const hashA = crypto.createHash("sha256").update(String(a)).digest();
    const hashB = crypto.createHash("sha256").update(String(b)).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

function adminAuth(req, res, next) {
    const header = req.headers.authorization || "";
    if (!header.startsWith("Basic ")) {
        res.setHeader("WWW-Authenticate", 'Basic realm="Load Balancer Admin"');
        return res.status(401).send("Authentication required");
    }

    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const sepIndex = decoded.indexOf(":");
    const user = sepIndex >= 0 ? decoded.slice(0, sepIndex) : "";
    const pass = sepIndex >= 0 ? decoded.slice(sepIndex + 1) : "";

    if (!safeEqual(user, ADMIN_USER) || !safeEqual(pass, ADMIN_PASS)) {
        res.setHeader("WWW-Authenticate", 'Basic realm="Load Balancer Admin"');
        return res.status(401).send("Invalid credentials");
    }

    return next();
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

const PORT = process.env.PORT || 3000;

app.get("/health", (req, res) => {
    res.json({ status: "ok", ...getHealthStatus() });
});

// Protected monitoring dashboard & dynamic server management routes
app.get("/admin", adminAuth, (req, res) => {
    res.sendFile(path.join(__dirname, "dashboard.html"));
});

const adminApi = express.Router();
adminApi.use(adminAuth);
adminApi.use(express.json());

adminApi.get("/metrics", (req, res) => {
    res.json(getMetrics());
});

adminApi.post("/servers", async (req, res) => {
    try {
        const result = await addServer(req.body?.url || "");
        if (!result.ok) {
            return res.status(result.status).json({ error: result.error });
        }
        return res.status(201).json(result);
    } catch (err) {
        return res.status(400).json({ error: err.message });
    }
});

adminApi.delete("/servers", (req, res) => {
    try {
        const result = removeServer(req.body?.url || "");
        if (!result.ok) {
            return res.status(result.status).json({ error: result.error });
        }
        return res.json(result);
    } catch (err) {
        return res.status(400).json({ error: err.message });
    }
});

app.use("/admin/api", adminApi);

// Rate-limit and proxy all remaining traffic to backend servers
app.use(rateLimiter, loadBalancer);

const server = app.listen(PORT, () => {
    console.log(`Load balancer started on port ${PORT}`);
});

function shutdown() {
    stopHealthChecks();
    server.close(() => {
        process.exit(0);
    });
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);