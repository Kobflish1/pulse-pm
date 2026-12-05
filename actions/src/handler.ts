import { Connection, PublicKey, Transaction } from '@solana/web3.js';
import {
  ACCOUNT_SIZES,
  DEFAULT_PERP_FEE_BPS,
  DEFAULT_SWAP_FEE_BPS,
  DEVNET_PROGRAM_ID,
  DEVNET_RPC_URL,
  FP_SCALE_NUM,
  MAX_FAUCET_PER_CALL_E6,
  MAX_PROB_E9_BIGINT,
  MIN_PERP_COLLATERAL_E6,
  MIN_PROB_E9_BIGINT,
  type MarketAccount,
  MarketStatus,
  PerpDirection,
  type PerpPositionAccount,
  type ProtocolConfigAccount,
  SOLANA_ACTIONS_VERSION,
  SOLANA_DEVNET_CAIP2,
  USDC_UNIT,
  type UserAccountData,
  buildAtomicOnboardingInstructions,
  classifyPerpSkewTransition,
  computeDualFillProb,
  computeDynamicSwapFeeBps,
  decodeMarket,
  decodePerpPosition,
  decodeProtocolConfig,
  decodeUserAccount,
  deriveConfigPda,
  deriveMarketPda,
  derivePerpPda,
  deriveUserPda,
  encodeBase64,
  getProgramId,
  getRpcUrl,
  quoteSwap,
  validatePerpOpenRiskCaps,
} from '@pulsepm/sdk';

/** Hard ceiling for incoming POST JSON request bodies (16 KB DoS protection -> HTTP 413). */
export const MAX_BODY_BYTES = 16_384;

/** Default RPC timeout for edge / Node Solana Actions calls (6s). */
export const ACTIONS_RPC_TIMEOUT_MS = 6_000;

/** Default slippage tolerance for Solana Actions trade execution (200 bps = 2.00%). */
export const DEFAULT_SLIPPAGE_BPS = 200;

/** Default absolute HTTPS Blink icon URL (guaranteed HTTPS even when tested over localhost HTTP). */
export const DEFAULT_BLINK_ICON_URL =
  'https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png';

/**
 * Full Solana Actions v2.2+ CORS & blockchain identification headers.
 * Required by Dialect, Solflare, Phantom, and Actions-compliant clients.
 */
export const ACTIONS_CORS_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, HEAD, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids',
  'Access-Control-Expose-Headers': 'X-Action-Version, X-Blockchain-Ids',
  'X-Action-Version': SOLANA_ACTIONS_VERSION,
  'X-Blockchain-Ids': SOLANA_DEVNET_CAIP2,
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
});

export interface ActionsJsonResponse {
  rules: Array<{
    pathPattern: string;
    apiPath: string;
  }>;
}

export interface ActionParameter {
  name: string;
  label: string;
  required?: boolean;
  type?: 'text' | 'number' | 'select' | 'radio';
  min?: number;
  max?: number;
  pattern?: string;
}

export interface LinkedAction {
  type?: 'transaction' | 'post' | 'external-link';
  label: string;
  href: string;
  parameters?: ActionParameter[];
}

export interface ActionGetResponse {
  type: 'action';
  icon: string;
  title: string;
  description: string;
  label: string;
  disabled?: boolean;
  links?: {
    actions: LinkedAction[];
  };
}

export interface ActionPostRequest {
  account: string;
  data?: Record<string, string | number | undefined>;
}

export interface ActionPostResponse {
  type: 'transaction';
  transaction: string;
  message: string;
}

export interface ParsedTradeParams {
  marketId: bigint;
  mode: 'perp' | 'spot';
  dir: 'long' | 'short';
  outcome: 'yes' | 'no';
  lev: number;
  usd: number;
  slippageBps: number;
  includeFaucet?: boolean;
}

export interface ActionsHandlerOptions {
  programId?: string | PublicKey;
  rpcUrl?: string;
  /** Must be an absolute `https://` URL. */
  iconUrl?: string;
  /** RPC timeout in milliseconds (defaults to 6,000 ms). */
  rpcTimeoutMs?: number;
  /** Optional deterministic clock override returning Unix timestamp in seconds. */
  nowSec?: () => bigint;
  /** Optional custom blockhash provider (great for deterministic unit tests). */
  getRecentBlockhash?: () => Promise<string>;
  /** Optional custom ProtocolConfig loader for pause/fee/risk-cap validation. */
  getProtocolConfig?: () => Promise<ProtocolConfigAccount | null>;
  /** Optional custom UserAccount PDA existence check (legacy convenience hook). */
  checkUserAccountExists?: (user: PublicKey) => Promise<boolean>;
  /** Optional custom UserAccount loader for balance-aware atomic faucet bundling. */
  getUserAccount?: (user: PublicKey) => Promise<UserAccountData | null>;
  /** Optional custom MarketAccount loader for live Blink metadata & expiry/status guards. */
  getMarketAccount?: (marketId: bigint) => Promise<MarketAccount | null>;
  /** Optional custom PerpPosition loader for direction-conflict guards. */
  getPerpPosition?: (marketPda: PublicKey, user: PublicKey) => Promise<PerpPositionAccount | null>;
}

export interface DefaultMarketSummary {
  symbol: string;
  question: string;
  disabled?: boolean;
  disabledReason?: string;
}

/** Synced with the 4 PulsePM v2 Devnet showcase markets (`program/scripts/seed_and_smoke.mjs`). */
export const DEFAULT_SHOWCASE_MARKETS: Readonly<Record<string, DefaultMarketSummary>> =
  Object.freeze({
    '0': {
      symbol: 'SOL-80-DEC15',
      question: 'Will SOL trade >= $80.00 on Pyth at Dec 15, 2026 21:00 UTC?',
    },
    '1': {
      symbol: 'BTC-60K-DEC15',
      question: 'Will BTC trade >= $60,000 on Pyth at Dec 15, 2026 21:00 UTC?',
    },
    '2': {
      symbol: 'ETH-2000-DEC15',
      question: 'Will ETH trade >= $2,000 on Pyth at Dec 15, 2026 21:00 UTC?',
    },
    '3': {
      symbol: 'SOL-LIVE-PYTH',
      question: 'Live Pyth PriceUpdateV2 Permissionless Settlement Proof Market (SOL/USD)',
    },
  });

export interface AtomicFaucetPerpCapResult {
  collateralE6: bigint;
  addSizeE6: bigint;
  feeE6: bigint;
  totalDebitE6: bigint;
  wasCapped: boolean;
}

/**
 * Computes exact on-chain perp debit (`collateral + ceil(size * perpFeeBps / 10_000)`) and caps
 * `collateralE6` so `collateralE6 + feeE6 <= maxBudgetE6` (default `MAX_FAUCET_PER_CALL_E6`),
 * preventing `Custom(6016)` (`InsufficientBalance`) reverts for first-time atomic-faucet Blink users.
 */
export function capAtomicFaucetPerpCollateralE6(
  requestedCollateralE6: bigint,
  leverageBps: number,
  perpFeeBps: number = DEFAULT_PERP_FEE_BPS,
  maxBudgetE6: bigint = MAX_FAUCET_PER_CALL_E6,
): AtomicFaucetPerpCapResult {
  const lev = BigInt(leverageBps);
  const feeBps = BigInt(perpFeeBps);
  const computeDebit = (coll: bigint) => {
    const addSizeE6 = (coll * lev) / 10_000n;
    const feeE6 =
      addSizeE6 === 0n || feeBps === 0n ? 0n : (addSizeE6 * feeBps + 9_999n) / 10_000n;
    return { addSizeE6, feeE6, totalDebitE6: coll + feeE6 };
  };

  const initial = computeDebit(requestedCollateralE6);
  if (initial.totalDebitE6 <= maxBudgetE6) {
    return {
      collateralE6: requestedCollateralE6,
      ...initial,
      wasCapped: false,
    };
  }

  const denom = 100_000_000n + lev * feeBps;
  let capped = (maxBudgetE6 * 100_000_000n) / denom;
  let debit = computeDebit(capped);
  while (capped > 0n && debit.totalDebitE6 > maxBudgetE6) {
    capped -= 1n;
    debit = computeDebit(capped);
  }
  return {
    collateralE6: capped,
    ...debit,
    wasCapped: true,
  };
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: ACTIONS_CORS_HEADERS,
  });
}

function emptyCorsResponse(status = 200): Response {
  return new Response(null, {
    status,
    headers: ACTIONS_CORS_HEADERS,
  });
}

function resolveHttpsIconUrl(override?: string): string {
  if (override && /^https:\/\/[^\s]+$/i.test(override.trim())) {
    return override.trim();
  }
  return DEFAULT_BLINK_ICON_URL;
}

function parseOptionalBool(val: string | null): boolean | undefined {
  if (val === null || val === '') return undefined;
  const low = val.trim().toLowerCase();
  if (low === '1' || low === 'true' || low === 'yes') return true;
  if (low === '0' || low === 'false' || low === 'no') return false;
  return undefined;
}

function extractTradePathMarketId(pathname: string): string | undefined {
  if (pathname === '/api/actions/trade') return undefined;
  const prefix = '/api/actions/trade/';
  if (!pathname.startsWith(prefix)) return undefined;
  const segment = pathname.slice(prefix.length);
  if (segment.length === 0 || segment.includes('/')) return undefined;
  return segment;
}

/**
 * Parses and validates Solana Actions query parameters for `/api/actions/trade` (and `/api/actions/trade/:id`).
 * Throws a descriptive `Error` on malformed inputs so POST/GET/HEAD return HTTP 400 cleanly.
 */
export function parseTradeQueryParams(
  searchParams: URLSearchParams,
  bodyData?: Record<string, string | number | undefined>,
  pathMarketId?: string,
): ParsedTradeParams {
  const marketRaw = searchParams.get('market') ?? pathMarketId ?? '0';
  if (!/^\d+$/.test(marketRaw)) {
    throw new Error(`Invalid market parameter: "${marketRaw}" (expected non-negative integer)`);
  }
  const marketId = BigInt(marketRaw);
  if (marketId > 1_000_000n) {
    throw new Error(`Market ID out of range: ${marketRaw}`);
  }

  const modeRaw = (searchParams.get('mode') ?? 'perp').trim().toLowerCase();
  if (modeRaw !== 'perp' && modeRaw !== 'spot') {
    throw new Error(`Invalid mode "${modeRaw}" (expected "perp" or "spot")`);
  }
  const mode: 'perp' | 'spot' = modeRaw;

  const dirRaw = (searchParams.get('dir') ?? 'long').trim().toLowerCase();
  if (dirRaw !== 'long' && dirRaw !== 'short') {
    throw new Error(`Invalid dir "${dirRaw}" (expected "long" or "short")`);
  }
  const dir: 'long' | 'short' = dirRaw;

  const outcomeRaw = (searchParams.get('outcome') ?? (dir === 'short' ? 'no' : 'yes'))
    .trim()
    .toLowerCase();
  if (outcomeRaw !== 'yes' && outcomeRaw !== 'no') {
    throw new Error(`Invalid outcome "${outcomeRaw}" (expected "yes" or "no")`);
  }
  const outcome: 'yes' | 'no' = outcomeRaw;

  const levRaw = searchParams.get('lev') ?? '5';
  const lev = Number(levRaw);
  if (!Number.isFinite(lev) || lev < 1 || lev > 5) {
    throw new Error(`Invalid leverage "${levRaw}" (expected 1.0 to 5.0)`);
  }

  const usdInput = bodyData?.usd ?? searchParams.get('usd') ?? '200';
  const usd = Number(usdInput);
  if (!Number.isFinite(usd) || usd < 1 || usd > 10_000) {
    throw new Error(`Invalid usd amount "${String(usdInput)}" (expected 1 to 10,000 Test-USDC)`);
  }

  const slipInput = bodyData?.slippageBps ?? searchParams.get('slippageBps') ?? String(DEFAULT_SLIPPAGE_BPS);
  const slippageBps = Number(slipInput);
  if (!Number.isFinite(slippageBps) || !Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 5_000) {
    throw new Error(`Invalid slippageBps "${String(slipInput)}" (expected integer 0 to 5,000)`);
  }

  const includeFaucet = parseOptionalBool(searchParams.get('includeFaucet'));

  return {
    marketId,
    mode,
    dir,
    outcome,
    lev,
    usd,
    slippageBps,
    includeFaucet,
  };
}

/**
 * Generates the static GitHub Pages / Terminal deep-link prefill URL fallback (`RULING-07`).
 */
export function buildTerminalPrefillUrl(
  terminalBaseUrl: string,
  params: Pick<ParsedTradeParams, 'marketId' | 'mode' | 'dir' | 'outcome' | 'lev' | 'usd'>,
): string {
  const url = new URL(terminalBaseUrl);
  url.searchParams.set('action', params.mode);
  url.searchParams.set('market', params.marketId.toString());
  if (params.mode === 'perp') {
    url.searchParams.set('dir', params.dir);
    url.searchParams.set('lev', String(params.lev));
  } else {
    url.searchParams.set('outcome', params.outcome);
  }
  url.searchParams.set('usd', String(params.usd));
  return url.toString();
}

/** Canonical root `/actions.json` rules mapping `/api/actions/*`. */
export function buildActionsJson(): ActionsJsonResponse {
  return {
    rules: [
      { pathPattern: '/api/actions/*', apiPath: '/api/actions/*' },
      { pathPattern: '/trade', apiPath: '/api/actions/trade' },
      { pathPattern: '/trade/*', apiPath: '/api/actions/trade/*' },
    ],
  };
}

const textDecoder = new TextDecoder();

/**
 * Pure Web Fetch API (`Request` -> `Response`) Solana Actions v2.2+ edge handler.
 * Runs identically in Cloudflare Workers, Vercel Edge Functions, Deno, Bun, and Node 22+.
 */
export async function handleActionsRequest(
  request: Request,
  options: ActionsHandlerOptions = {},
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') {
    return emptyCorsResponse(200);
  }

  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const programId = getProgramId(options.programId ?? DEVNET_PROGRAM_ID);
  const rpcUrl = getRpcUrl(options.rpcUrl ?? DEVNET_RPC_URL);
  const iconUrl = resolveHttpsIconUrl(options.iconUrl);
  const rpcTimeoutMs = options.rpcTimeoutMs ?? ACTIONS_RPC_TIMEOUT_MS;
  const nowSec = options.nowSec ? options.nowSec() : BigInt(Math.floor(Date.now() / 1_000));

  // 1. Root /actions.json discovery manifest (GET + HEAD)
  if (pathname === '/actions.json') {
    if (method === 'HEAD') return emptyCorsResponse(200);
    if (method === 'GET') return jsonResponse(buildActionsJson(), 200);
    return jsonResponse({ message: `Method ${method} not allowed` }, 405);
  }

  // 2. Health endpoint (GET + HEAD)
  if (pathname === '/health') {
    if (method === 'HEAD') return emptyCorsResponse(200);
    if (method === 'GET') {
      return jsonResponse(
        {
          status: 'ok',
          programId: programId.toBase58(),
          actionVersion: SOLANA_ACTIONS_VERSION,
          blockchainId: SOLANA_DEVNET_CAIP2,
        },
        200,
      );
    }
    return jsonResponse({ message: `Method ${method} not allowed` }, 405);
  }

  // 3. Solana Actions Trade Endpoint: /api/actions/trade or /api/actions/trade/:id
  const pathMarketId = extractTradePathMarketId(pathname);
  const isTradeRoute = pathname === '/api/actions/trade' || pathMarketId !== undefined;
  if (isTradeRoute) {
    if (method === 'GET' || method === 'HEAD') {
      let params: ParsedTradeParams;
      try {
        params = parseTradeQueryParams(url.searchParams, undefined, pathMarketId);
      } catch (err) {
        if (method === 'HEAD') return emptyCorsResponse(400);
        return jsonResponse({ message: err instanceof Error ? err.message : 'Invalid query' }, 400);
      }

      if (method === 'HEAD') {
        return emptyCorsResponse(200);
      }

      const marketSummary = await resolveMarketSummary(
        params.marketId,
        programId,
        rpcUrl,
        nowSec,
        options,
      );
      const isPerp = params.mode === 'perp';
      const sideText = isPerp
        ? `${params.lev}x ${params.dir === 'long' ? 'LONG YES' : 'SHORT YES'} Perp`
        : `Buy ${params.outcome.toUpperCase()} Spot`;

      const title = `PulsePM v2 — ${sideText} | #${params.marketId.toString()} ${marketSummary.symbol}`;
      const label = marketSummary.disabled
        ? 'Market Closed'
        : isPerp
          ? `Open ${params.lev}x ${params.dir.toUpperCase()} ($${params.usd})`
          : `Buy ${params.outcome.toUpperCase()} ($${params.usd})`;
      const statusPrefix = marketSummary.disabledReason ? `[${marketSummary.disabledReason}] ` : '';
      const description =
        `${statusPrefix}${marketSummary.question} ` +
        `Dynamic pm-AMM + EWMA manipulation shield + trustless Pyth PriceUpdateV2 settlement on Solana Devnet. ` +
        `1-signature atomic onboarding automatically mints 10,000 Devnet Test-USDC for new wallets.`;

      const slipQuery =
        params.slippageBps !== DEFAULT_SLIPPAGE_BPS ? `&slippageBps=${params.slippageBps}` : '';
      const baseQuery = isPerp
        ? `market=${params.marketId.toString()}&mode=perp&dir=${params.dir}&lev=${params.lev}${slipQuery}`
        : `market=${params.marketId.toString()}&mode=spot&outcome=${params.outcome}${slipQuery}`;

      const maxCustomUsd = isPerp
        ? Math.floor(10_000 / (1 + (params.lev * DEFAULT_PERP_FEE_BPS) / 10_000))
        : 10_000;

      const payload: ActionGetResponse = {
        type: 'action',
        icon: iconUrl,
        title,
        description,
        label,
        ...(marketSummary.disabled ? { disabled: true } : {}),
        links: {
          actions: [
            {
              type: 'transaction',
              label: isPerp
                ? `${params.lev}x ${params.dir.toUpperCase()} $50`
                : `Buy ${params.outcome.toUpperCase()} $50`,
              href: `/api/actions/trade?${baseQuery}&usd=50`,
            },
            {
              type: 'transaction',
              label: isPerp
                ? `${params.lev}x ${params.dir.toUpperCase()} $200`
                : `Buy ${params.outcome.toUpperCase()} $200`,
              href: `/api/actions/trade?${baseQuery}&usd=200`,
            },
            {
              type: 'transaction',
              label: isPerp
                ? `${params.lev}x ${params.dir.toUpperCase()} $500`
                : `Buy ${params.outcome.toUpperCase()} $500`,
              href: `/api/actions/trade?${baseQuery}&usd=500`,
            },
            {
              type: 'transaction',
              label: isPerp
                ? `Custom ${params.lev}x ${params.dir.toUpperCase()}`
                : `Custom Buy ${params.outcome.toUpperCase()}`,
              href: `/api/actions/trade?${baseQuery}&usd={usd}`,
              parameters: [
                {
                  name: 'usd',
                  label: isPerp
                    ? `Collateral in Devnet Test-USDC (1 - ${maxCustomUsd.toLocaleString('en-US')})`
                    : 'Spend in Devnet Test-USDC (1 - 10,000)',
                  required: true,
                  type: 'number',
                  min: 1,
                  max: maxCustomUsd,
                },
              ],
            },
          ],
        },
      };

      return jsonResponse(payload, 200);
    }

    if (method === 'POST') {
      // Enforce 16 KB body size cap at the edge layer as well as Node HTTP adapter (HTTP 413)
      const contentLenHeader = request.headers.get('content-length');
      if (contentLenHeader !== null) {
        const declaredLen = Number(contentLenHeader);
        if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
          return jsonResponse(
            { message: `Request body exceeds ${MAX_BODY_BYTES}-byte limit` },
            413,
          );
        }
      }

      let rawBuf: ArrayBuffer;
      try {
        rawBuf = await request.arrayBuffer();
      } catch {
        return jsonResponse({ message: 'Failed to read request body' }, 400);
      }
      if (rawBuf.byteLength > MAX_BODY_BYTES) {
        return jsonResponse(
          { message: `Request body exceeds ${MAX_BODY_BYTES}-byte limit` },
          413,
        );
      }

      let body: ActionPostRequest;
      try {
        body = JSON.parse(textDecoder.decode(rawBuf)) as ActionPostRequest;
      } catch {
        return jsonResponse({ message: 'Invalid JSON request body' }, 400);
      }

      if (!body || typeof body.account !== 'string' || body.account.trim().length === 0) {
        return jsonResponse({ message: 'Missing required "account" Solana public key' }, 400);
      }

      let userPubkey: PublicKey;
      try {
        userPubkey = new PublicKey(body.account.trim());
      } catch {
        return jsonResponse({ message: `Invalid Solana public key: "${body.account}"` }, 400);
      }

      let params: ParsedTradeParams;
      try {
        params = parseTradeQueryParams(url.searchParams, body.data, pathMarketId);
      } catch (err) {
        return jsonResponse(
          { message: err instanceof Error ? err.message : 'Invalid parameters' },
          400,
        );
      }

      const [configPda] = deriveConfigPda(programId);
      const [marketPda] = deriveMarketPda(params.marketId, programId);
      const [userPda] = deriveUserPda(userPubkey, programId);
      const [perpPda] = derivePerpPda(marketPda, userPubkey, programId);

      // Determine whether caller injected offline test hooks vs live RPC batch-fetch
      const isOfflineMockMode = Boolean(
        options.getRecentBlockhash &&
          (options.checkUserAccountExists ||
            options.getUserAccount ||
            options.getMarketAccount ||
            options.getProtocolConfig ||
            options.getPerpPosition),
      );
      const connection = isOfflineMockMode ? null : new Connection(rpcUrl, 'confirmed');

      // undefined = not queried (minimal offline mock); null = verified absent on-chain
      let configAccount: ProtocolConfigAccount | null | undefined = undefined;
      let marketAccount: MarketAccount | null | undefined = undefined;
      let userAccount: UserAccountData | null | undefined = undefined;
      let perpPosition: PerpPositionAccount | null | undefined = undefined;

      if (connection) {
        try {
          const infos = await withTimeout(
            connection.getMultipleAccountsInfo(
              [configPda, marketPda, userPda, perpPda],
              'confirmed',
            ),
            rpcTimeoutMs,
            'getMultipleAccountsInfo',
          );
          configAccount =
            infos[0] && infos[0].data.length >= ACCOUNT_SIZES.PROTOCOL_CONFIG
              ? safeDecode(() => decodeProtocolConfig(new Uint8Array(infos[0]!.data)))
              : null;
          marketAccount =
            infos[1] && infos[1].data.length >= ACCOUNT_SIZES.MARKET
              ? safeDecode(() => decodeMarket(new Uint8Array(infos[1]!.data)))
              : null;
          userAccount =
            infos[2] && infos[2].data.length >= ACCOUNT_SIZES.USER_ACCOUNT
              ? safeDecode(() => decodeUserAccount(new Uint8Array(infos[2]!.data)))
              : null;
          perpPosition =
            infos[3] && infos[3].data.length >= ACCOUNT_SIZES.PERP_POSITION
              ? safeDecode(() => decodePerpPosition(new Uint8Array(infos[3]!.data)))
              : null;
        } catch (err) {
          return jsonResponse(
            {
              message: `Solana RPC state fetch failed: ${err instanceof Error ? err.message : 'timeout'}`,
            },
            503,
          );
        }
      }

      // Apply any explicit option overrides in parallel
      const [cfgOverride, mktOverride, usrOverride, perpOverride] = await Promise.all([
        options.getProtocolConfig ? options.getProtocolConfig() : Promise.resolve(undefined),
        options.getMarketAccount ? options.getMarketAccount(params.marketId) : Promise.resolve(undefined),
        options.getUserAccount ? options.getUserAccount(userPubkey) : Promise.resolve(undefined),
        options.getPerpPosition
          ? options.getPerpPosition(marketPda, userPubkey)
          : Promise.resolve(undefined),
      ]);
      if (cfgOverride !== undefined) configAccount = cfgOverride;
      if (mktOverride !== undefined) marketAccount = mktOverride;
      if (usrOverride !== undefined) userAccount = usrOverride;
      if (perpOverride !== undefined) perpPosition = perpOverride;

      // 1. Protocol pause guard
      if (configAccount?.paused) {
        return jsonResponse(
          { message: 'Protocol is currently paused by emergency circuit breaker' },
          400,
        );
      }

      // 2. Market existence, active status & expiry guard
      if (marketAccount === null) {
        return jsonResponse(
          { message: `Market #${params.marketId.toString()} does not exist on-chain` },
          400,
        );
      }
      if (marketAccount) {
        if (marketAccount.status !== MarketStatus.Active) {
          const outcomeLabel =
            marketAccount.status === MarketStatus.ResolvedYes ? 'RESOLVED YES' : 'RESOLVED NO';
          return jsonResponse(
            {
              message: `Market #${params.marketId.toString()} (${marketAccount.symbol}) is already settled (${outcomeLabel})`,
            },
            400,
          );
        }
        if (nowSec >= marketAccount.expiryTs) {
          return jsonResponse(
            {
              message: `Market #${params.marketId.toString()} (${marketAccount.symbol}) has expired and is awaiting settlement`,
            },
            400,
          );
        }
      }

      const desiredDir =
        params.dir === 'long' ? PerpDirection.LongYes : PerpDirection.ShortYes;

      // 3. Perp direction-conflict guard against existing open position
      if (
        params.mode === 'perp' &&
        perpPosition &&
        perpPosition.isOpen &&
        perpPosition.sizeE6 > 0n &&
        perpPosition.direction !== desiredDir
      ) {
        const existingDirLabel =
          perpPosition.direction === PerpDirection.LongYes ? 'LONG YES' : 'SHORT YES';
        const reqDirLabel = desiredDir === PerpDirection.LongYes ? 'LONG YES' : 'SHORT YES';
        return jsonResponse(
          {
            message: `Open ${existingDirLabel} perp position exists on Market #${params.marketId.toString()}; close it before opening ${reqDirLabel}`,
          },
          400,
        );
      }

      const requestedAmountE6 = BigInt(Math.round(params.usd * USDC_UNIT));
      const leverageBps = Math.round(params.lev * 10_000);
      const perpFeeBps = configAccount?.perpFeeBps ?? DEFAULT_PERP_FEE_BPS;
      const swapFeeBps = configAccount?.swapFeeBps ?? DEFAULT_SWAP_FEE_BPS;

      const uncappedPerp =
        params.mode === 'perp'
          ? capAtomicFaucetPerpCollateralE6(
              requestedAmountE6,
              leverageBps,
              perpFeeBps,
              1n << 62n,
            )
          : null;
      const requiredUsdcE6 = uncappedPerp ? uncappedPerp.totalDebitE6 : requestedAmountE6;

      // 4. Determine balance-aware atomic InitAndFaucet bundling
      let includeFaucet: boolean;
      if (params.includeFaucet !== undefined) {
        includeFaucet = params.includeFaucet;
      } else if (userAccount !== undefined) {
        includeFaucet = userAccount === null || userAccount.usdcBalance < requiredUsdcE6;
      } else if (options.checkUserAccountExists) {
        includeFaucet = !(await options.checkUserAccountExists(userPubkey));
      } else {
        includeFaucet = true;
      }

      // 5. Cap atomic-faucet perp collateral so `collateral + fee <= availableBudget` (<= 10,000 USDC for new users)
      let effectiveCollateralE6 = requestedAmountE6;
      let effectiveAddSizeE6 = uncappedPerp?.addSizeE6 ?? 0n;
      let wasFaucetCapped = false;
      if (params.mode === 'perp' && includeFaucet) {
        const availableBudgetE6 = (userAccount?.usdcBalance ?? 0n) + MAX_FAUCET_PER_CALL_E6;
        const capped = capAtomicFaucetPerpCollateralE6(
          requestedAmountE6,
          leverageBps,
          perpFeeBps,
          availableBudgetE6,
        );
        effectiveCollateralE6 = capped.collateralE6;
        effectiveAddSizeE6 = capped.addSizeE6;
        wasFaucetCapped = capped.wasCapped;
        if (effectiveCollateralE6 < MIN_PERP_COLLATERAL_E6) {
          return jsonResponse(
            { message: 'Perp collateral after fee cap is below minimum 1.00 USDC' },
            400,
          );
        }
      }

      // 6. Perp risk-cap / ADL / skew pre-check when ProtocolConfig & MarketAccount are available
      if (params.mode === 'perp' && configAccount && marketAccount) {
        const riskCheck = validatePerpOpenRiskCaps(
          configAccount,
          marketAccount,
          desiredDir,
          effectiveAddSizeE6,
        );
        if (!riskCheck.ok) {
          return jsonResponse(
            {
              message: `Perp order rejected by risk engine (${riskCheck.reason}) on Market #${params.marketId.toString()}`,
            },
            400,
          );
        }
      }

      // 7. Compute slippage bounds from live MarketAccount + configurable `slippageBps`
      let minAmountOutE6 = 1n;
      let limitProbE9 = 0n;
      if (marketAccount) {
        if (params.mode === 'spot') {
          const outcomeVal: 0 | 1 = params.outcome === 'yes' ? 0 : 1;
          const xYes = Number(marketAccount.xYesE6) / USDC_UNIT;
          const yNo = Number(marketAccount.yNoE6) / USDC_UNIT;
          const lActive = Number(marketAccount.lActiveE6) / USDC_UNIT;
          const pass1FeeBps = computeDynamicSwapFeeBps(
            swapFeeBps,
            marketAccount.ewmaMarkProbE9,
            marketAccount.ewmaMarkProbE9,
            marketAccount.lActiveE6,
            marketAccount.l0E6,
          );
          const q1 = quoteSwap(xYes, yNo, lActive, true, outcomeVal, params.usd, pass1FeeBps);
          const pPostE9 = BigInt(Math.round(q1.postProbYes * FP_SCALE_NUM));
          const effFeeBps = computeDynamicSwapFeeBps(
            swapFeeBps,
            pPostE9,
            marketAccount.ewmaMarkProbE9,
            marketAccount.lActiveE6,
            marketAccount.l0E6,
          );
          const qFinal =
            effFeeBps > pass1FeeBps
              ? quoteSwap(xYes, yNo, lActive, true, outcomeVal, params.usd, effFeeBps)
              : q1;
          const expectedOutE6 = BigInt(Math.max(1, Math.floor(qFinal.amountOut * USDC_UNIT)));
          const boundedOut =
            (expectedOutE6 * BigInt(10_000 - params.slippageBps)) / 10_000n;
          minAmountOutE6 = boundedOut > 1n ? boundedOut : 1n;
        } else if (params.slippageBps > 0) {
          const skew = classifyPerpSkewTransition(
            marketAccount.longOiE6,
            marketAccount.shortOiE6,
            desiredDir,
            effectiveAddSizeE6,
          );
          const fillProbE9 = computeDualFillProb(
            marketAccount.lastProbE9,
            marketAccount.ewmaMarkProbE9,
            marketAccount.lActiveE6,
            desiredDir === PerpDirection.LongYes,
            skew.increasesSkew,
            skew.newSkewE6,
          );
          const slipDeltaE9 = BigInt(params.slippageBps) * 100_000n;
          if (desiredDir === PerpDirection.LongYes) {
            const sum = fillProbE9 + slipDeltaE9;
            limitProbE9 = sum < MAX_PROB_E9_BIGINT ? sum : MAX_PROB_E9_BIGINT;
          } else {
            const diff = fillProbE9 > slipDeltaE9 ? fillProbE9 - slipDeltaE9 : 0n;
            limitProbE9 = diff > MIN_PROB_E9_BIGINT ? diff : MIN_PROB_E9_BIGINT;
          }
        }
      }

      const instructions = buildAtomicOnboardingInstructions({
        user: userPubkey,
        includeFaucet,
        faucetAmountE6: MAX_FAUCET_PER_CALL_E6,
        programId,
        trade:
          params.mode === 'perp'
            ? {
                kind: 'perp',
                marketPda,
                args: {
                  direction: desiredDir,
                  collateralE6: effectiveCollateralE6,
                  leverageBps,
                  limitProbE9,
                },
              }
            : {
                kind: 'swap',
                marketPda,
                args: {
                  isBuy: true,
                  outcome: params.outcome === 'yes' ? 0 : 1,
                  amountInE6: requestedAmountE6,
                  minAmountOutE6,
                },
              },
      });

      let recentBlockhash: string;
      if (options.getRecentBlockhash) {
        recentBlockhash = await options.getRecentBlockhash();
      } else if (connection) {
        try {
          const latest = await withTimeout(
            connection.getLatestBlockhash('confirmed'),
            rpcTimeoutMs,
            'getLatestBlockhash',
          );
          recentBlockhash = latest.blockhash;
        } catch (err) {
          return jsonResponse(
            {
              message: `Unable to fetch recent blockhash: ${err instanceof Error ? err.message : 'timeout'}`,
            },
            503,
          );
        }
      } else {
        return jsonResponse({ message: 'Unable to fetch recent blockhash' }, 500);
      }

      const tx = new Transaction({
        feePayer: userPubkey,
        recentBlockhash,
      });
      for (const ix of instructions) {
        tx.add(ix);
      }

      const serialized = tx.serialize({
        requireAllSignatures: false,
        verifySignatures: false,
      });
      const base64Tx = encodeBase64(new Uint8Array(serialized));

      const faucetNote = includeFaucet ? ' (+ 10,000 Devnet Test-USDC atomic faucet)' : '';
      const displayUsd =
        params.mode === 'perp' && wasFaucetCapped
          ? (Number(effectiveCollateralE6) / USDC_UNIT).toFixed(2)
          : String(params.usd);
      const capNote = wasFaucetCapped ? ' [fee-capped for atomic faucet]' : '';
      const message =
        params.mode === 'perp'
          ? `PulsePM v2 Devnet: Open ${params.lev}x ${params.dir.toUpperCase()} YES Perp ($${displayUsd} collateral${capNote}) on Market #${params.marketId.toString()}${faucetNote}`
          : `PulsePM v2 Devnet: Buy ${params.outcome.toUpperCase()} Spot ($${params.usd}) on Market #${params.marketId.toString()}${faucetNote}`;

      const response: ActionPostResponse = {
        type: 'transaction',
        transaction: base64Tx,
        message,
      };
      return jsonResponse(response, 200);
    }

    return jsonResponse({ message: `Method ${method} not allowed` }, 405);
  }

  return jsonResponse({ message: `Not found: ${pathname}` }, 404);
}

function safeDecode<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

async function resolveMarketSummary(
  marketId: bigint,
  programId: PublicKey,
  rpcUrl: string,
  nowSec: bigint,
  options: ActionsHandlerOptions,
): Promise<DefaultMarketSummary> {
  const fallback: DefaultMarketSummary = DEFAULT_SHOWCASE_MARKETS[marketId.toString()] ?? {
    symbol: `MARKET-${marketId.toString()}`,
    question: `PulsePM v2 Binary Event Market #${marketId.toString()}`,
  };
  const formatMarket = (m: MarketAccount): DefaultMarketSummary => {
    const isResolved = m.status !== MarketStatus.Active;
    const isExpired = nowSec >= m.expiryTs;
    return {
      symbol: m.symbol,
      question: m.question,
      disabled: isResolved || isExpired,
      disabledReason: isResolved
        ? `Market #${marketId.toString()} already settled (${m.status === MarketStatus.ResolvedYes ? 'YES' : 'NO'})`
        : isExpired
          ? `Market #${marketId.toString()} expired — awaiting Pyth settlement`
          : undefined,
    };
  };

  try {
    if (options.getMarketAccount) {
      const m = await options.getMarketAccount(marketId);
      if (m) return formatMarket(m);
      return fallback;
    }
    // Avoid blocking GET metadata on slow Devnet RPC during offline tests
    if (options.getRecentBlockhash || options.checkUserAccountExists || options.getUserAccount) {
      return fallback;
    }
    const conn = new Connection(rpcUrl, 'confirmed');
    const [marketPda] = deriveMarketPda(marketId, programId);
    const info = await withTimeout(
      conn.getAccountInfo(marketPda, 'confirmed'),
      1_500,
      'getMarketAccount',
    );
    if (info && info.data.length >= ACCOUNT_SIZES.MARKET) {
      const decoded = decodeMarket(new Uint8Array(info.data));
      return formatMarket(decoded);
    }
  } catch {
    // Graceful fallback to static showcase metadata
  }
  return fallback;
}

/**
 * Default Cloudflare Workers / Vercel Edge export.
 */
export default {
  async fetch(request: Request, env?: Record<string, string | undefined>): Promise<Response> {
    return handleActionsRequest(request, {
      programId: env?.PULSEPM_PROGRAM_ID,
      rpcUrl: env?.PULSEPM_RPC_URL,
      iconUrl: env?.PULSEPM_BLINK_ICON_URL,
    });
  },
};
