import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

type ShopifyEnv = Env & {
	SHOPIFY_PL_SHOP?: string;
	SHOPIFY_PL_CLIENT_ID?: string;
	SHOPIFY_PL_CLIENT_SECRET?: string;
	SHOPIFY_PL_ADMIN_TOKEN?: string;
};

let currentEnv: ShopifyEnv;
let cachedAccessToken: { token: string; expiresAt: number } | null = null;

function jsonText(data: unknown, isError = false) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
		...(isError ? { isError: true } : {}),
	};
}

function normalizedShopDomain(raw: string): string {
	let value = raw.trim().replace(/^https?:\/\//, "").replace(/\/$/, "");
	if (!value.includes(".")) value = `${value}.myshopify.com`;
	if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(value)) {
		throw new Error("SHOPIFY_PL_SHOP must be the store's myshopify subdomain or *.myshopify.com domain");
	}
	return value;
}

let plRefresh: Promise<string> | null = null;

async function getShopifyAccessToken(): Promise<string> {
	const env = currentEnv;
	if (!env.SHOPIFY_PL_SHOP) throw new Error("Missing PL shop");
	const shop = normalizedShopDomain(env.SHOPIFY_PL_SHOP);
	if (shop.toLowerCase() !== "zu8cir-wk.myshopify.com") throw new Error("Unexpected PL shop");
	if (!env.SHOPIFY_PL_CLIENT_ID || !env.SHOPIFY_PL_CLIENT_SECRET) {
		if (env.SHOPIFY_PL_ADMIN_TOKEN) return env.SHOPIFY_PL_ADMIN_TOKEN;
		throw new Error("PL credentials unavailable");
	}
	if (cachedAccessToken && Date.now() < cachedAccessToken.expiresAt - 300000) {
		return cachedAccessToken.token;
	}
	if (plRefresh) return plRefresh;
	const body = new URLSearchParams({
		grant_type: "client_credentials",
		client_id: env.SHOPIFY_PL_CLIENT_ID,
		client_secret: env.SHOPIFY_PL_CLIENT_SECRET,
	});
	plRefresh = (async () => {
		const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
			method: "POST", redirect: "manual", signal: AbortSignal.timeout(12000),
			headers: { "Content-Type": "application/x-www-form-urlencoded" }, body,
		});
		if (!res.ok) throw new Error(`Shopify PL token exchange HTTP ${res.status}`);
		const data: any = await res.json().catch(() => null);
		if (typeof data?.access_token !== "string" || !data.access_token.trim()) {
			throw new Error("Invalid Shopify PL token response");
		}
		const ttl = Number(data.expires_in);
		cachedAccessToken = {
			token: data.access_token,
			expiresAt: Date.now() + (Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 86400) * 1000 : 0),
		};
		return data.access_token;
	})();
	try {
		return await plRefresh;
	} finally {
		plRefresh = null;
	}
}

async function shopifyGraphql(query: string, variables: Record<string, unknown> = {}) {
	if (!currentEnv.SHOPIFY_PL_SHOP) throw new Error("Missing PL shop");
	if (!/^\s*query\s/.test(query)) throw new Error("Read-only queries only");
	const shop = normalizedShopDomain(currentEnv.SHOPIFY_PL_SHOP);
	for (let attempt = 0; attempt < 2; attempt++) {
		const token = await getShopifyAccessToken();
		const res = await fetch(`https://${shop}/admin/api/2026-07/graphql.json`, {
			method: "POST", redirect: "manual", signal: AbortSignal.timeout(20000),
			headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
			body: JSON.stringify({ query, variables }),
		});
		if (res.status === 401 && currentEnv.SHOPIFY_PL_CLIENT_ID && currentEnv.SHOPIFY_PL_CLIENT_SECRET) {
			if (cachedAccessToken?.token === token) cachedAccessToken = null;
			if (attempt === 0) { await res.body?.cancel(); continue; }
		}
		if (!res.ok) throw new Error(`Shopify PL Admin HTTP ${res.status}`);
		const data: any = await res.json().catch(() => null);
		if (data?.errors?.length) {
			const denied = data.errors.some((e: any) => e?.extensions?.code === "ACCESS_DENIED");
			throw new Error(denied ? "Shopify PL scope denied" : "Shopify PL query failed");
		}
		if (!data?.data) throw new Error("Invalid Shopify PL Admin response");
		return data.data;
	}
	throw new Error("Shopify PL authorization failed");
}

async function plLedger(first: number, after?: string, payout?: string) {
	const data = await shopifyGraphql(
		`query PLSettlement($first: Int!, $after: String, $filter: String) {
			shopifyPaymentsAccount {
				balanceTransactions(first: $first, after: $after, reverse: true, query: $filter) {
					pageInfo { hasNextPage endCursor }
					nodes {
						id transactionDate type test
						associatedOrder { id }
						associatedPayout { id status }
						amount { amount currencyCode }
						fee { amount currencyCode }
						net { amount currencyCode }
					}
				}
			}
		}`,
		{ first, after: after || null, filter: payout ? "payments_transfer_id:" + payout : null },
	);
	const ledger = data.shopifyPaymentsAccount?.balanceTransactions;
	if (!Array.isArray(ledger?.nodes)) throw new Error("Shopify Payments is unavailable");
	return ledger;
}

function createShopifyServer() {
	const server = new McpServer({
		name: "PetsChoice Shopify Poland Connector",
		version: "1.2.0",
	});

	server.registerTool(
		"shopify_pl_store_identity",
		{
			description: "Verify which Shopify Poland store is connected. Read-only.",
			inputSchema: z.object({}),
		},
		async () => {
			try {
				const data = await shopifyGraphql(`
					query StoreIdentity {
						shop {
							name
							myshopifyDomain
							primaryDomain { host url }
							currencyCode
						}
					}
				`);
				const payments = await plLedger(1).then(
					(page) => page.nodes.length ? "verified" : "empty",
					(error) => error?.message === "Shopify PL scope denied" ? "scope_denied" : "unavailable",
				);
				return jsonText({ ...data.shop, payments });
			} catch (error: any) {
				return jsonText({ error: error?.message || String(error) }, true);
			}
		},
	);

	server.registerTool(
		"shopify_pl_order_by_id",
		{
			description: "Read a Shopify Poland order by numeric Shopify order ID or full gid. Includes source/payment diagnostics; read-only and no customer PII.",
			inputSchema: z.object({ order_id: z.string().min(1) }),
		},
		async ({ order_id }) => {
			try {
				const gid = order_id.startsWith("gid://shopify/Order/")
					? order_id
					: `gid://shopify/Order/${order_id.replace(/\D/g, "")}`;
				const data = await shopifyGraphql(
					`query OrderById($id: ID!) {
						order(id: $id) {
							id name createdAt processedAt currencyCode
							displayFinancialStatus displayFulfillmentStatus test
							sourceName paymentGatewayNames tags
							totalPriceSet { shopMoney { amount currencyCode } }
							currentTotalPriceSet { shopMoney { amount currencyCode } }
							totalRefundedSet { shopMoney { amount currencyCode } }
							lineItems(first: 50) {
								nodes { title quantity sku originalUnitPriceSet { shopMoney { amount currencyCode } } }
							}
						}
					}`,
					{ id: gid },
				);
				return jsonText({ requested_id: order_id, order: data.order });
			} catch (error: any) {
				return jsonText({ error: error?.message || String(error) }, true);
			}
		},
	);

	server.registerTool(
		"shopify_pl_orders_between",
		{
			description: "Read Shopify Poland orders created in a date range for GA4 reconciliation. Read-only; returns up to 100 orders.",
			inputSchema: z.object({
				start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
				end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
			}),
		},
		async ({ start_date, end_date }) => {
			try {
				const search = `created_at:>=${start_date} created_at:<=${end_date}T23:59:59`;
				const data = await shopifyGraphql(
					`query OrdersBetween($query: String!) {
						orders(first: 100, query: $query, sortKey: CREATED_AT) {
							nodes {
								id name createdAt processedAt currencyCode
								displayFinancialStatus displayFulfillmentStatus test
								sourceName paymentGatewayNames tags
								totalPriceSet { shopMoney { amount currencyCode } }
								currentTotalPriceSet { shopMoney { amount currencyCode } }
							}
							pageInfo { hasNextPage endCursor }
						}
					}`,
					{ query: search },
				);
				return jsonText({ start_date, end_date, ...data.orders });
			} catch (error: any) {
				return jsonText({ error: error?.message || String(error) }, true);
			}
		},
	);

	server.registerTool(
		"shopify_pl_payments_ledger",
		{
			description: "Read Shopify Payments PL ledger, fees, refunds and payout IDs. Optional numeric payout ID. Use endCursor for the next page.",
			inputSchema: z.object({
				payout_id: z.string().regex(/^\d{1,22}$/).optional(),
				after: z.string().min(1).max(2048).optional(),
			}),
		},
		async ({ payout_id, after }) => {
			try {
				return jsonText(await plLedger(50, after, payout_id));
			} catch (error: any) {
				return jsonText({ error: error?.message || "PL ledger unavailable" }, true);
			}
		},
	);

	return server;
}

const shopifyMcpHandler = createMcpHandler(createShopifyServer);

export async function handleShopifyRequest(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response | null> {
	currentEnv = env as ShopifyEnv;
	const url = new URL(request.url);
	if (url.pathname !== "/shopify-pl-mcp") return null;

	const rewritten = new URL(request.url);
	rewritten.pathname = "/mcp";
	return shopifyMcpHandler(new Request(rewritten.toString(), request), env, ctx);
}
