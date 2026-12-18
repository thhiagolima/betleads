/**
 * A sessão do token ainda existe? O access token do Supabase continua com
 * assinatura válida até expirar (até 1 h) mesmo depois de a sessão ser
 * apagada (revogação, desativação, logout em outro lugar). Perguntar ao Auth
 * (/auth/v1/user) faz a revogação valer na hora: ele responde
 * `session_not_found` quando a sessão do token não existe mais.
 *
 * Guarda a resposta por 1 minuto por token para não pagar a consulta a cada
 * chamada. Se o Auth estiver fora (5xx, rede), não bloqueia ninguém: o token
 * já tem assinatura conferida e o nível (aal2) exigido.
 */

const TTL_MS = 60_000;
const MAX_ENTRIES = 5_000;

/** Respostas do Auth que significam "este token não tem mais sessão/usuário". */
const DEAD_ERROR_CODES = new Set(["session_not_found", "user_not_found", "user_banned"]);

type Entry = { alive: boolean; until: number };
const cache = new Map<string, Entry>();

export function resetSessionAliveCache() {
  cache.clear();
}

function remember(token: string, alive: boolean, now: number) {
  if (cache.size >= MAX_ENTRIES) {
    for (const [key, entry] of cache) {
      if (entry.until <= now) cache.delete(key);
    }
    if (cache.size >= MAX_ENTRIES) cache.clear();
  }
  cache.set(token, { alive, until: now + TTL_MS });
}

/** true = sessão existe; false = revogada; null = não deu para saber (não bloqueia). */
export async function isSessionAlive(
  token: string,
  opts: {
    url?: string;
    apiKey?: string;
    fetchImpl?: typeof fetch;
    now?: number;
  } = {},
): Promise<boolean | null> {
  const now = opts.now ?? Date.now();
  const cached = cache.get(token);
  if (cached && cached.until > now) return cached.alive;

  const url = opts.url ?? process.env.SUPABASE_URL;
  const apiKey = opts.apiKey ?? process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !apiKey) return null;

  let response: Response;
  try {
    response = await (opts.fetchImpl ?? fetch)(`${url.replace(/\/$/, "")}/auth/v1/user`, {
      headers: { apikey: apiKey, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    console.warn("[auth] não foi possível conferir a sessão", (error as Error).message);
    return null;
  }

  if (response.ok) {
    remember(token, true, now);
    return true;
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    const body = (await response.json().catch(() => null)) as { error_code?: string } | null;
    if (body?.error_code && DEAD_ERROR_CODES.has(body.error_code)) {
      remember(token, false, now);
      return false;
    }
  }
  return null;
}
