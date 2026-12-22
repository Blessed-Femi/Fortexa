import path from "node:path";
import { promises as fs } from "node:fs";
import { Pool } from "pg";
import Redis from "ioredis";

export type ResetOptions = {
  dryRun?: boolean;
  allowLocalReset?: boolean;
  yesFlag?: boolean;
  databaseUrl?: string;
  redisUrl?: string;
  storeDir?: string;
  log?: (message: string) => void;
  errorLog?: (message: string) => void;
};

export type ResetResult = {
  success: boolean;
  refusalReason?: string;
};

export function isLocalDatabaseUrl(value: string | undefined): boolean {
  if (!value) return true;
  const normalized = value.toLowerCase();
  if (/localhost|127\.0\.0\.1|\[::1\]|dbname=fortexa|host=localhost|host=127\.0\.0\.1/u.test(normalized)) {
    return true;
  }
  return false;
}

export function isLocalRedisUrl(value: string | undefined): boolean {
  if (!value) return true;
  return /(?:localhost|127\.0\.0\.1)/u.test(value.toLowerCase());
}

export async function runReset(options: ResetOptions): Promise<ResetResult> {
  const log = options.log ?? console.log;
  const errorLog = options.errorLog ?? console.error;
  const storeDir = options.storeDir ?? process.env.FORTEXA_STORE_DIR ?? path.join(process.cwd(), ".fortexa");

  if (options.dryRun) {
    log("=== Fortexa Local Demo State Reset (DRY-RUN) ===");
    log("[Target Files]");
    for (const file of ["audit.json", "policy.json", "policy-history.json", "wallets.json", "submit-idempotency.json"]) {
      log(`  ${path.join(storeDir, file)}`);
    }
    log("[Target Database]");
    log("  fortexa_wallets");
    log("  fortexa_audit_entries");
    log("  fortexa_policy_state");
    log("  fortexa_policy_history");
    return { success: false, refusalReason: "Missing env variable FORTEXA_ALLOW_LOCAL_RESET=true" };
  }

  if (options.allowLocalReset !== true) {
    return { success: false, refusalReason: "Missing FORTEXA_ALLOW_LOCAL_RESET=true" };
  }
  if (options.yesFlag !== true) {
    return { success: false, refusalReason: "Missing required flag --yes" };
  }
  if (!isLocalDatabaseUrl(options.databaseUrl)) {
    const reason = "Refused: non-local database host";
    errorLog("REFUSAL: Execution BLOCKED");
    errorLog(reason);
    return { success: false, refusalReason: reason };
  }

  const fileNames = ["audit.json", "policy.json", "policy-history.json", "wallets.json", "submit-idempotency.json"];
  await Promise.all(fileNames.map((fileName) => fs.unlink(path.join(storeDir, fileName)).catch(() => undefined)));

  if (options.databaseUrl) {
    const pool = new Pool({ connectionString: options.databaseUrl });
    await pool.query("TRUNCATE TABLE fortexa_wallets, fortexa_audit_entries, fortexa_policy_state, fortexa_policy_history");
    await pool.query(
      "INSERT INTO fortexa_policy_state (version, policy) VALUES ($1, $2)",
      [1, "{}"],
    );
    await pool.end();
  }

  if (options.redisUrl && isLocalRedisUrl(options.redisUrl)) {
    const redis = new Redis(options.redisUrl);
    const keys = await redis.keys("fortexa:*");
    if (keys.length > 0) await redis.del(...keys);
    redis.disconnect();
  }

  log("Local demo state reset completed");
  return { success: true };
}

if (process.argv[1] && process.argv[1].endsWith("reset-local-demo-state.ts")) {
  void runReset({
    allowLocalReset: process.env.FORTEXA_ALLOW_LOCAL_RESET === "true",
    yesFlag: process.argv.includes("--yes"),
    databaseUrl: process.env.DATABASE_URL,
    redisUrl: process.env.REDIS_URL,
  });
}
