// DB-independent liveness probe.
// Unlike GET /api/status, which runs db.command() + countDocuments() and
// returns 500 whenever MongoDB is unreachable, this handler touches no
// database, so a load balancer / orchestrator can tell "server up, DB down"
// apart from "server down".
export function healthHandler(req, res) {
  res.json({
    status: "ok",
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
}
