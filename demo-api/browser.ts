import {
  createPublicClient,
  createWalletClient,
  custom,
  encodeAbiParameters,
  formatUnits,
  getAddress,
  http,
  keccak256,
  stringToHex,
  type Address,
  defineChain,
  type EIP1193Provider,
  type Hex,
} from "viem";

const CHAIN_ID = 46630;
const NETWORK = "eip155:46630";
const PRICE_ATOMIC = 500000n;
const EXPECTED_NAME = "USDG";
const EXPECTED_VERSION = "2";
const RPC_URL = "https://rpc.testnet.chain.robinhood.com";
const EXPLORER_URL = "https://explorer.testnet.chain.robinhood.com";
const FAUCET_URL = "https://faucet.testnet.chain.robinhood.com";
const USDG = getAddress("0xdDC7e17D6c06F8c5126b65fc9164481D87e6edE4") as Address;
const PAYEE = getAddress("0xb3D0265a0e9Ab5C4B39c5E7735958572BE16E985") as Address;

const robinhoodTestnet = defineChain({
  id: CHAIN_ID,
  name: "Robinhood Chain Testnet",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: "Robinhood Testnet Explorer", url: EXPLORER_URL } },
  testnet: true,
});

const tokenAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "DOMAIN_SEPARATOR", stateMutability: "view", inputs: [], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "value", type: "uint256" }], outputs: [] },
] as const;

const eip3009Types = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

const publicClient = createPublicClient({ chain: robinhoodTestnet, transport: http(RPC_URL) });
type InjectedProvider = EIP1193Provider & {
  on?: (event: "accountsChanged" | "chainChanged", listener: (value: unknown) => void) => void;
};
let provider: InjectedProvider | null = null;
let account: Address | null = null;
let contractValidated = false;

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing page element: ${id}`);
  return node as T;
}

function shortAddress(value: string) {
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

function encodeBase64(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary);
}

function decodeBase64<T>(value: string): T {
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

function setText(id: string, value: string) {
  byId(id).textContent = value;
}

function setButton(id: string, disabled: boolean, label?: string) {
  const button = byId<HTMLButtonElement>(id);
  button.disabled = disabled;
  if (label) button.textContent = label;
}

function setCard(id: string, state: "pending" | "ready" | "error") {
  byId(id).dataset.state = state;
}

function setStatus(title: string, message: string, tone: "neutral" | "success" | "error" = "neutral", focus = false) {
  const panel = byId("status-panel");
  panel.dataset.tone = tone;
  setText("status-title", title);
  setText("status-message", message);
  if (focus) {
    panel.tabIndex = -1;
    panel.focus({ preventScroll: false });
  }
}

function log(message: string, tone: "normal" | "success" | "error" = "normal") {
  const line = document.createElement("p");
  line.dataset.tone = tone;
  const time = document.createElement("span");
  time.textContent = `[${new Date().toTimeString().slice(0, 8)}]`;
  line.append(time, document.createTextNode(` ${message}`));
  const term = byId("term");
  term.appendChild(line);
  term.scrollTop = term.scrollHeight;
}

function setStep(step: number, state: "idle" | "active" | "done") {
  const node = byId(`s${step}`);
  node.dataset.state = state;
  node.setAttribute("aria-current", state === "active" ? "step" : "false");
}

function resetSteps() {
  for (let step = 1; step <= 4; step += 1) setStep(step, "idle");
}

function setGate(state: "idle" | "scanning" | "open" | "denied", label: string) {
  byId("gate").dataset.state = state;
  setText("gate-status", label);
}

function walletProvider(): InjectedProvider {
  const injected = (window as Window & { ethereum?: InjectedProvider }).ethereum;
  if (!injected || typeof injected.request !== "function") {
    const error = new Error("No EVM browser wallet detected. Install MetaMask or open this page inside a compatible wallet.");
    error.name = "WalletUnavailableError";
    throw error;
  }
  provider = injected;
  return injected;
}

async function currentChainId() {
  if (!provider) return null;
  const value = await provider.request({ method: "eth_chainId" });
  return Number.parseInt(String(value), 16);
}

async function ensureNetwork() {
  const ethereum = walletProvider();
  const chainId = await currentChainId();
  if (chainId === CHAIN_ID) return;
  try {
    await ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xb626" }] });
  } catch (error: any) {
    if (error?.code !== 4902) throw error;
    await ethereum.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId: "0xb626",
        chainName: robinhoodTestnet.name,
        nativeCurrency: robinhoodTestnet.nativeCurrency,
        rpcUrls: [RPC_URL],
        blockExplorerUrls: [EXPLORER_URL],
      }],
    });
  }
  if (await currentChainId() !== CHAIN_ID) throw new Error("Wallet did not switch to Robinhood Chain Testnet.");
}

async function connectWallet(prompt = true) {
  const ethereum = walletProvider();
  const method = prompt ? "eth_requestAccounts" : "eth_accounts";
  const accounts = await ethereum.request({ method }) as string[];
  if (!accounts.length) {
    account = null;
    setCard("wallet-card", "pending");
    setText("wallet-detail", "No wallet connected");
    setButton("connect-wallet", false, "Connect");
    setButton("switch-network", true);
    setButton("mint-token", true);
    setButton("fetch", true, "Connect wallet to continue");
    return null;
  }
  account = getAddress(accounts[0]);
  setCard("wallet-card", "ready");
  setText("wallet-detail", shortAddress(account));
  setButton("connect-wallet", false, "Connected");
  setButton("switch-network", false);
  await refreshWalletState();
  return account;
}

async function refreshWalletState() {
  if (!account || !provider) return;
  const chainId = await currentChainId();
  const onTarget = chainId === CHAIN_ID;
  setCard("network-card", onTarget ? "ready" : "error");
  setText("network-detail", onTarget ? "Robinhood Chain · ready" : `Wrong network · ${chainId ?? "unknown"}`);
  setButton("switch-network", onTarget);
  if (!onTarget) {
    setCard("token-card", "pending");
    setText("token-detail", "Switch network to check balance");
    setButton("mint-token", true);
    setButton("fetch", true, "Switch network to continue");
    return;
  }
  const balance = await publicClient.readContract({ address: USDG, abi: tokenAbi, functionName: "balanceOf", args: [account] });
  const enough = balance >= PRICE_ATOMIC;
  setCard("token-card", enough ? "ready" : "error");
  setText("token-detail", `${formatUnits(balance, 6)} MockUSDG`);
  setButton("mint-token", false, enough ? "Mint more" : "Mint 10");
  setButton("fetch", !enough, enough ? "Execute 0.5 MockUSDG payment" : "Mint MockUSDG to continue");
  setStatus(
    enough ? "Wallet ready" : "MockUSDG required",
    enough ? "Choose a city and execute the payment." : "Mint free test tokens before requesting weather data.",
    enough ? "success" : "neutral",
  );
}

function expectedDomainSeparator() {
  const typeHash = keccak256(stringToHex("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
  return keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
    [typeHash, keccak256(stringToHex(EXPECTED_NAME)), keccak256(stringToHex(EXPECTED_VERSION)), BigInt(CHAIN_ID), USDG],
  ));
}

async function validateTokenContract() {
  if (contractValidated) return;
  const [code, name, decimals, domainSeparator] = await Promise.all([
    publicClient.getCode({ address: USDG }),
    publicClient.readContract({ address: USDG, abi: tokenAbi, functionName: "name" }),
    publicClient.readContract({ address: USDG, abi: tokenAbi, functionName: "decimals" }),
    publicClient.readContract({ address: USDG, abi: tokenAbi, functionName: "DOMAIN_SEPARATOR" }),
  ]);
  if (!code || code === "0x") throw new Error("Configured MockUSDG address has no contract code.");
  if (name !== EXPECTED_NAME || decimals !== 6) throw new Error("MockUSDG metadata does not match the expected signing policy.");
  if (domainSeparator.toLowerCase() !== expectedDomainSeparator().toLowerCase()) {
    throw new Error("MockUSDG EIP-712 domain does not match the expected network and contract.");
  }
  contractValidated = true;
}

interface PaymentRequirement {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: { name?: string; version?: string };
}
interface PaymentRequired {
  x402Version: number;
  accepts?: PaymentRequirement[];
}

function validateChallenge(challenge: PaymentRequired) {
  if (challenge.x402Version !== 2 || !Array.isArray(challenge.accepts) || challenge.accepts.length !== 1) {
    throw new Error("Server returned an unsupported x402 challenge.");
  }
  const requirements = challenge.accepts[0];
  const valid = requirements.scheme === "exact"
    && requirements.network === NETWORK
    && requirements.amount === PRICE_ATOMIC.toString()
    && getAddress(requirements.asset) === USDG
    && getAddress(requirements.payTo) === PAYEE
    && requirements.extra?.name === EXPECTED_NAME
    && requirements.extra?.version === EXPECTED_VERSION
    && Number.isInteger(requirements.maxTimeoutSeconds)
    && requirements.maxTimeoutSeconds > 0
    && requirements.maxTimeoutSeconds <= 60;
  if (!valid) throw new Error("Payment terms differ from the fixed 0.5 MockUSDG demo policy. Nothing was signed.");
  return requirements;
}

function randomNonce(): Hex {
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  return (`0x${Array.from(nonce, (value) => value.toString(16).padStart(2, "0")).join("")}`) as Hex;
}

function explainError(error: unknown) {
  const value = error as { code?: number; name?: string; message?: string; shortMessage?: string };
  if (value.code === 4001) return "Request rejected in the wallet. No authorization was submitted.";
  if (value.name === "WalletUnavailableError") return value.message || "No compatible wallet found.";
  const message = value.shortMessage || value.message || "Unexpected error";
  if (/insufficient funds|gas required exceeds/i.test(message)) return `This setup transaction needs test ETH. Get it from ${FAUCET_URL}`;
  if (/insufficient balance|insufficient_funds/i.test(message)) return "Your wallet needs at least 0.5 MockUSDG. Use Mint 10, then retry.";
  if (/expired/i.test(message)) return "The authorization expired before settlement. Request a fresh signature and retry.";
  if (/timeout|timed out|aborted/i.test(message)) return "A network service timed out. If no settlement transaction is shown, retry safely.";
  return message.replace(/^Error:\s*/i, "");
}

async function safeJson(response: Response) {
  const text = await response.text();
  try { return JSON.parse(text); } catch { throw new Error(`Server returned an unreadable ${response.status} response.`); }
}

async function mintToken() {
  if (!account) await connectWallet(true);
  if (!account) return;
  await ensureNetwork();
  const button = byId<HTMLButtonElement>("mint-token");
  button.disabled = true;
  button.textContent = "Confirm in wallet";
  setStatus("Mint setup transaction", "Confirm minting 10 free MockUSDG in your wallet.");
  try {
    await validateTokenContract();
    const ethereum = walletProvider();
    const walletClient = createWalletClient({ account, chain: robinhoodTestnet, transport: custom(ethereum) });
    const hash = await walletClient.writeContract({ address: USDG, abi: tokenAbi, functionName: "mint", args: [account, 10_000_000n] });
    log(`Mint submitted: ${shortAddress(hash)}`);
    setStatus("Mint pending", "Waiting for the testnet transaction to confirm.");
    await publicClient.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 90_000 });
    log("10 MockUSDG minted successfully.", "success");
    await refreshWalletState();
  } catch (error) {
    const message = explainError(error);
    setStatus("Mint failed", message, "error", true);
    log(`Mint failed: ${message}`, "error");
  } finally {
    button.disabled = false;
    if (button.textContent === "Confirm in wallet") button.textContent = "Mint 10";
  }
}

async function executePayment(city: string) {
  if (!account) throw new Error("Connect your wallet before executing a payment.");
  await ensureNetwork();
  await validateTokenContract();
  const balance = await publicClient.readContract({ address: USDG, abi: tokenAbi, functionName: "balanceOf", args: [account] });
  if (balance < PRICE_ATOMIC) throw new Error("Insufficient MockUSDG balance. Mint free test tokens first.");

  resetSteps();
  byId<HTMLElement>("result").hidden = true;
  byId<HTMLElement>("signing-summary").hidden = true;
  setGate("scanning", "VERIFYING TERMS");
  setStep(1, "active");
  setStatus("Requesting terms", "Waiting for the server-owned x402 challenge.");
  log(`POST /weather for ${city} → expecting 402`);

  const challengeResponse = await fetch("/weather", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ city }),
  });
  if (challengeResponse.status !== 402) throw new Error(`Expected HTTP 402, received ${challengeResponse.status}.`);
  const challengeHeader = challengeResponse.headers.get("payment-required");
  if (!challengeHeader) throw new Error("Server omitted the required PAYMENT-REQUIRED header.");
  const requirements = validateChallenge(decodeBase64<PaymentRequired>(challengeHeader));
  setStep(1, "done");
  log("Canonical 0.5 MockUSDG terms validated.", "success");

  setStep(2, "active");
  setText("summary-payee", shortAddress(PAYEE));
  byId<HTMLElement>("signing-summary").hidden = false;
  setStatus("Signature requested", "Check the fixed amount, recipient, network, and expiry in your wallet.");
  log("Requesting EIP-3009 typed-data signature.");

  const now = Math.floor(Date.now() / 1000);
  const validAfter = now - 5;
  const validBefore = now + Math.min(requirements.maxTimeoutSeconds, 60);
  const nonce = randomNonce();
  const authorization = {
    from: account,
    to: PAYEE,
    value: PRICE_ATOMIC.toString(),
    validAfter: String(validAfter),
    validBefore: String(validBefore),
    nonce,
  };
  const walletClient = createWalletClient({ account, chain: robinhoodTestnet, transport: custom(walletProvider()) });
  const signature = await walletClient.signTypedData({
    account,
    domain: { name: EXPECTED_NAME, version: EXPECTED_VERSION, chainId: CHAIN_ID, verifyingContract: USDG },
    types: eip3009Types,
    primaryType: "TransferWithAuthorization",
    message: { from: account, to: PAYEE, value: PRICE_ATOMIC, validAfter: BigInt(validAfter), validBefore: BigInt(validBefore), nonce },
  });
  setStep(2, "done");
  log("Authorization signed locally. Private key never left the wallet.", "success");

  setStep(3, "active");
  setGate("scanning", "SETTLING ON-CHAIN");
  setStatus("Settlement in progress", "The facilitator is verifying the authorization and submitting it on-chain.");
  const paymentPayload = {
    x402Version: 2,
    accepted: requirements,
    payload: { authorization, signature },
    extensions: {},
  };
  const paidResponse = await fetch("/weather", {
    method: "POST",
    headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": encodeBase64(paymentPayload) },
    body: JSON.stringify({ city }),
  });
  const data = await safeJson(paidResponse);
  const settlementHeader = paidResponse.headers.get("payment-response");
  const settlement = settlementHeader ? decodeBase64<any>(settlementHeader) : data.settlement;
  if (!paidResponse.ok) throw new Error(data.error || settlement?.errorReason || `Payment failed with HTTP ${paidResponse.status}`);
  if (!settlement?.success || !settlement?.transaction) throw new Error("Server returned data without a successful settlement proof.");
  setStep(3, "done");
  log(`Settlement confirmed: ${shortAddress(settlement.transaction)}`, "success");

  setStep(4, "active");
  setText("r-loc", `${data.city || city}${data.country ? `, ${data.country}` : ""}`);
  setText("r-temp", data.temp_f || "?");
  setText("r-desc", data.condition || "Weather data received");
  setText("r-hum", `${data.humidity || "?"}%`);
  setText("r-wind", data.wind || "—");
  setText("r-feels", `${data.feels_like || "?"}°F`);
  setText("r-src", data.source || "wttr.in");
  setText("r-tx", shortAddress(settlement.transaction));
  byId<HTMLAnchorElement>("r-tx-link").href = `${EXPLORER_URL}/tx/${settlement.transaction}`;
  setText("r-from", shortAddress(account));
  setText("r-to", shortAddress(PAYEE));
  setText("r-amt", data.paid || "0.5 MockUSDG");
  setText("r-net", "Robinhood Testnet · 46630");
  setStep(4, "done");
  setGate("open", "ACCESS GRANTED");
  setStatus("Payment complete", "Weather data delivered with a verifiable on-chain receipt.", "success");
  const result = byId<HTMLElement>("result");
  result.hidden = false;
  result.focus();
  await refreshWalletState();
}

async function handleSubmit(event: SubmitEvent) {
  event.preventDefault();
  const form = event.currentTarget as HTMLFormElement;
  const cityInput = byId<HTMLInputElement>("city");
  const city = cityInput.value.trim();
  if (!city || city.length > 64) {
    cityInput.setCustomValidity("Enter a city using 1 to 64 characters.");
    cityInput.reportValidity();
    cityInput.focus();
    return;
  }
  cityInput.setCustomValidity("");
  const button = byId<HTMLButtonElement>("fetch");
  form.setAttribute("aria-busy", "true");
  button.disabled = true;
  button.textContent = "Payment in progress…";
  try {
    await executePayment(city);
  } catch (error) {
    const message = explainError(error);
    setGate("denied", "PAYMENT STOPPED");
    setStatus("Payment stopped safely", message, "error", true);
    log(`Payment stopped: ${message}`, "error");
  } finally {
    await refreshWalletState().catch(() => undefined);
    if (!button.disabled) button.textContent = "Execute 0.5 MockUSDG payment";
    if (button.textContent === "Payment in progress…") {
      button.disabled = false;
      button.textContent = "Execute 0.5 MockUSDG payment";
    }
    form.removeAttribute("aria-busy");
  }
}

async function initialize() {
  byId<HTMLButtonElement>("connect-wallet").addEventListener("click", async () => {
    try { await connectWallet(true); } catch (error) {
      const message = explainError(error);
      setCard("wallet-card", "error");
      setStatus("Wallet connection failed", message, "error", true);
    }
  });
  byId<HTMLButtonElement>("switch-network").addEventListener("click", async () => {
    try { await ensureNetwork(); await refreshWalletState(); } catch (error) { setStatus("Network switch failed", explainError(error), "error", true); }
  });
  byId<HTMLButtonElement>("mint-token").addEventListener("click", mintToken);
  byId<HTMLFormElement>("payment-form").addEventListener("submit", handleSubmit);
  byId<HTMLButtonElement>("clear-log").addEventListener("click", () => { byId("term").replaceChildren(); });
  byId<HTMLButtonElement>("reset-demo").addEventListener("click", () => {
    byId<HTMLElement>("result").hidden = true;
    byId<HTMLElement>("signing-summary").hidden = true;
    setGate("idle", "GATE LOCKED");
    resetSteps();
    byId<HTMLInputElement>("city").focus();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((button) => {
    button.addEventListener("click", async () => {
      await navigator.clipboard.writeText(button.dataset.copy || "");
      const original = button.textContent;
      button.textContent = "Copied";
      setTimeout(() => { button.textContent = original; }, 1200);
    });
  });

  try {
    const ethereum = walletProvider();
    ethereum.on?.("accountsChanged", async (accounts: unknown) => {
      const values = accounts as string[];
      account = values.length ? getAddress(values[0]) : null;
      await connectWallet(false).catch(() => undefined);
    });
    ethereum.on?.("chainChanged", async () => { await refreshWalletState().catch(() => undefined); });
    await connectWallet(false);
  } catch {
    setCard("wallet-card", "error");
    setText("wallet-detail", "No compatible browser wallet found");
    setButton("fetch", true, "Install a browser wallet");
    setStatus("Wallet needed", "Install MetaMask or open hoodgate inside a compatible EVM wallet.");
  }
}

void initialize();
