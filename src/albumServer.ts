import http from "http";
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp = require("sharp") as (input: string) => { rotate(): { toFile(p: string): Promise<void> }; resize(w: number, h: number, opts?: object): { toFile(p: string): Promise<void> }; metadata(): Promise<{ width?: number; height?: number }> };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const exifr = require("exifr") as { parse(file: string, opts: unknown): Promise<Record<string, unknown> | null> };
type BusboyFile = { filename: string; encoding: string; mimeType: string };
type BusboyInstance = { on(e: "file", cb: (f: string, s: NodeJS.ReadableStream, i: BusboyFile) => void): BusboyInstance; on(e: "field", cb: (name: string, val: string) => void): BusboyInstance; on(e: "error", cb: (err: Error) => void): BusboyInstance; };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Busboy = require("busboy") as (opts: { headers: Record<string, string | string[] | undefined>; limits?: { files?: number; fileSize?: number } }) => BusboyInstance;
import type { Client, Guild } from "discord.js";
import { eventStates, DATA_DIR, persistState } from "./state";
import { PHOTO_STORAGE_PATH, ensureAlbumDirs, StorageUnavailableError } from "./photoStorage";
import { getClientIp, anonRateLimit } from "./rateLimit";
import { config } from "./config";
import { handleAuthRoutes, isValidSession, getSessionUser, getTokenFromRequest, sendJson, send401 } from "./auth";
import { handleReviewRoutes } from "./reviews";
import { handleLocationRoutes } from "./location";
import { handleSnekRoutes } from "./snekMembers";
import { smartSearchPhotoIds, smartSearchStatus } from "./smartSearch";
import { handleFaceRoutes, photosOfUser } from "./faces";
import { handleCountersRoutes } from "./countersApp";
import { handleCalendarRoutes } from "./calendarFeed";
import { handleEventRoutes } from "./eventCreation";
import { handleEventEditRoutes } from "./eventEditing";
import { dbHasAlbum, dbUpdateAlbum, dbDeleteAlbum, dbAddUploadedPhoto, dbGetAlbumWithPhotos, dbGetAllAlbumsWithPhotos, dbCreateAlbum, dbUpsertUser, dbAddAlbumMember, dbRemoveAlbumMember, dbHideAlbumMember, dbUnhideAlbumMember, dbGetAllAlbumMembers, dbGetAllUsers, dbGetUserById, dbCreateGuestUser, dbDeleteUser, dbDeletePhoto, dbCreateAlbumShare, dbGetAlbumShare, dbGetPhotoCount, dbGetAlbumCount, dbVotePhoto, dbSetPhotoTagged, dbGetPhotoVotes, dbGetAlbumVotes, dbSetPhotoCaption, dbListTables, dbTablePage, dbSearchPhotos, dbGetAlbumLocations, dbAddAlbumLocation, dbDeleteAlbumLocation, dbReorderAlbumLocations, dbSetLocationCoords, dbRenameAlbumLocation, dbSetPhotoLocation, dbSetPhotoTakenAt } from "./db";

const getBaseUrl = () => process.env.ALBUM_BASE_URL ?? "http://localhost:3000";

type UpdateEventMessagesFn = (guild: Guild, channelId: string) => Promise<void>;
let updateEventMessagesFn: UpdateEventMessagesFn | null = null;
export function setUpdateEventMessages(fn: UpdateEventMessagesFn) { updateEventMessagesFn = fn; }

let albumDiscordClient: Client | null = null;
export function setAlbumDiscordClient(client: Client) { albumDiscordClient = client; }

// Site uploads arrive one photo per request, so each person's batch is gathered up and announced in
// the event's Discord channel once they've gone quiet for a bit.
const UPLOAD_ANNOUNCE_DELAY_MS = 2 * 60 * 1000;
const pendingUploadAnnouncements = new Map<string, { count: number; timer: NodeJS.Timeout }>();

function queueUploadAnnouncement(channelId: string, userId: string, name: string): void {
  if (channelId.startsWith("web_") || !eventStates.has(channelId)) return;
  const key = `${channelId}:${userId}`;
  const existing = pendingUploadAnnouncements.get(key);
  if (existing) clearTimeout(existing.timer);
  const count = (existing?.count ?? 0) + 1;
  const timer = setTimeout(async () => {
    pendingUploadAnnouncements.delete(key);
    try {
      const channel = await albumDiscordClient?.channels.fetch(channelId);
      if (!channel?.isSendable()) return;
      const photos = count === 1 ? "1 photo" : `${count} photos`;
      await channel.send(`**${name}** uploaded **${photos}** to the album. ${getBaseUrl()}/archives/albums/${channelId}?sort=newest`);
    } catch (e) { console.error("Failed to announce site upload to Discord:", e); }
  }, UPLOAD_ANNOUNCE_DELAY_MS);
  pendingUploadAnnouncements.set(key, { count, timer });
}

const MIME: Record<string, string> = {
  ".html": "text/html", ".js": "application/javascript", ".css": "text/css",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

// The installable apps: each is a section of the site with its own manifest, icons and service worker
// in web/public (kept in step with web/src/utils/pwa.ts). Their pages are sent with the head tags that
// make them installable.
const INSTALLABLE_APPS = [
  { scope: "/reviews", title: "Brunch Reviews", homeScreenName: "Reviews", assets: "/reviews-app", serviceWorker: "/reviews-sw.js", themeColor: "#f5f0e6" },
  { scope: "/archives", title: "Photo Archives", homeScreenName: "Archives", assets: "/photos-app", serviceWorker: "/photos-sw.js", themeColor: "#1e1e2e" },
].map(app => ({
  ...app,
  head: [
    `<link rel="manifest" href="${app.assets}/manifest.webmanifest" />`,
    `<link rel="apple-touch-icon" href="${app.assets}/apple-touch-icon.png" />`,
    `<meta name="apple-mobile-web-app-title" content="${app.homeScreenName}" />`,
    `<meta name="mobile-web-app-capable" content="yes" />`,
    `<meta name="apple-mobile-web-app-capable" content="yes" />`,
    `<meta name="theme-color" content="${app.themeColor}" />`,
  ].join("\n  "),
}));

// Stream a file to the response, handling read errors (e.g. EIO from a failing drive / bad sector)
// gracefully instead of letting the stream's unhandled "error" event crash the process. The 200
// header is deferred until the file actually opens so an open-time failure can still return 500.
function serveFile(filePath: string, contentType: string, res: http.ServerResponse): void {
  const stream = fs.createReadStream(filePath);
  stream.on("error", (e) => {
    console.error("[serve] read failed for", filePath, e);
    if (!res.headersSent) { res.writeHead(500); res.end("Read error"); }
    else res.destroy();
  });
  stream.once("open", () => {
    res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "private, max-age=3600" });
    stream.pipe(res);
  });
}

// Timestamped, attributed log line for a photo upload attempt so failures can be traced to a
// specific user/time in snek.log (e.g. "a friend's upload failed around 3pm"). Failures include
// the underlying error; successes and the start marker use console.log.
function uploadLog(channelId: string, who: string, filename: string, outcome: string, err?: unknown): void {
  const line = `[upload ${new Date().toISOString()}] ${who} "${filename}" album=${channelId} -> ${outcome}`;
  if (err !== undefined) console.error(line, err);
  else console.log(line);
}

// Raw table browsing exposes every column (emails, Discord IDs), so it is admin-only.
function isAdminRequest(req: http.IncomingMessage): boolean {
  const user = getSessionUser(getTokenFromRequest(req));
  return !!user && (dbGetUserById(user.userId)?.level ?? 0) >= 2;
}

// Only someone who unlocked the share with its password can know this key (it needs the password hash).
function shareAccessKey(shareToken: string, passwordHash: string): string {
  return crypto.createHash("sha256").update(`${shareToken}:${passwordHash}:access`).digest("base64url");
}

// Share viewers fetch full-size photos with ?share=<token>&key=<key>, valid only for that share's album.
function hasShareAccess(req: http.IncomingMessage, channelId: string): boolean {
  const params = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
  const shareToken = params.get("share");
  const key = params.get("key");
  if (!shareToken || !key) return false;
  const share = dbGetAlbumShare(shareToken);
  return !!share && share.channelId === channelId && key === shareAccessKey(shareToken, share.passwordHash);
}

export function startWebServer(): void {
  if (!config.albumsEnabled) return;
  const port = parseInt(process.env.ALBUM_PORT ?? "3000");
  const webDist = path.join(__dirname, "..", "web", "dist");

  http.createServer((req, res) => {
    const url = (req.url ?? "/").split("?")[0];
    const method = req.method ?? "GET";

    // Throttle anonymous clients on the public browsing endpoints to deter mass scraping.
    // Logged-in users are exempt; login, the SPA shell and static assets are never limited.
    const isBrowsePath = method === "GET" && (
      url.startsWith("/thumbnails/") || url === "/api/albums" || /^\/api\/album\/[^/]+$/.test(url)
    );
    if (isBrowsePath && !isValidSession(getTokenFromRequest(req))) {
      const wait = anonRateLimit(getClientIp(req));
      if (wait > 0) {
        res.writeHead(429, { "Retry-After": String(wait), "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Too many requests — please slow down." }));
        return;
      }
    }

    if (handleCountersRoutes(req, res)) return;

    // The Todo widget's Android app (Desktop\TodoWidget), built on this server into ~/todo-widget/todo.apk
    if (url === "/todo/todo.apk" && (method === "GET" || method === "HEAD")) {
      const apk = path.join(os.homedir(), "todo-widget", "todo.apk");
      if (!fs.existsSync(apk)) { res.writeHead(404); res.end("Not built yet"); return; }
      res.setHeader("Content-Disposition", 'attachment; filename="todo.apk"');
      serveFile(apk, "application/vnd.android.package-archive", res);
      return;
    }
    // The newest build's number, which the app checks every few hours to update itself
    if (url === "/todo/version.json" && (method === "GET" || method === "HEAD")) {
      const versionFile = path.join(os.homedir(), "todo-widget", "version.json");
      if (!fs.existsSync(versionFile)) { res.writeHead(404); res.end("Not built yet"); return; }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(fs.readFileSync(versionFile));
      return;
    }
    // Allowance, the Android app-time limiter (Desktop\Allowance), built on this server into ~/allowance
    if (url === "/allowance/allowance.apk" && (method === "GET" || method === "HEAD")) {
      const apk = path.join(os.homedir(), "allowance", "allowance.apk");
      if (!fs.existsSync(apk)) { res.writeHead(404); res.end("Not built yet"); return; }
      res.setHeader("Content-Disposition", 'attachment; filename="allowance.apk"');
      serveFile(apk, "application/vnd.android.package-archive", res);
      return;
    }
    if (url === "/allowance/version.json" && (method === "GET" || method === "HEAD")) {
      const versionFile = path.join(os.homedir(), "allowance", "version.json");
      if (!fs.existsSync(versionFile)) { res.writeHead(404); res.end("Not built yet"); return; }
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(fs.readFileSync(versionFile));
      return;
    }
    if (handleCalendarRoutes(req, res)) return;
    if (handleEventRoutes(req, res)) return;
    if (handleEventEditRoutes(req, res)) return;
    if (handleAuthRoutes(req, res)) return;
    if (handleReviewRoutes(req, res)) return;
    if (handleLocationRoutes(req, res)) return;
    if (handleSnekRoutes(req, res)) return;
    if (handleFaceRoutes(req, res)) return;

    if (url === "/api/status" && method === "GET") {
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      try {
        const statPath = fs.existsSync(PHOTO_STORAGE_PATH) ? PHOTO_STORAGE_PATH : DATA_DIR;
        const stats = fs.statfsSync(statPath);
        const total = stats.blocks * stats.bsize;
        const available = stats.bavail * stats.bsize;
        const used = total - available;
        sendJson(res, 200, { total, used, available, photoCount: dbGetPhotoCount(), albumCount: dbGetAlbumCount() });
      } catch (e) {
        sendJson(res, 500, { error: "Failed" });
      }
      return;
    }

    if (url === "/api/db/tables" && method === "GET") {
      if (!isValidSession(getTokenFromRequest(req))) { send401(res); return; }
      if (!isAdminRequest(req)) { sendJson(res, 403, { error: "Admins only" }); return; }
      sendJson(res, 200, { tables: dbListTables() });
      return;
    }

    const dbTableMatch = url.match(/^\/api\/db\/table\/([^/?]+)(\?.*)?$/);
    if (dbTableMatch && method === "GET") {
      if (!isValidSession(getTokenFromRequest(req))) { send401(res); return; }
      if (!isAdminRequest(req)) { sendJson(res, 403, { error: "Admins only" }); return; }
      const table = decodeURIComponent(dbTableMatch[1]);
      const rawUrl = req.url ?? "";
      const params = new URLSearchParams(rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?") + 1) : "");
      const page = Math.max(0, parseInt(params.get("page") ?? "0") || 0);
      const pageSize = 50;
      try {
        sendJson(res, 200, { ...dbTablePage(table, page, pageSize), page, pageSize });
      } catch { sendJson(res, 400, { error: "Unknown table" }); }
      return;
    }

    if (url.startsWith("/api/photos/search") && method === "GET") {
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      const sessionUser = getSessionUser(token!);
      const params = new URLSearchParams(req.url?.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "");
      const uploadedById = params.get("uploadedById") || undefined;
      const taggedUserId = params.get("taggedUserId") || undefined;
      const query = (params.get("q") ?? "").trim().slice(0, 200);
      const sort = (params.get("sort") ?? (query ? "relevance" : "top")) as "newest" | "oldest" | "top" | "newest_taken" | "oldest_taken" | "relevance";
      const page = Math.max(0, parseInt(params.get("page") ?? "0") || 0);
      const pageSize = Math.min(200, Math.max(1, parseInt(params.get("pageSize") ?? "40") || 40));
      const isAdmin = sessionUser ? (dbGetUserById(sessionUser.userId)?.level ?? 0) >= 2 : false;
      const accessCheckUserId = isAdmin ? undefined : sessionUser?.userId;
      // Photos of me: only ever your own face, and only once you've opted in.
      const ofMe = params.get("me") === "1" && sessionUser ? photosOfUser(sessionUser.userId) : undefined;
      if (ofMe === null) { sendJson(res, 409, { error: "Add a selfie to turn on Photos of Me" }); return; }
      (query ? smartSearchPhotoIds(query) : Promise.resolve(undefined))
        .then(smartIds => {
          // Both: the photos you're in that match the query, in the order the query ranks them.
          const photoIds = smartIds && ofMe ? (s => smartIds.filter(id => s.has(id)))(new Set(ofMe)) : smartIds ?? ofMe;
          sendJson(res, 200, dbSearchPhotos({ uploadedById, taggedUserId, sort, page, pageSize, userId: sessionUser?.userId, accessCheckUserId, photoIds }));
        })
        .catch(e => { console.error("[smart-search] query failed:", e); if (!res.headersSent) sendJson(res, 503, { error: "Smart search isn't available right now" }); });
      return;
    }

    if (url === "/api/photos/smart-search-status" && method === "GET") {
      if (!isValidSession(getTokenFromRequest(req))) { send401(res); return; }
      sendJson(res, 200, smartSearchStatus());
      return;
    }

    if (url === "/api/albums" && method === "GET") {
      const token = getTokenFromRequest(req);
      const sessionUserId = isValidSession(token) ? getSessionUser(token)?.userId : undefined;
      if (!sessionUserId) { sendJson(res, 200, []); return; }
      const isAdmin = (dbGetUserById(sessionUserId)?.level ?? 0) >= 2;
      const albums = dbGetAllAlbumsWithPhotos(isAdmin ? undefined : sessionUserId).map(a => {
        const state = eventStates.get(a.channelId);
        const members = a.members.filter(m => (state?.members.get(m.userId)?.status ?? null) !== "decline");
        return { ...a, members };
      });
      sendJson(res, 200, albums);
      return;
    }

    if (url === "/api/albums" && method === "POST") {
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { name, location, startDate, endDate, groupId } = JSON.parse(body);
          if (!name || !startDate) {
            sendJson(res, 400, { error: "name and startDate are required" }); return;
          }
          const album = dbCreateAlbum(name, startDate, endDate || undefined, groupId ?? null);
          if (location?.trim()) dbAddAlbumLocation(album.channelId, location.trim());
          const creator = getSessionUser(token);
          if (creator) {
            dbUpsertUser(creator.userId, creator.displayName, creator.avatarUrl);
            dbAddAlbumMember(album.channelId, creator.userId);
          }
          sendJson(res, 201, { ...album, photos: [], members: creator ? [{ userId: creator.userId, displayName: creator.displayName, avatarUrl: creator.avatarUrl }] : [] });
        } catch (e) {
          sendJson(res, 500, { error: "Failed to create album" });
        }
      });
      return;
    }

    // PUT /api/album/:id — update album metadata
    if (url.match(/^\/api\/album\/[^/]+$/) && method === "PUT") {
      const channelId = url.slice("/api/album/".length);
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      if (!dbHasAlbum(channelId)) { sendJson(res, 404, { error: "Not found" }); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", async () => {
        try {
          const { name, startDate, endDate, groupId } = JSON.parse(body);
          if (!name?.trim()) { sendJson(res, 400, { error: "name is required" }); return; }
          const updated = dbUpdateAlbum(channelId, name, startDate || undefined, endDate || undefined, groupId ?? null);
          // Sync to Discord if this is a real event channel
          if (!channelId.startsWith("web_") && albumDiscordClient) {
            const state = eventStates.get(channelId);
            if (state) {
              state.eventName = name;
              persistState();
              const guild = albumDiscordClient.guilds.cache.get(process.env.GUILD_ID ?? "");
              if (guild && updateEventMessagesFn) updateEventMessagesFn(guild, channelId).catch(e => console.error("Failed to sync album edit to Discord:", e));
            }
          }
          sendJson(res, 200, updated);
        } catch (e) {
          sendJson(res, 500, { error: "Update failed" });
        }
      });
      return;
    }

    // DELETE /api/album/:id — delete an album and all its photos/members/locations/shares
    if (url.match(/^\/api\/album\/[^/]+$/) && method === "DELETE") {
      const channelId = url.slice("/api/album/".length);
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      if (!dbHasAlbum(channelId)) { sendJson(res, 404, { error: "Not found" }); return; }
      dbDeleteAlbum(channelId);
      try { fs.rmSync(path.join(PHOTO_STORAGE_PATH, channelId), { recursive: true, force: true }); } catch (e) { console.error("Failed to remove album photo directory:", e); }
      sendJson(res, 200, { ok: true });
      return;
    }

    // GET /api/album/:id/locations
    if (url.match(/^\/api\/album\/[^/]+\/locations$/) && method === "GET") {
      const channelId = url.split("/")[3];
      if (!isValidSession(getTokenFromRequest(req))) { send401(res); return; }
      sendJson(res, 200, dbGetAlbumLocations(channelId));
      return;
    }

    // POST /api/album/:id/locations
    if (url.match(/^\/api\/album\/[^/]+\/locations$/) && method === "POST") {
      const channelId = url.split("/")[3];
      if (!isValidSession(getTokenFromRequest(req))) { send401(res); return; }
      if (!dbHasAlbum(channelId)) { sendJson(res, 404, { error: "Not found" }); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { name } = JSON.parse(body);
          if (!name?.trim()) { sendJson(res, 400, { error: "name is required" }); return; }
          const loc = dbAddAlbumLocation(channelId, name.trim());
          if (!loc) { sendJson(res, 409, { error: "Location already exists" }); return; }
          sendJson(res, 201, loc);
        } catch { sendJson(res, 500, { error: "Failed" }); }
      });
      return;
    }

    // DELETE /api/album/:id/locations/:locId
    if (url.match(/^\/api\/album\/[^/]+\/locations\/\d+$/) && method === "DELETE") {
      if (!isValidSession(getTokenFromRequest(req))) { send401(res); return; }
      const locId = parseInt(url.split("/")[5]);
      dbDeleteAlbumLocation(locId);
      sendJson(res, 200, { ok: true });
      return;
    }

    // PUT /api/album-location/:id/coords — save geocoded coords
    if (url.match(/^\/api\/album-location\/\d+\/coords$/) && method === "PUT") {
      const locId = parseInt(url.split("/")[3]);
      if (!isValidSession(getTokenFromRequest(req))) { send401(res); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { lat, lon } = JSON.parse(body);
          dbSetLocationCoords(locId, lat, lon);
          sendJson(res, 200, { ok: true });
        } catch { sendJson(res, 400, { error: "Invalid body" }); }
      });
      return;
    }

    // PUT /api/album-location/:id/name — rename location
    if (url.match(/^\/api\/album-location\/\d+\/name$/) && method === "PUT") {
      const locId = parseInt(url.split("/")[3]);
      if (!isValidSession(getTokenFromRequest(req))) { send401(res); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { name } = JSON.parse(body);
          if (!name?.trim()) { sendJson(res, 400, { error: "Name required" }); return; }
          dbRenameAlbumLocation(locId, name);
          sendJson(res, 200, { ok: true });
        } catch { sendJson(res, 400, { error: "Invalid body" }); }
      });
      return;
    }

    // PUT /api/album/:id/locations/order — reorder locations
    if (url.match(/^\/api\/album\/[^/]+\/locations\/order$/) && method === "PUT") {
      const channelId = url.split("/")[3];
      if (!isValidSession(getTokenFromRequest(req))) { send401(res); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { ids } = JSON.parse(body);
          dbReorderAlbumLocations(channelId, ids);
          sendJson(res, 200, { ok: true });
        } catch { sendJson(res, 400, { error: "Invalid body" }); }
      });
      return;
    }

    // POST /api/album/:id/photos — upload a photo file
    if (url.match(/^\/api\/album\/[^/]+\/photos$/) && method === "POST") {
      const channelId = url.split("/")[3];
      const token = getTokenFromRequest(req);
      const uploader = getSessionUser(token);
      if (!uploader) { send401(res); return; }
      const who = uploader.displayName;
      if (!dbHasAlbum(channelId)) { sendJson(res, 404, { error: "Album not found" }); return; }
      let albumDir: string, thumbDir: string;
      try {
        ({ albumDir, thumbDir } = ensureAlbumDirs(channelId));
      } catch (e) {
        uploadLog(channelId, who, "(unknown)", "FAILED: storage unavailable (drive mount)", e);
        sendJson(res, 503, { error: "Photo storage is temporarily unavailable, please try again shortly" });
        return;
      }
      const bb = Busboy({ headers: req.headers, limits: { files: 1, fileSize: 50 * 1024 * 1024 } });
      let responded = false;
      bb.on("file", (_field, fileStream, { filename, mimeType }) => {
        if (!mimeType.startsWith("image/")) {
          fileStream.resume();
          if (!responded) { responded = true; uploadLog(channelId, who, filename, `FAILED: not an image (${mimeType})`); sendJson(res, 400, { error: "Only images allowed" }); }
          return;
        }
        uploadLog(channelId, who, filename, "started");
        const ext = path.extname(filename) || ".jpg";
        const name = crypto.randomBytes(16).toString("hex") + ext;
        const filePath = path.join(albumDir, name);
        const writeStream = fs.createWriteStream(filePath);
        // File exceeded busboy's 50MB limit — the stream is truncated, so discard rather than store a corrupt image.
        fileStream.on("limit", () => {
          uploadLog(channelId, who, filename, "FAILED: file exceeds 50MB limit");
          writeStream.destroy();
          fs.unlink(filePath, () => {});
          if (!responded) { responded = true; sendJson(res, 413, { error: "Image exceeds the 50MB limit" }); }
        });
        // Read-side failure (e.g. client aborted, or EIO surfacing back through the pipe).
        fileStream.on("error", (e) => {
          uploadLog(channelId, who, filename, "FAILED: read/connection error", e);
          writeStream.destroy();
          fs.unlink(filePath, () => {});
          if (!responded) { responded = true; sendJson(res, 500, { error: "Upload failed" }); }
        });
        fileStream.pipe(writeStream);
        writeStream.on("finish", async () => {
          if (responded) return;
          responded = true;
          const thumbPath = path.join(thumbDir, name);
          let takenAt: string | undefined;
          try {
            const exif = await exifr.parse(filePath, { exif: true });
            const raw = exif?.DateTimeOriginal ?? exif?.CreateDate ?? exif?.DateTime;
            if (raw instanceof Date && !isNaN(raw.getTime())) {
              takenAt = raw.toISOString();
            } else if (typeof raw === "string") {
              const normalized = raw.replace(/^(\d{4}):(\d{2}):(\d{2})/, "$1-$2-$3");
              const d = new Date(normalized);
              if (!isNaN(d.getTime())) takenAt = d.toISOString();
            }
          } catch (e) { console.error("[upload] EXIF parse failed:", e); }
          try {
            const tmpPath = filePath + ".tmp";
            await sharp(filePath).rotate().toFile(tmpPath);
            fs.renameSync(tmpPath, filePath);
          } catch (e) { console.error("Auto-rotate failed:", e); }
          let width = 0, height = 0;
          try {
            const meta = await sharp(filePath).metadata();
            width = meta.width ?? 0; height = meta.height ?? 0;
          } catch (e) { console.error("Failed to read image dimensions:", e); }
          if (!takenAt) {
            const mFull = filename.match(/(20\d{6})[_-](\d{6})/);
            const mDate = !mFull && filename.match(/(?<![0-9])(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?![0-9])/);
            if (mFull) {
              const ds = `${mFull[1].slice(0,4)}-${mFull[1].slice(4,6)}-${mFull[1].slice(6,8)}T${mFull[2].slice(0,2)}:${mFull[2].slice(2,4)}:${mFull[2].slice(4,6)}`;
              const d = new Date(ds);
              if (!isNaN(d.getTime())) takenAt = d.toISOString();
            } else if (mDate) {
              const ds = `${mDate[1]}-${mDate[2]}-${mDate[3]}T12:00:00`;
              const d = new Date(ds);
              if (!isNaN(d.getTime())) takenAt = d.toISOString();
            }
          }
          try {
            await sharp(filePath).resize(256, 256, { fit: "outside", withoutEnlargement: true }).toFile(thumbPath);
          } catch (e) { console.error("Thumbnail generation failed:", e); }
          const photoUrl = `/uploads/${channelId}/${name}`;
          const photo = dbAddUploadedPhoto(channelId, photoUrl, name, uploader.userId, width, height, takenAt, undefined, undefined, filename);
          uploadLog(channelId, who, filename, `ok (${width}x${height})`);
          queueUploadAnnouncement(channelId, uploader.userId, who);
          sendJson(res, 201, photo);
        });
        // Write-side failure — most likely EIO from the photo drive dropping mid-upload.
        writeStream.on("error", (e) => {
          uploadLog(channelId, who, filename, "FAILED: write error (storage may have dropped)", e);
          fs.unlink(filePath, () => {});
          if (!responded) { responded = true; sendJson(res, 500, { error: "Write failed — storage may be unavailable, please retry" }); }
        });
      });
      bb.on("error", (e) => {
        uploadLog(channelId, who, "(unknown)", "FAILED: request/parse error", e);
        if (!responded) { responded = true; sendJson(res, 400, { error: "Upload failed" }); }
      });
      req.pipe(bb as unknown as NodeJS.WritableStream);
      return;
    }

    // POST /api/album/:channelId/photos/:photoId/tagged — set tagged people
    if (url.match(/^\/api\/album\/[^/]+\/photos\/\d+\/tagged$/) && method === "POST") {
      const parts = url.split("/");
      const photoId = parseInt(parts[5]);
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { userIds } = JSON.parse(body);
          dbSetPhotoTagged(photoId, Array.isArray(userIds) ? userIds : []);
          sendJson(res, 200, { ok: true });
        } catch { sendJson(res, 500, { error: "Failed" }); }
      });
      return;
    }

    // PATCH /api/album/:channelId/photos/:photoId/caption — set caption
    if (url.match(/^\/api\/album\/[^/]+\/photos\/\d+\/caption$/) && method === "PATCH") {
      const photoId = parseInt(url.split("/")[5]);
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { caption } = JSON.parse(body);
          dbSetPhotoCaption(photoId, caption ?? "");
          sendJson(res, 200, { ok: true });
        } catch { sendJson(res, 500, { error: "Failed" }); }
      });
      return;
    }

    // PUT /api/photo/:photoId/taken — set photo taken date
    if (url.match(/^\/api\/photo\/\d+\/taken$/) && method === "PUT") {
      const photoId = parseInt(url.split("/")[3]);
      if (!isValidSession(getTokenFromRequest(req))) { send401(res); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { takenAt } = JSON.parse(body);
          dbSetPhotoTakenAt(photoId, takenAt ?? null);
          sendJson(res, 200, { ok: true });
        } catch { sendJson(res, 500, { error: "Failed" }); }
      });
      return;
    }

    // PUT /api/photo/:photoId/location — set photo location
    if (url.match(/^\/api\/photo\/\d+\/location$/) && method === "PUT") {
      const photoId = parseInt(url.split("/")[3]);
      if (!isValidSession(getTokenFromRequest(req))) { send401(res); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { locationId } = JSON.parse(body);
          dbSetPhotoLocation(photoId, locationId ?? null);
          sendJson(res, 200, { ok: true });
        } catch { sendJson(res, 500, { error: "Failed" }); }
      });
      return;
    }

    // GET /api/album/:channelId/votes — get all vote breakdowns for an album
    if (url.match(/^\/api\/album\/[^/]+\/votes$/) && method === "GET") {
      const channelId = url.split("/")[3];
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      sendJson(res, 200, dbGetAlbumVotes(channelId));
      return;
    }

    // GET /api/album/:channelId/photos/:photoId/votes — get vote breakdown
    if (url.match(/^\/api\/album\/[^/]+\/photos\/\d+\/votes$/) && method === "GET") {
      const photoId = parseInt(url.split("/")[5]);
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      sendJson(res, 200, dbGetPhotoVotes(photoId));
      return;
    }

    // POST /api/album/:channelId/photos/:photoId/vote — upvote/downvote/fav a photo
    if (url.match(/^\/api\/album\/[^/]+\/photos\/\d+\/vote$/) && method === "POST") {
      const parts = url.split("/");
      const photoId = parseInt(parts[5]);
      const token = getTokenFromRequest(req);
      const sessionUser = token ? getSessionUser(token) : null;
      if (!sessionUser) { send401(res); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { reactType, isSuper } = JSON.parse(body);
          if (!reactType || typeof reactType !== 'string' || reactType.length > 10) {
            sendJson(res, 400, { error: "Invalid react type" }); return;
          }
          const result = dbVotePhoto(photoId, sessionUser.userId, reactType, !!isSuper);
          sendJson(res, 200, result);
        } catch { sendJson(res, 500, { error: "Failed" }); }
      });
      return;
    }

    // DELETE /api/album/:id/photos/:photoId — delete a photo
    if (url.match(/^\/api\/album\/[^/]+\/photos\/\d+$/) && method === "DELETE") {
      const parts = url.split("/");
      const channelId = parts[3];
      const photoId = parseInt(parts[5]);
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      const filename = dbDeletePhoto(photoId);
      if (!filename) { sendJson(res, 404, { error: "Not found" }); return; }
      const albumDir = path.join(PHOTO_STORAGE_PATH, channelId);
      try { fs.unlinkSync(path.join(albumDir, filename)); } catch {}
      try { fs.unlinkSync(path.join(albumDir, "thumbs", filename)); } catch {}
      sendJson(res, 200, { ok: true });
      return;
    }

    // GET /api/album/:id/members — all members including hidden, with RSVP status (for edit modal)
    if (url.match(/^\/api\/album\/[^/]+\/members$/) && method === "GET") {
      const channelId = url.split("/")[3];
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      const state = eventStates.get(channelId);
      const members = dbGetAllAlbumMembers(channelId).map(m => ({ ...m, rsvpStatus: state?.members.get(m.userId)?.status ?? null }));
      sendJson(res, 200, members);
      return;
    }

    // POST /api/album/:id/members — add existing user or create guest and add
    if (url.match(/^\/api\/album\/[^/]+\/members$/) && method === "POST") {
      const channelId = url.split("/")[3];
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { userId, name } = JSON.parse(body);
          let user;
          if (userId) {
            user = dbGetAllUsers().find(u => u.userId === userId);
            if (!user) { sendJson(res, 404, { error: "User not found" }); return; }
          } else if (name?.trim()) {
            user = dbCreateGuestUser(name.trim());
          } else {
            sendJson(res, 400, { error: "userId or name required" }); return;
          }
          dbAddAlbumMember(channelId, user.userId);
          const state = eventStates.get(channelId);
          sendJson(res, 201, { ...user, hidden: 0, rsvpStatus: state?.members.get(user.userId)?.status ?? null });
        } catch {
          sendJson(res, 500, { error: "Failed" });
        }
      });
      return;
    }

    // DELETE /api/album/:id/members/:userId — hide or remove member
    if (url.match(/^\/api\/album\/[^/]+\/members\/[^/]+$/) && method === "DELETE") {
      const parts = url.split("/");
      const channelId = parts[3];
      const userId = parts[5];
      const remove = (req.url ?? "").includes("?remove=true");
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      if (userId.startsWith("guest_")) {
        dbDeleteUser(userId);
      } else if (remove) {
        dbRemoveAlbumMember(channelId, userId);
      } else {
        dbHideAlbumMember(channelId, userId);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // PATCH /api/album/:id/members/:userId — unhide member
    if (url.match(/^\/api\/album\/[^/]+\/members\/[^/]+$/) && method === "PATCH") {
      const parts = url.split("/");
      const channelId = parts[3];
      const userId = parts[5];
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      dbUnhideAlbumMember(channelId, userId);
      sendJson(res, 200, { ok: true });
      return;
    }

    // POST /api/album/:id/share — create a password-protected share link
    if (url.match(/^\/api\/album\/[^/]+\/share$/) && method === "POST") {
      const channelId = url.split("/")[3];
      const token = getTokenFromRequest(req);
      if (!isValidSession(token)) { send401(res); return; }
      if (!dbHasAlbum(channelId)) { sendJson(res, 404, { error: "Not found" }); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { password } = JSON.parse(body);
          if (!password?.trim()) { sendJson(res, 400, { error: "Password required" }); return; }
          const shareToken = crypto.randomBytes(24).toString("base64url");
          const passwordHash = crypto.createHash("sha256").update(shareToken + ":" + password.trim()).digest("hex");
          dbCreateAlbumShare(channelId, shareToken, passwordHash);
          sendJson(res, 201, { url: `${getBaseUrl()}/share/${shareToken}` });
        } catch { sendJson(res, 500, { error: "Failed" }); }
      });
      return;
    }

    // POST /api/share/:token/unlock — verify password and return album data
    if (url.match(/^\/api\/share\/[^/]+\/unlock$/) && method === "POST") {
      const shareToken = url.split("/")[3];
      const share = dbGetAlbumShare(shareToken);
      if (!share) { sendJson(res, 404, { error: "Not found" }); return; }
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        try {
          const { password } = JSON.parse(body);
          const hash = crypto.createHash("sha256").update(shareToken + ":" + (password ?? "")).digest("hex");
          if (hash !== share.passwordHash) { sendJson(res, 401, { error: "Wrong password" }); return; }
          const album = dbGetAlbumWithPhotos(share.channelId);
          if (!album) { sendJson(res, 404, { error: "Album not found" }); return; }
          // Share viewers have no session, so full-size photos carry a key that proves they unlocked this share.
          const key = shareAccessKey(shareToken, share.passwordHash);
          const photos = album.photos.map(p => ({ ...p, url: `${p.url}?share=${shareToken}&key=${key}` }));
          sendJson(res, 200, { groupName: album.groupName, dateText: album.dateText, photos });
        } catch { sendJson(res, 500, { error: "Failed" }); }
      });
      return;
    }

    // GET /api/album/:id
    if (url.match(/^\/api\/album\/[^/]+$/) && method === "GET") {
      const channelId = url.slice("/api/album/".length);
      const token = getTokenFromRequest(req);
      const sessionUser = token ? getSessionUser(token) : null;
      const album = dbGetAlbumWithPhotos(channelId, sessionUser?.userId);
      if (!album) { sendJson(res, 404, { error: "Not found" }); return; }
      const state = eventStates.get(channelId);
      const members = album.members
        .map(m => ({ ...m, rsvpStatus: state?.members.get(m.userId)?.status ?? null }))
        .filter(m => m.rsvpStatus !== "decline");
      sendJson(res, 200, { ...album, members });
      return;
    }

    // GET /thumbnails/:channelId/:filename — serve thumbnail (falls back to full image if thumb missing)
    if (url.startsWith("/thumbnails/")) {
      const parts = url.slice("/thumbnails/".length).split("/");
      if (parts.length < 2) { res.writeHead(400); res.end("Bad request"); return; }
      const [channelId, filename] = parts;
      const thumbPath = path.resolve(PHOTO_STORAGE_PATH, channelId, "thumbs", filename);
      const fullPath = path.resolve(PHOTO_STORAGE_PATH, channelId, filename);
      const storagePrefix = PHOTO_STORAGE_PATH + path.sep;
      const servePath = fs.existsSync(thumbPath) ? thumbPath : fullPath;
      if (!servePath.startsWith(storagePrefix) || !fs.existsSync(servePath)) {
        res.writeHead(404); res.end("Not found"); return;
      }
      const ext = path.extname(filename).toLowerCase();
      const imgMime: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic" };
      serveFile(servePath, imgMime[ext] ?? "application/octet-stream", res);
      return;
    }

    // GET /uploads/:channelId/:filename — serve uploaded photo files (auth required)
    if (url.startsWith("/uploads/")) {
      const parts = url.slice("/uploads/".length).split("/");
      if (parts.length < 2) { res.writeHead(400); res.end("Bad request"); return; }
      const [channelId, filename] = parts;
      if (!isValidSession(getTokenFromRequest(req)) && !hasShareAccess(req, channelId)) {
        res.writeHead(401); res.end("Unauthorized"); return;
      }
      const filePath = path.resolve(PHOTO_STORAGE_PATH, channelId, filename);
      const storagePrefix = PHOTO_STORAGE_PATH + path.sep;
      if (!filePath.startsWith(storagePrefix) || !fs.existsSync(filePath)) {
        res.writeHead(404); res.end("Not found"); return;
      }
      const ext = path.extname(filename).toLowerCase();
      const imgMime: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic" };
      serveFile(filePath, imgMime[ext] ?? "application/octet-stream", res);
      return;
    }

    // The installable apps' manifests, icons and service workers (from web/public).
    // Not hashed, so browsers revalidate them each time.
    if (INSTALLABLE_APPS.some(a => url === a.serviceWorker || url.startsWith(a.assets + "/"))) {
      const filePath = path.join(webDist, url);
      if (!filePath.startsWith(webDist + path.sep) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404); res.end("Not found"); return;
      }
      res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] ?? "application/octet-stream", "Cache-Control": "no-cache" });
      res.end(fs.readFileSync(filePath));
      return;
    }

    // Static files — assets have hashed names; everything else serves index.html for Vue Router
    const resolvedAsset = url.startsWith("/assets/") ? path.join(webDist, url) : path.join(webDist, "index.html");
    if (!resolvedAsset.startsWith(webDist) || !fs.existsSync(resolvedAsset)) {
      res.writeHead(404); res.end("Not found"); return;
    }
    const mime = MIME[path.extname(resolvedAsset)] ?? "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime });
    // Link previews read the page's title without running the app, so an app section's pages are
    // sent already titled (e.g. "Brunch Reviews"; the app keeps the tab title in sync from then on).
    // They also carry the app manifest, so phones offer to install that app from them.
    const app = INSTALLABLE_APPS.find(a => url === a.scope || url.startsWith(a.scope + "/"));
    if (app) {
      res.end(fs.readFileSync(resolvedAsset, "utf8").replace("<title>Brunch Projects</title>", `<title>${app.title}</title>\n  ${app.head}`));
      return;
    }
    res.end(fs.readFileSync(resolvedAsset));
  }).listen(port, () => console.log(`Photo album web server running on port ${port}`));
}
