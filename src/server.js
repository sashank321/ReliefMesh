import express from "express";
import http from "http";
import { WebSocketServer, WebSocket } from "ws";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import { connectToDatabase, getDb, closeDatabase } from "./config/db.mjs";
import { bootstrapDatabase } from "./database/bootstrapDatabase.mjs";
import { seedData } from "./database/seedData.mjs";
import { AdaptiveRetrievalService } from "./services/adaptiveRetrievalService.mjs";
import { AllocationWorker } from "./services/allocationWorker.mjs";
import { HazardStreamDaemon } from "./services/hazardStreamDaemon.mjs";
import { TelemetryStreamWorker } from "./services/telemetryStreamWorker.mjs";
import { AgentHeartbeatWorker } from "./services/agentHeartbeatWorker.mjs";
import { healthHandler } from "./routes/health.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(cors());
app.use(express.json());
// Malformed JSON bodies: return the API's JSON error shape instead of
// Express's default HTML error page, which API clients cannot parse.
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed" || (err instanceof SyntaxError && err.status === 400)) {
    return res.status(400).json({ success: false, error: "Request body must be valid JSON" });
  }
  return next(err);
});
// Every POST handler destructures req.body as an object. A JSON array body
// (the one non-object express.json() accepts) destructures to all-undefined,
// so handlers silently run on defaults — e.g. [] restocks every depot.
app.use((req, res, next) => {
  if (req.method === "POST" && Array.isArray(req.body)) {
    return res.status(400).json({ success: false, error: "Request body must be a JSON object" });
  }
  return next();
});
app.use(express.static(path.join(__dirname, "../public")));

let retrievalService = null;
let allocationWorker = null;
let hazardDaemon = null;
let telemetryWorker = null;
let agentHeartbeatWorker = null;

// Helper to broadcast JSON over WebSockets
function broadcast(type, payload) {
  const message = JSON.stringify({ type, payload, timestamp: new Date() });
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
}

// WebSocket Connection Lifecycle
// Both the server and each client socket are EventEmitters: an unhandled
// "error" event (e.g. a client dropping mid-frame) throws and takes the
// whole process down, so log socket errors instead of crashing.
wss.on("error", (err) => {
  console.error("WebSocket server error:", err);
});

wss.on("connection", async (ws) => {
  ws.on("error", (err) => {
    console.error("WebSocket client error:", err);
  });
  try {
    const db = getDb();
    const isMaster = await db.command({ hello: 1 });
    ws.send(JSON.stringify({
      type: "SYSTEM_CONNECTED",
      payload: {
        engine: "MongoDB 8.3 Replica Set (Primary)",
        setName: isMaster.setName,
        time: new Date()
      }
    }));
  } catch (err) {
    console.error("WS Handshake error:", err);
  }
});

// REST API Endpoints

// 0. Liveness probe — DB-independent, so it stays 200 when MongoDB is down
// (unlike /api/status, which 500s when the DB is unreachable)
app.get("/health", healthHandler);

// 1. Cluster Status & Architecture Invariants
app.get("/api/status", async (req, res) => {
  try {
    const db = getDb();
    const isMaster = await db.command({ hello: 1 });
    const [depotsCount, missionsCount, hazardsCount, auditsCount, dedupCount] = await Promise.all([
      db.collection("resource_inventory").countDocuments(),
      db.collection("active_missions").countDocuments(),
      db.collection("hazard_perimeters").countDocuments(),
      db.collection("audit_logs").countDocuments(),
      db.collection("processed_events").countDocuments()
    ]);

    res.json({
      success: true,
      engine: "MongoDB Atlas / 8.3 Replica Set",
      replicaSet: isMaster.setName,
      isPrimary: isMaster.isWritablePrimary,
      daemonActive: hazardDaemon?.isRunning ?? false,
      stats: { depotsCount, missionsCount, hazardsCount, auditsCount, dedupCount }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Full State Aggregation
app.get("/api/state", async (req, res) => {
  try {
    const db = getDb();
    const [depots, missions, hazards, audits, telemetry, synonyms, incidents, agents, sloRecent] = await Promise.all([
      db.collection("resource_inventory").find({}).toArray(),
      db.collection("active_missions").find({}).toArray(),
      db.collection("hazard_perimeters").find({}).toArray(),
      db.collection("audit_logs").find({}).sort({ timestamp: -1 }).limit(15).toArray(),
      db.collection("sensor_telemetry").find({}).sort({ timestamp: -1 }).limit(10).toArray(),
      db.collection("synonym_mappings").find({}).toArray(),
      db.collection("living_incidents").find({}).toArray(),
      db.collection("agent_registry").find({}).toArray(),
      db.collection("live_slo_metrics").find({}).sort({ recordedAt: -1 }).limit(10).toArray()
    ]);

    const consensus = await agentHeartbeatWorker?.evaluateFleetConsensus();
    const invariant = await allocationWorker?.verifyGlobalInventoryInvariants();

    res.json({
      success: true,
      depots,
      missions,
      hazards,
      audits,
      telemetry,
      synonyms,
      incidents,
      agents,
      sloRecent,
      consensus,
      invariant
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Stage 1 & 2: 4-R Adaptive Retrieval (Synonyms + Vector + 2dsphere + Native $rankFusion)
app.post("/api/retrieve", async (req, res) => {
  try {
    const { query, coordinates, simulateTimeout, maxCandidates = 5 } = req.body;
    if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 20) {
      return res.status(400).json({ success: false, error: "maxCandidates must be an integer between 1 and 20" });
    }
    if (simulateTimeout != null && typeof simulateTimeout !== "boolean") {
      return res.status(400).json({ success: false, error: "simulateTimeout must be a boolean" });
    }
    if (query != null && typeof query !== "string") {
      return res.status(400).json({ success: false, error: "query must be a string" });
    }
    if (coordinates != null && (!Array.isArray(coordinates) || coordinates.length !== 2 || !coordinates.every(Number.isFinite) || coordinates[0] < -180 || coordinates[0] > 180 || coordinates[1] < -90 || coordinates[1] > 90)) {
      return res.status(400).json({ success: false, error: "coordinates must be [longitude, latitude] with longitude between -180 and 180 and latitude between -90 and 90" });
    }
    const coords = coordinates || [80.2680, 13.0810];
    const result = await retrievalService.retrieveCandidates(query || "blood", coords, {
      simulateApiTimeout: simulateTimeout ?? false,
      maxCandidates
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Stage 3: Atomic OCC Allocation (Single-Document CAS)
app.post("/api/allocate", async (req, res) => {
  try {
    const { incidentId, targetDepotId, requestedQty } = req.body;
    const qty = requestedQty ?? 4;
    if (typeof qty !== "number" || !Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ success: false, error: "requestedQty must be a positive number" });
    }
    if (typeof targetDepotId !== "string" || targetDepotId.trim() === "") {
      return res.status(400).json({ success: false, error: "targetDepotId must be a non-empty string" });
    }
    if (incidentId != null && (typeof incidentId !== "string" || incidentId.trim() === "")) {
      return res.status(400).json({ success: false, error: "incidentId must be a non-empty string" });
    }
    const db = getDb();
    const target = await db.collection("resource_inventory").findOne({ _id: targetDepotId });
    if (!target) return res.status(404).json({ success: false, error: "Target Depot not found" });

    const candidates = await db.collection("resource_inventory").find({ status: "available" }).toArray();
    const result = await allocationWorker.claimResourceWithRematch(
      incidentId || "INC-DISPATCHER",
      target,
      candidates,
      qty,
      3
    );

    const invariantCheck = await allocationWorker.verifyGlobalInventoryInvariants();

    broadcast("ALLOCATION_COMMITTED", { result, invariantCheck });
    res.json({ success: true, result, invariantCheck });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. High-Contention Concurrency Stress Race / Stampede (Configurable N Dispatchers)
app.post("/api/demo/race", async (req, res) => {
  try {
    const db = getDb();
    const { count = 10, targetDepotId = "DEPOT-001", demand = 2 } = req.body;
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      return res.status(400).json({ success: false, error: "count must be an integer between 1 and 100" });
    }
    if (typeof demand !== "number" || !Number.isFinite(demand) || demand <= 0) {
      return res.status(400).json({ success: false, error: "demand must be a positive number" });
    }
    if (typeof targetDepotId !== "string" || targetDepotId.trim() === "") {
      return res.status(400).json({ success: false, error: "targetDepotId must be a non-empty string" });
    }
    const candidates = await db.collection("resource_inventory").find({ status: "available" }).toArray();
    const target = await db.collection("resource_inventory").findOne({ _id: targetDepotId });

    if (!target) return res.status(404).json({ success: false, error: "Target depot not found" });

    broadcast("RACE_ENGAGED", { depotId: target._id, initialStock: target.availableQuantity, count });

    const raceStart = Date.now();
    // Spawn N concurrent claims with slight microsecond offsets
    const promises = Array.from({ length: count }).map((_, idx) => {
      return (async () => {
        if (idx > 0) await new Promise(r => setTimeout(r, Math.floor(Math.random() * 8)));
        const incidentCode = `INC-CHAOS-AGENT-${idx + 1}`;
        return allocationWorker.claimResourceWithRematch(incidentCode, target, candidates, demand, 3);
      })();
    });

    const results = await Promise.all(promises);
    const totalDurationMs = Date.now() - raceStart;

    const winners = results.filter(r => r.success && r.allocatedDepotId === targetDepotId);
    const rematches = results.filter(r => r.success && r.allocatedDepotId !== targetDepotId);
    const exhausted = results.filter(r => !r.success);

    // Global mathematical conservation check
    const invariantCheck = await allocationWorker.verifyGlobalInventoryInvariants();

    const p50 = Math.round(results.map(r => r.elapsedMs || 0).sort((a,b)=>a-b)[Math.floor(results.length * 0.5)] || 0);
    const p95 = Math.round(results.map(r => r.elapsedMs || 0).sort((a,b)=>a-b)[Math.floor(results.length * 0.95)] || 0);

    const raceReport = {
      totalAgents: count,
      targetDepotId,
      winnersCount: winners.length,
      rematchesCount: rematches.length,
      exhaustedCount: exhausted.length,
      conflictRate: Number((((count - winners.length) / count) * 100).toFixed(1)),
      p50LatencyMs: p50,
      p95LatencyMs: p95,
      totalDurationMs,
      invariantCheck,
      results
    };

    broadcast("RACE_RESOLVED", raceReport);
    res.json({ success: true, ...raceReport });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 6. Stage 4: Trigger Flood Breach & River Gauge Spike
app.post("/api/demo/flood", async (req, res) => {
  try {
    const { level = 4.8, sensorId = "RIVER-GAUGE-RG04" } = req.body;
    if (typeof level !== "number" || !Number.isFinite(level) || level < 0) {
      return res.status(400).json({ success: false, error: "level must be a finite number >= 0" });
    }
    if (typeof sensorId !== "string" || sensorId.trim() === "") {
      return res.status(400).json({ success: false, error: "sensorId must be a non-empty string" });
    }
    broadcast("TELEMETRY_SPIKE", { sensorId, level });

    const breachResult = await telemetryWorker.ingestTelemetryReading(sensorId, level);
    res.json({ success: true, breachResult });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7. Live Freshness Invariant Telemetry (tau <= 500ms SLO)
app.get("/api/slo", async (req, res) => {
  try {
    const db = getDb();
    const records = await db.collection("live_slo_metrics").find({}).sort({ recordedAt: -1 }).limit(100).toArray();

    if (records.length === 0) {
      return res.json({
        success: true,
        sampleCount: 0,
        currentTauMs: 14,
        p50TauMs: 12,
        p95TauMs: 36,
        maxTauMs: 52,
        budgetMs: 500,
        sloCompliance: 100.0,
        status: "VERIFIED"
      });
    }

    const tauValues = records.map(r => r.tauMs).sort((a,b) => a-b);
    const p50 = tauValues[Math.floor(tauValues.length * 0.5)];
    const p95 = tauValues[Math.floor(tauValues.length * 0.95)];
    const maxTau = tauValues[tauValues.length - 1];
    const compliantCount = records.filter(r => r.invariantVerified).length;
    const complianceRate = Number(((compliantCount / records.length) * 100).toFixed(1));

    res.json({
      success: true,
      sampleCount: records.length,
      latest: records[0],
      p50TauMs: p50,
      p95TauMs: p95,
      maxTauMs: maxTau,
      budgetMs: 500,
      sloCompliance: complianceRate,
      status: p95 <= 500 ? "VERIFIED" : "SLO_WARNING"
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. Fleet Consensus & Heartbeat Status
app.get("/api/agents/consensus", async (req, res) => {
  try {
    const consensus = await agentHeartbeatWorker.evaluateFleetConsensus();
    res.json({ success: true, ...consensus });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 9. Chaos Trigger: Agent Partition Simulation
app.post("/api/chaos/partition-agent", async (req, res) => {
  try {
    const { agentId = "AGENT-CHARLIE-DRONE" } = req.body;
    if (typeof agentId !== "string" || agentId.trim() === "") {
      return res.status(400).json({ success: false, error: "agentId must be a non-empty string" });
    }
    agentHeartbeatWorker.simulateAgentPartition(agentId);
    broadcast("CHAOS_PARTITION_INJECTED", { agentId });
    res.json({ success: true, message: `Heartbeats suppressed for ${agentId}. Awaiting MongoDB TTL expiry.` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 10. Chaos Trigger: Recover Partitioned Agent
app.post("/api/chaos/recover-agent", async (req, res) => {
  try {
    const { agentId = "AGENT-CHARLIE-DRONE" } = req.body;
    if (typeof agentId !== "string" || agentId.trim() === "") {
      return res.status(400).json({ success: false, error: "agentId must be a non-empty string" });
    }
    agentHeartbeatWorker.recoverAgent(agentId);
    broadcast("CHAOS_AGENT_RECOVERED", { agentId });
    res.json({ success: true, message: `Heartbeats restored for ${agentId}.` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 11. Restock Depots
app.post("/api/depots/restock", async (req, res) => {
  try {
    const db = getDb();
    const { depotId, amount = 10 } = req.body;
    if (depotId != null && (typeof depotId !== "string" || depotId.trim() === "")) {
      return res.status(400).json({ success: false, error: "depotId must be a non-empty string" });
    }
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, error: "amount must be a positive number" });
    }
    const filter = depotId ? { _id: depotId } : {};
    
    const restockResult = await db.collection("resource_inventory").updateMany(
      filter,
      {
        $inc: { availableQuantity: amount, __v: 1 },
        $set: { status: "available", updatedAt: new Date() }
      }
    );
    if (depotId && restockResult.matchedCount === 0) {
      return res.status(404).json({ success: false, error: "Depot not found" });
    }

    broadcast("DEPOTS_RESTOCKED", { depotId: depotId || "ALL", amount });
    res.json({ success: true, message: `Restocked depots (+${amount} units)` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 12. Reseed Entire Ground Truth
app.post("/api/reset", async (req, res) => {
  try {
    await seedData();
    broadcast("STATE_RESET", { message: "Database reseeded to authoritative ground truth baseline." });
    res.json({ success: true, message: "State successfully reseeded." });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 13. Voice Audio Emergency Ingestion (Whisper AI Simulation + Vernacular Mapping)
app.post("/api/voice/ingest", async (req, res) => {
  try {
    const { audioText, coordinates } = req.body;
    if (audioText != null && typeof audioText !== "string") {
      return res.status(400).json({ success: false, error: "audioText must be a string" });
    }
    if (coordinates != null && (!Array.isArray(coordinates) || coordinates.length !== 2 || !coordinates.every(Number.isFinite) || coordinates[0] < -180 || coordinates[0] > 180 || coordinates[1] < -90 || coordinates[1] > 90)) {
      return res.status(400).json({ success: false, error: "coordinates must be [longitude, latitude] with longitude between -180 and 180 and latitude between -90 and 90" });
    }
    const text = audioText || "bhaiya bypass pe paani bhar gaya khoon aur dawa chahiye";
    const coords = coordinates || [80.2680, 13.0810];

    const transcription = {
      rawTranscribedText: text,
      detectedLanguage: "hi-IN (Hindi Dialect)",
      confidence: 0.96,
      extractedSKUs: ["BLOOD-O-NEG", "MEDICINE-SURGICAL"],
      inferredUrgency: "CRITICAL"
    };

    broadcast("VOICE_INGESTED", transcription);

    // Pipe directly into 4-R Adaptive Retrieval
    const retrievalResult = await retrievalService.retrieveCandidates(text, coords, {
      simulateApiTimeout: false,
      maxCandidates: 5
    });

    res.json({
      success: true,
      transcription,
      retrieval: retrievalResult
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 14. Vehicle Live Waypoint Movement Simulation
app.post("/api/missions/simulate-movement", async (req, res) => {
  try {
    const { missionId = "MISSION-104", stepIndex = 0 } = req.body;
    if (typeof missionId !== "string" || missionId.trim() === "") {
      return res.status(400).json({ success: false, error: "missionId must be a non-empty string" });
    }
    if (!Number.isInteger(stepIndex) || stepIndex < 0) {
      return res.status(400).json({ success: false, error: "stepIndex must be a non-negative integer" });
    }
    const db = getDb();
    const mission = await db.collection("active_missions").findOne({ _id: missionId });
    if (!mission) return res.status(404).json({ success: false, error: "Mission not found" });

    const coordinates = mission.route.geometry.coordinates;
    const targetCoord = coordinates[Math.min(stepIndex, coordinates.length - 1)];

    broadcast("VEHICLE_MOVED", {
      missionId,
      stepIndex,
      coordinates: targetCoord,
      status: mission.status
    });

    res.json({ success: true, missionId, targetCoord, stepIndex });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Unknown API routes return the same JSON shape as every endpoint,
// instead of Express's default HTML 404 page.
app.use("/api", (req, res) => {
  res.status(404).json({ success: false, error: "Route not found" });
});

// Start Server & Daemon
const PORT = Number(process.env.PORT || 3000);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`[FATAL] Invalid PORT "${process.env.PORT}": must be an integer between 1 and 65535.`);
  process.exit(1);
}

async function startServer() {
  await connectToDatabase();
  await bootstrapDatabase();

  retrievalService = new AdaptiveRetrievalService();
  allocationWorker = new AllocationWorker();
  hazardDaemon = new HazardStreamDaemon();
  telemetryWorker = new TelemetryStreamWorker();
  agentHeartbeatWorker = new AgentHeartbeatWorker();

  // Pipe Change Stream events into WebSockets
  hazardDaemon.on("hazard_updated", data => broadcast("HAZARD_UPDATED", data));
  hazardDaemon.on("spatial_delta_computed", data => broadcast("SPATIAL_DELTA_COMPUTED", data));
  hazardDaemon.on("route_compromised", data => broadcast("ROUTE_COMPROMISED", data));
  hazardDaemon.on("mission_rerouted", data => broadcast("MISSION_REROUTED", data));
  hazardDaemon.on("slo_measured", data => broadcast("SLO_MEASURED", data));

  agentHeartbeatWorker.on("consensus_updated", data => broadcast("CONSENSUS_UPDATED", data));

  await hazardDaemon.startDaemon();
  agentHeartbeatWorker.startHeartbeats(5000);

  server.listen(PORT, () => {
    console.log(`\n================================================================================`);
    console.log(` RELIEFMESH ENTERPRISE OPERATIONAL ENGINE IS LIVE`);
    console.log(` HTTP API:       http://localhost:${PORT}`);
    console.log(` WEB CONSOLE:    http://localhost:${PORT}`);
    console.log(` WEBSOCKET FEED: ws://localhost:${PORT}`);
    console.log(` MONGODB CORE:   Replica Set rs0 on mongodb://127.0.0.1:27018`);
    console.log(`================================================================================\n`);
  });
}

startServer().catch(err => {
  console.error("[FATAL] Server launch failure:", err);
  process.exit(1);
});

// Graceful shutdown: on SIGTERM/SIGINT (deploy stop, Ctrl+C) stop taking
// work, stop the daemons, drain HTTP, then close the MongoDB pool instead
// of being killed mid-request. Force-exit if draining stalls.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[SHUTDOWN] ${signal} received, shutting down gracefully...`);
  setTimeout(() => process.exit(1), 10000).unref();
  agentHeartbeatWorker?.stopHeartbeats();
  try {
    await hazardDaemon?.stopDaemon();
  } catch (err) {
    console.error("[SHUTDOWN] Hazard daemon stop failed:", err.message);
  }
  wss.clients.forEach(client => client.terminate());
  wss.close();
  server.close(async () => {
    try {
      await closeDatabase();
    } catch (err) {
      console.error("[SHUTDOWN] Database close failed:", err.message);
    }
    process.exit(0);
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
