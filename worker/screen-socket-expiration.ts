export const SCREEN_EXPIRATION_HEADER = "X-Bingo-Screen-Expires-At";

export function readScreenSocketDeadline(request: Request): number | null {
  const expiration = Number(request.headers.get(SCREEN_EXPIRATION_HEADER));
  const now = Date.now();
  return Number.isSafeInteger(expiration) && expiration > now
    ? Math.min(expiration, now + 30 * 60 * 1_000)
    : null;
}

type SocketAttachment = {
  expires_at?: unknown;
};

export function isScreenSocketAuthorized(socket: WebSocket): boolean {
  const expiration = readExpiration(socket);
  if (expiration !== null && expiration > Date.now()) return true;
  safeClose(socket, 1012, "screen authorization refresh");
  return false;
}

export async function scheduleScreenSocketExpiration(
  ctx: DurableObjectState,
  tag: string,
): Promise<void> {
  const nextExpiration = findNextExpiration(ctx.getWebSockets(tag));
  if (nextExpiration === null) return;

  const existingAlarm = await ctx.storage.getAlarm();
  if (existingAlarm === null || nextExpiration < existingAlarm) {
    await ctx.storage.setAlarm(nextExpiration);
  }
}

export async function expireScreenSockets(ctx: DurableObjectState, tag: string): Promise<void> {
  const now = Date.now();
  let nextExpiration: number | null = null;

  for (const socket of ctx.getWebSockets(tag)) {
    const expiration = readExpiration(socket);
    if (expiration === null || expiration <= now) {
      safeClose(socket, 1012, "screen authorization refresh");
      continue;
    }
    nextExpiration = nextExpiration === null ? expiration : Math.min(nextExpiration, expiration);
  }

  if (nextExpiration === null) {
    await ctx.storage.deleteAlarm();
  } else {
    await ctx.storage.setAlarm(nextExpiration);
  }
}

function findNextExpiration(sockets: WebSocket[]): number | null {
  let nextExpiration: number | null = null;
  for (const socket of sockets) {
    const expiration = readExpiration(socket);
    if (expiration === null) return Date.now();
    nextExpiration = nextExpiration === null ? expiration : Math.min(nextExpiration, expiration);
  }
  return nextExpiration;
}

function readExpiration(socket: WebSocket): number | null {
  try {
    const attachment = socket.deserializeAttachment() as SocketAttachment | null;
    if (
      attachment === null ||
      typeof attachment.expires_at !== "number" ||
      !Number.isFinite(attachment.expires_at)
    ) {
      return null;
    }
    return attachment.expires_at;
  } catch {
    return null;
  }
}

function safeClose(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // The peer may already be closing; the next scan will no longer include it.
  }
}
