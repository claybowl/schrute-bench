import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { DeskPacket, SubmittedFile } from "../types.js";
import { checkFiles, parseMeta, type Adapter, type AdapterResult } from "./types.js";

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * POSTs each desk packet as JSON to `url` and waits for
 * `{ "files": [{ "filename", "content", "encoding"?: "utf8" | "base64" }], "meta"?: {...} }`.
 * Uses node:http directly so a desk can run as long as its time budget (fetch would time out).
 * Set SCHRUTE_HTTP_TOKEN to send `Authorization: Bearer <token>`.
 */
export function httpAdapter(url: string): Adapter {
  const target = new URL(url);
  const request = target.protocol === "https:" ? httpsRequest : httpRequest;
  return {
    kind: "http",
    target: `${target.origin}${target.pathname}`,
    run(packet: DeskPacket, signal: AbortSignal): Promise<AdapterResult> {
      const body = Buffer.from(JSON.stringify(packet));
      const token = process.env.SCHRUTE_HTTP_TOKEN;
      return new Promise((resolve, reject) => {
        const req = request(
          target,
          {
            method: "POST",
            signal,
            headers: {
              "content-type": "application/json",
              "content-length": body.length,
              "x-schrute-desk": packet.desk.id,
              "x-schrute-deadline": packet.deadline,
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (c: Buffer) => {
              size += c.length;
              if (size > MAX_RESPONSE_BYTES) req.destroy(new Error("response too large"));
              else chunks.push(c);
            });
            res.on("error", reject);
            res.on("end", () => {
              const text = Buffer.concat(chunks).toString("utf8");
              if ((res.statusCode ?? 0) >= 300) return reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
              try {
                const json = JSON.parse(text) as { files?: unknown; meta?: unknown };
                if (!Array.isArray(json.files)) throw new Error("response has no files array");
                const files: SubmittedFile[] = json.files.map((f: any) => {
                  if (typeof f?.filename !== "string" || typeof f?.content !== "string") throw new Error("each file needs filename and content strings");
                  return { filename: f.filename, content: Buffer.from(f.content, f.encoding === "base64" ? "base64" : "utf8") };
                });
                resolve({ files: checkFiles(files), meta: parseMeta(json.meta) });
              } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)));
              }
            });
          },
        );
        req.on("error", (err) => reject(signal.aborted ? new Error("deadline passed") : err));
        req.end(body);
      });
    },
  };
}
