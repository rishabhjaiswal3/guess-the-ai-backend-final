import {
  createPublicClient,
  createWalletClient,
  http,
  isHex,
  keccak256,
  stringToBytes
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import fs from "fs";
import path from "path";
import url from "url";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const eventsAbi = JSON.parse(
  fs.readFileSync(path.join(__dirname, "abi", "GuessTheAIEvents.json"), "utf8")
);
const answerAbi = JSON.parse(
  fs.readFileSync(path.join(__dirname, "abi", "AnswerSubmissions.json"), "utf8")
);
const leaderboardAbi = JSON.parse(
  fs.readFileSync(path.join(__dirname, "abi", "Leaderboard.json"), "utf8")
);

const RPC_URL = process.env.ONCHAIN_RPC_URL;
const PRIVATE_KEY = process.env.ONCHAIN_PRIVATE_KEY;
const EVENTS_CONTRACT_ADDRESS = process.env.ONCHAIN_CONTRACT_ADDRESS;
const ANSWER_CONTRACT_ADDRESS = process.env.ONCHAIN_ANSWER_CONTRACT_ADDRESS;
const LEADERBOARD_CONTRACT_ADDRESS = process.env.ONCHAIN_LEADERBOARD_CONTRACT_ADDRESS;
const DEFAULT_SEASON_ID = Number(process.env.ONCHAIN_SEASON_ID || "1");

const CHAIN_ID = Number(process.env.ONCHAIN_CHAIN_ID || "16661");
const CHAIN_NAME = process.env.ONCHAIN_CHAIN_NAME || "0G Mainnet";
const CHAIN_SYMBOL = process.env.ONCHAIN_CHAIN_CURRENCY || "OG";
const CHAIN_DECIMALS = Number(process.env.ONCHAIN_CHAIN_DECIMALS || 18);

const hasBaseConfig = Boolean(RPC_URL && PRIVATE_KEY);

let walletClient = null;
let publicClient = null;
let account = null;

if (hasBaseConfig) {
  try {
    account = privateKeyToAccount(
      PRIVATE_KEY.startsWith("0x") ? PRIVATE_KEY : `0x${PRIVATE_KEY}`
    );

    const chain = {
      id: CHAIN_ID,
      name: CHAIN_NAME,
      network: CHAIN_NAME.toLowerCase().replace(/\s+/g, "-"),
      nativeCurrency: {
        name: CHAIN_SYMBOL,
        symbol: CHAIN_SYMBOL,
        decimals: CHAIN_DECIMALS
      },
      rpcUrls: {
        default: { http: [RPC_URL] },
        public: { http: [RPC_URL] }
      }
    };

    walletClient = createWalletClient({
      account,
      chain,
      transport: http(RPC_URL)
    });

    publicClient = createPublicClient({
      chain,
      transport: http(RPC_URL)
    });
  } catch (error) {
    console.error("[onchain] failed to initialise wallet client:", error);
  }
} else {
  console.warn("[onchain] configuration incomplete, skipping blockchain writes");
}

// Derive a slightly boosted fee set to reduce replacement/underpriced errors
async function getFeeBump(multiplier = 1.2) {
  if (!publicClient) return {};
  try {
    const fee = await publicClient.estimateFeesPerGas();
    const bump = (value) =>
      value !== undefined ? BigInt(Math.ceil(Number(value) * multiplier)) : undefined;
    return {
      maxFeePerGas: bump(fee.maxFeePerGas),
      maxPriorityFeePerGas: bump(fee.maxPriorityFeePerGas)
    };
  } catch {
    return {};
  }
}

// Nonce serializer — all writes queue here so each gets a unique, monotonically
// increasing nonce. Concurrent calls no longer race on eth_getTransactionCount.
let _nonceQueue = Promise.resolve();
let _localNonce = null;

function serializeWrite(task) {
  const slot = _nonceQueue.then(task);
  // Keep the queue advancing even when a task throws
  _nonceQueue = slot.catch(() => {});
  return slot;
}

async function acquireNonce() {
  if (_localNonce === null) {
    _localNonce = await publicClient.getTransactionCount({
      address: account.address,
      blockTag: "pending"
    });
  }
  return _localNonce++;
}

// Drop the cached nonce so the next acquireNonce() re-fetches from chain.
// Called whenever a nonce-related error is caught.
function dropNonce() {
  _localNonce = null;
}

/**
 * Flatten all error fields into one string for pattern matching.
 * Viem's ContractFunctionExecutionError puts "nonce too low: next nonce N"
 * in the `details` field, NOT in `shortMessage`, so we must check all fields.
 */
function errorText(error) {
  return [
    error?.details,
    error?.cause?.details,
    error?.cause?.shortMessage,
    error?.shortMessage,
    error?.message
  ]
    .filter(Boolean)
    .join(" ");
}

function isNonceError(msg) {
  return (
    msg.includes("replacement transaction underpriced") ||
    msg.includes("fee too low") ||
    msg.includes("invalid parameters") ||
    msg.includes("nonce too low") ||
    msg.includes("already known")
  );
}

/**
 * Parse "next nonce N" from the error and jump _localNonce directly to N.
 * Avoids a re-fetch that could hit a load-balanced RPC node with stale state.
 * Returns true if synced, false if the pattern wasn't found (caller should dropNonce).
 */
function syncNonceFromError(error) {
  const text = errorText(error);
  const match = text.match(/next nonce (\d+)/i);
  if (match) {
    const expected = Number(match[1]);
    if (!isNaN(expected) && expected > 0) {
      _localNonce = expected;
      return true;
    }
  }
  return false;
}

const RECEIPT_WATCH_TIMEOUT_MS = Number(process.env.ONCHAIN_RECEIPT_TIMEOUT_MS || 120_000);
const SESSION_CONFIRM_TIMEOUT_MS = Number(process.env.ONCHAIN_SESSION_CONFIRM_MS || 180_000);
const EXPLORER_BASE_URL =
  (process.env.ONCHAIN_EXPLORER_URL || "https://chainscan.0g.ai").replace(/\/+$/, "");

/**
 * sessionKey (lowercase) → Promise<boolean> that resolves true once the
 * recordGameStart tx has been confirmed in a block (receipt.status === 'success').
 * Awaiting this is reliable: it will not resolve true from pending RPC state.
 */
const pendingGameStarts = new Map();

function normalizeSessionKey(sessionKey) {
  return String(sessionKey || "").toLowerCase();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isUnknownSessionError(result) {
  const msg =
    result?.error?.shortMessage ||
    result?.error?.cause?.reason ||
    result?.error?.message ||
    "";
  return String(msg).toLowerCase().includes("unknown session");
}

async function readSessionKnown(sessionKey) {
  if (!publicClient || !EVENTS_CONTRACT_ADDRESS || !sessionKey) return false;
  try {
    return Boolean(
      await publicClient.readContract({
        address: EVENTS_CONTRACT_ADDRESS,
        abi: eventsAbi,
        functionName: "knownSessions",
        args: [sessionKey]
      })
    );
  } catch (error) {
    console.warn("[onchain] knownSessions read failed:", error?.message || error);
    return false;
  }
}

/**
 * Wait until recordGameStart is confirmed in a block (or timeout).
 * Awaits the receipt promise stored in pendingGameStarts rather than polling
 * knownSessions, which can return a false-positive on chains where eth_call
 * includes pending-tx state.
 */
export async function ensureSessionOnChain(sessionKey, opts = {}) {
  const key = normalizeSessionKey(sessionKey);
  if (!key) return false;

  // Fast path: already confirmed in a previous session's tracking cycle.
  if (await readSessionKnown(key)) {
    console.log("[onchain] ensureSessionOnChain: fast path confirmed", { sessionKey: key });
    return true;
  }

  const pending = pendingGameStarts.get(key);
  if (pending) {
    console.log("[onchain] ensureSessionOnChain: awaiting receipt promise", { sessionKey: key });
    // Await the receipt confirmation promise (true = confirmed, false = failed/timed out).
    const confirmed = await pending.catch(() => false);
    if (confirmed) {
      console.log("[onchain] ensureSessionOnChain: receipt confirmed", { sessionKey: key });
      return true;
    }
    console.warn("[onchain] ensureSessionOnChain: receipt promise resolved false, falling back to polling", { sessionKey: key });
    // Receipt failed or timed out; fall through to polling as last resort.
  } else {
    console.warn("[onchain] ensureSessionOnChain: no pending promise found, starting poll (server restart?)", { sessionKey: key });
  }

  // Fallback polling: covers sessions started before this server instance
  // or when the receipt watcher itself timed out.
  const timeoutMs = opts.timeoutMs ?? SESSION_CONFIRM_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await readSessionKnown(key)) return true;
    await sleep(4_000);
  }

  console.warn("[onchain] ensureSessionOnChain timed out", { sessionKey: key });
  return false;
}

export function isOnchainEnabled() {
  return Boolean(walletClient && publicClient);
}

export function getOperatorAddress() {
  return account?.address || null;
}

export function getOnchainPublicConfig() {
  return {
    enabled: isOnchainEnabled(),
    chainId: CHAIN_ID,
    chainName: CHAIN_NAME,
    currency: CHAIN_SYMBOL,
    explorerUrl: EXPLORER_BASE_URL,
    seasonId: DEFAULT_SEASON_ID,
    operatorAddress: getOperatorAddress(),
    contracts: {
      events: EVENTS_CONTRACT_ADDRESS || null,
      answerSubmissions: ANSWER_CONTRACT_ADDRESS || null,
      leaderboard: LEADERBOARD_CONTRACT_ADDRESS || null
    }
  };
}

if (isOnchainEnabled()) {
  console.log("[onchain] operator ready", {
    operator: getOperatorAddress(),
    events: EVENTS_CONTRACT_ADDRESS,
    answers: ANSWER_CONTRACT_ADDRESS,
    leaderboard: LEADERBOARD_CONTRACT_ADDRESS
  });
}

/** Poll for receipt outside the nonce queue — never block API handlers. */
function watchReceiptInBackground(hash, tag) {
  if (!publicClient || !hash) return;

  void (async () => {
    try {
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        timeout: RECEIPT_WATCH_TIMEOUT_MS,
        pollingInterval: 4_000
      });
      console.log(`[onchain] ${tag} confirmed`, {
        hash,
        block: receipt.blockNumber?.toString()
      });
    } catch (error) {
      const msg = error?.shortMessage || error?.message || "";
      if (msg.includes("Timed out")) {
        console.warn(`[onchain] ${tag} receipt timeout (tx may confirm later)`, { hash });
      } else {
        console.error(`[onchain] ${tag} receipt error`, error);
      }
    }
  })();
}

/** Broadcast only; receipt confirmation runs in the background. */
async function write({ functionName, args, tag, address, abi }) {
  const result = await writeNoWait({ functionName, args, tag, address, abi });
  if (result?.hash) {
    watchReceiptInBackground(result.hash, tag);
  }
  return result;
}

// writeNoWait returns the tx hash immediately — caller shows it to the user
// for on-chain verification via the 0G explorer. Still serialized through the
// nonce queue so concurrent answer submissions don't collide.
async function writeNoWait({ functionName, args, tag, address, abi }) {
  if (!walletClient || !publicClient) {
    return { skipped: true, reason: "not-configured" };
  }
  if (!address) {
    return { skipped: true, reason: "missing-address" };
  }

  return serializeWrite(async () => {
    const sendWith = async (opts = {}) =>
      walletClient.writeContract({ address, abi, functionName, args, ...opts });

    try {
      const nonce = await acquireNonce();
      const feeBump = await getFeeBump(1.25);
      const hash = await sendWith({ nonce, ...feeBump });
      return { hash };
    } catch (error) {
      const msg = errorText(error);

      if (isNonceError(msg) && account) {
        // Jump directly to the correct nonce from the error message rather than
        // re-fetching, which could hit a load-balanced RPC node with stale state.
        if (!syncNonceFromError(error)) {
          dropNonce();
        }
        try {
          const nonce = await acquireNonce();
          const feeBump = await getFeeBump(1.35);
          const hash = await sendWith({ nonce, ...feeBump });
          return { hash, retried: true };
        } catch (retryError) {
          if (!syncNonceFromError(retryError)) {
            dropNonce();
          }
          console.error(`[onchain] ${tag} retry failed`, retryError);
          return { error: retryError };
        }
      }

      console.error(`[onchain] ${tag} failed`, error);
      return { error };
    }
  });
}

export function deriveSessionKey(sessionId) {
  if (!sessionId) throw new Error("session id required");
  if (isHex(sessionId)) {
    if (sessionId.length === 66) {
      return sessionId.toLowerCase();
    }
    return keccak256(stringToBytes(sessionId));
  }
  return keccak256(stringToBytes(sessionId));
}

export async function recordUserRegistration({ walletAddress, username }) {
  if (!walletAddress) return { skipped: true, reason: "wallet-required" };

  return write({
    functionName: "registerPlayer",
    args: [walletAddress, username || ""],
    tag: "registerPlayer",
    address: EVENTS_CONTRACT_ADDRESS,
    abi: eventsAbi
  });
}

export async function recordGameStart({ walletAddress, sessionKey }) {
  if (!walletAddress || !sessionKey) {
    return { skipped: true, reason: "missing-params" };
  }

  const key = normalizeSessionKey(sessionKey);
  const writePromise = write({
    functionName: "recordGameStart",
    args: [walletAddress, sessionKey],
    tag: "recordGameStart",
    address: EVENTS_CONTRACT_ADDRESS,
    abi: eventsAbi
  });

  // Store a receipt confirmation promise, not the broadcast promise.
  // This is what ensureSessionOnChain awaits to avoid false-positives from
  // RPC nodes that include pending-tx state in eth_call responses.
  const confirmPromise = writePromise
    .then(async (result) => {
      if (!result?.hash || !publicClient) return false;
      try {
        const receipt = await publicClient.waitForTransactionReceipt({
          hash: result.hash,
          timeout: SESSION_CONFIRM_TIMEOUT_MS,
          pollingInterval: 4_000
        });
        return receipt?.status === "success";
      } catch {
        return false;
      }
    })
    .catch(() => false);

  pendingGameStarts.set(key, confirmPromise);
  confirmPromise.finally(() => {
    if (pendingGameStarts.get(key) === confirmPromise) {
      pendingGameStarts.delete(key);
    }
  });

  return writePromise;
}

export async function recordGameEnd({
  walletAddress,
  sessionKey,
  completed,
  totalCorrect,
  currentStreak
}) {
  if (!walletAddress || !sessionKey) {
    return { skipped: true, reason: "missing-params" };
  }

  const args = [
    walletAddress,
    sessionKey,
    Boolean(completed),
    Number(totalCorrect) || 0,
    Number(currentStreak) || 0
  ];

  const sessionKnown = await ensureSessionOnChain(sessionKey);
  if (!sessionKnown) {
    return {
      skipped: true,
      reason: "session-start-not-confirmed",
      sessionKey
    };
  }

  let result = await write({
    functionName: "recordGameEnd",
    args,
    tag: "recordGameEnd",
    address: EVENTS_CONTRACT_ADDRESS,
    abi: eventsAbi
  });

  if (isUnknownSessionError(result)) {
    const confirmed = await ensureSessionOnChain(sessionKey, {
      timeoutMs: SESSION_CONFIRM_TIMEOUT_MS
    });
    if (confirmed) {
      result = await write({
        functionName: "recordGameEnd",
        args,
        tag: "recordGameEnd-retry",
        address: EVENTS_CONTRACT_ADDRESS,
        abi: eventsAbi
      });
    }
  }

  return result;
}

export async function recordAnswerSubmission({
  walletAddress,
  sessionKey,
  questionId,
  answer,
  answerHash,
  isCorrect
}) {
  if (!walletAddress) return { skipped: true, reason: "wallet-required" };
  if (!sessionKey) return { skipped: true, reason: "session-required" };
  if (questionId === undefined || questionId === null) {
    return { skipped: true, reason: "question-required" };
  }

  const resolvedHash =
    answerHash ||
    (answer ? keccak256(stringToBytes(String(answer))) : undefined);
  if (!resolvedHash) {
    return { skipped: true, reason: "answer-required" };
  }

  return write({
    functionName: "recordSubmission",
    args: [walletAddress, sessionKey, questionId, resolvedHash, Boolean(isCorrect)],
    tag: "recordSubmission",
    address: ANSWER_CONTRACT_ADDRESS,
    abi: answerAbi
  });
}

export async function recordAnswerSubmissionHash({
  walletAddress,
  sessionKey,
  questionId,
  answer,
  answerHash,
  isCorrect
}) {
  if (!walletAddress) return { skipped: true, reason: "wallet-required" };
  if (!sessionKey) return { skipped: true, reason: "session-required" };
  if (questionId === undefined || questionId === null) {
    return { skipped: true, reason: "question-required" };
  }

  const resolvedHash =
    answerHash ||
    (answer ? keccak256(stringToBytes(String(answer))) : undefined);
  if (!resolvedHash) {
    return { skipped: true, reason: "answer-required" };
  }

  return writeNoWait({
    functionName: "recordSubmission",
    args: [walletAddress, sessionKey, questionId, resolvedHash, Boolean(isCorrect)],
    tag: "recordSubmission",
    address: ANSWER_CONTRACT_ADDRESS,
    abi: answerAbi
  });
}

export async function recordSeasonScore({
  seasonId,
  walletAddress,
  totalCorrect
}) {
  if (!walletAddress) return { skipped: true, reason: "wallet-required" };
  const finalSeasonId =
    seasonId === undefined || seasonId === null ? DEFAULT_SEASON_ID : seasonId;

  return writeNoWait({
    functionName: "setSeasonScore",
    args: [Number(finalSeasonId), walletAddress, Number(totalCorrect) || 0],
    tag: "setSeasonScore",
    address: LEADERBOARD_CONTRACT_ADDRESS,
    abi: leaderboardAbi
  }).then((result) => {
    if (result?.hash) {
      watchReceiptInBackground(result.hash, "setSeasonScore");
    }
    return result;
  });
}
